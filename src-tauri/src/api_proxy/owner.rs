//! G16 owner transport. Explicit enrollment only.
//! Only a trusted native pairing flow can supply the original enrollment.
use super::*;
pub(super) mod enroll;
use std::sync::Arc;
use std::time::{Instant, SystemTime};

const TTL: Duration = Duration::from_secs(300);
const ISSUE: &str = "/auth/pairing-session";

// Implemented by the trusted pairing flow, never by IPC fields. The guard
// must retire on account, tenant, pair, relay, Stop or workspace changes.
pub(super) trait Enrollment: Send + Sync {
    fn flow(&self) -> Option<&enroll::Flow> {
        None
    }
    fn current(&self) -> bool;
    // Verify the exact original pair and the server-bound action. A
    // renderer-supplied actionId alone is never sufficient.
    fn permits(&self, original: &str, relay: &str, event: &Value) -> bool;
}

struct Lease {
    epoch: u64,
    base: Url,
    relay: String,
    enrollment: Arc<dyn Enrollment>,
    started: Instant,
    wall: SystemTime,
    handle: Option<String>,
    seen: std::collections::HashSet<String>,
    id: Arc<()>,
}

#[derive(Default)]
pub(super) struct Slot(Arc<Mutex<Option<Lease>>>);

impl Slot {
    pub(super) fn snapshot(&self) -> Option<(Arc<()>, bool)> {
        self.0.lock().ok()?.as_ref().map(|l| {
            (
                l.id.clone(),
                l.enrollment.flow().map_or(true, |f| f.bound()),
            )
        })
    }
    pub(super) fn clear(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
    fn retire(&self, id: &Arc<()>) {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|s| Arc::ptr_eq(id, &s.id)) {
            slot.take();
        }
    }
}

// Dropping the trusted owner immediately removes the handle. An old
// cancellation or timer cannot clear a later owner's session.
pub(super) struct Guard(Slot, Arc<()>);
impl Drop for Guard {
    fn drop(&mut self) {
        self.0.retire(&self.1);
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(f) = self.enrollment.flow() {
            f.erase();
        }
    }
}

impl Lease {
    fn live(&self, epoch: u64) -> bool {
        self.epoch == epoch
            && self.enrollment.flow().map_or(true, |f| f.current())
            && self.base.scheme() == "https"
            && self.started.elapsed() < TTL
            && self.wall.elapsed().is_ok_and(|age| age < TTL)
    }
    fn path(&self) -> String {
        format!("/relay/sessions/{}/events", self.relay)
    }
}

fn identifier(id: &str) -> bool {
    (1..=200).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b':'))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Issued {
    handle: String,
}

fn issued(status: StatusCode, bytes: &[u8]) -> Option<String> {
    if status != StatusCode::CREATED || bytes.len() > 512 {
        return None;
    }
    let Issued { handle } = serde_json::from_slice(bytes).ok()?;
    (handle.len() == 64
        && handle
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    .then_some(handle)
}

pub(super) struct Permit {
    id: Arc<()>,
    issue: bool,
    route: Option<String>,
}

impl Permit {
    pub(super) fn live(&self, state: &ApiState, epoch: u64) -> bool {
        state.owner.0.lock().is_ok_and(|slot| {
            slot.as_ref()
                .is_some_and(|l| Arc::ptr_eq(&self.id, &l.id) && l.live(epoch))
        })
    }
    fn current(&self, state: &ApiState) -> bool {
        let proof = state.owner.0.lock().ok().and_then(|slot| {
            slot.as_ref()
                .filter(|l| Arc::ptr_eq(&self.id, &l.id))
                .map(|l| l.enrollment.clone())
        });
        proof.is_some_and(|p| p.current()) && self.live(state, state.current_epoch())
    }
    // Called at the sole native network exit. Never infer enrollment from
    // matching action or relay IDs. Spend an action before attempting I/O.
    pub(super) fn validate(
        &self,
        state: &ApiState,
        epoch: u64,
        url: &Url,
        body: Option<&Value>,
    ) -> Result<Option<String>, ()> {
        let mut slot = state.owner.0.lock().map_err(|_| ())?;
        let lease = slot
            .as_mut()
            .filter(|l| Arc::ptr_eq(&self.id, &l.id))
            .ok_or(())?;
        if !lease.live(epoch) {
            slot.take();
            return Err(());
        }
        let event = body.ok_or(())?;
        let map = event.as_object().ok_or(())?;
        if self.issue {
            if lease.handle.is_some()
                || resolve_url(&lease.base, ISSUE).as_ref() != Ok(url)
                || map.len() != 2
                || map.get("side").and_then(Value::as_str) != Some("owner")
                || !map
                    .get("password")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            {
                return Err(());
            }
            drop(slot);
            return self.current(state).then_some(None).ok_or(());
        }
        if let Some(route) = &self.route {
            if lease.enrollment.flow().is_none()
                || resolve_url(&lease.base, route).as_ref() != Ok(url)
            {
                return Err(());
            }
            let handle = lease.handle.clone().ok_or(())?;
            drop(slot);
            return self.current(state).then_some(Some(handle)).ok_or(());
        }
        if resolve_url(&lease.base, &lease.path()).as_ref() != Ok(url)
            || map.len() != 4
            || map.get("type").and_then(Value::as_str) != Some("approval-request")
        {
            return Err(());
        }
        for (field, limit) in [("kind", 120), ("dialogText", 4000)] {
            let field = map.get(field).and_then(Value::as_str).ok_or(())?;
            if field.trim().is_empty() || field.encode_utf16().count() > limit {
                return Err(());
            }
        }
        let action = map
            .get("actionId")
            .and_then(Value::as_str)
            .filter(|s| identifier(s))
            .ok_or(())?;
        if lease.seen.len() >= 512 || !lease.seen.insert(action.to_owned()) {
            return Err(());
        }
        let proof = lease.enrollment.clone();
        let relay = lease.relay.clone();
        let handle = lease.handle.clone().ok_or(())?;
        drop(slot);
        // Native proof may block or revoke this lease. No slot or epoch
        // lock may be held across the callback.
        if !proof.current() || !proof.permits(&handle, &relay, event) || !self.current(state) {
            return Err(());
        }
        Ok(Some(handle))
    }
}

// Consent is consumed once and has no serialization or logging interface.
pub(super) struct Consent {
    pub enabled: bool,
    pub trusted_base: Url,
    pub epoch: u64,
    pub relay: String,
    pub prompt: Box<dyn FnOnce() -> Option<String> + Send>,
    pub enrollment: Arc<dyn Enrollment>,
}

pub(super) async fn open(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    consent: Consent,
) -> Option<Guard> {
    let Consent {
        enabled,
        trusted_base: base,
        epoch,
        relay,
        prompt,
        enrollment,
    } = consent;
    if !enabled
        || !identifier(&relay)
        || relay.contains(':')
        || !enrollment.current()
        || base.scheme() != "https"
        || base.path().trim_end_matches('/') != "/api/v1"
        || parse_base(base.as_str()).ok()? != base
        || state.current_epoch() != epoch
    {
        return None;
    }
    ensure_locked(dir, &base).ok()?;
    let url = resolve_url(&base, ISSUE).ok()?;
    // Explicit foreground action only. A cancellation cannot be retried.
    let password = prompt().filter(|p| !p.is_empty() && p.len() <= MAX_REQUEST_BODY)?;
    if state.current_epoch() != epoch || !enrollment.current() {
        return None;
    }
    let id = Arc::new(());
    let expires = tokio::time::Instant::now() + TTL;
    {
        let mut slot = state.owner.0.lock().ok()?;
        if slot.is_some() {
            return None;
        }
        *slot = Some(Lease {
            epoch,
            base: base.clone(),
            relay,
            enrollment,
            started: Instant::now(),
            wall: SystemTime::now(),
            handle: None,
            seen: Default::default(),
            id: id.clone(),
        });
    }
    let guard = Guard(Slot(state.owner.0.clone()), id.clone());
    let timer = Guard(Slot(state.owner.0.clone()), id.clone());
    tokio::spawn(async move {
        tokio::time::sleep_until(expires).await;
        drop(timer);
    });
    let p = Prepared {
        pairing_id: None,
        dir: dir.to_owned(),
        base,
        url,
        method: Method::POST,
        norm: ISSUE.into(),
        epoch,
    };
    let mut response = {
        let body = serde_json::json!({"side":"owner","password":password});
        drop(password);
        let permit = Permit {
            id: id.clone(),
            issue: true,
            route: None,
        };
        post_once(state, &p, backend, &body, &permit).await?
    };
    let status = response.status();
    if status != StatusCode::CREATED {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 512 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let handle = issued(status, &bytes)?;
    if !(Permit {
        id: id.clone(),
        issue: true,
        route: None,
    })
    .current(state)
    {
        return None;
    }
    let epoch = state.current_epoch();
    let mut slot = state.owner.0.lock().ok()?;
    let lease = slot
        .as_mut()
        .filter(|l| Arc::ptr_eq(&id, &l.id) && l.live(epoch))?;
    lease.handle = Some(handle);
    Some(guard)
}

async fn post_once(
    state: &ApiState,
    p: &Prepared,
    backend: &dyn SecretBackend,
    body: &Value,
    permit: &Permit,
) -> Option<reqwest::Response> {
    let access = gate::credential_for_send(state, p, backend, Which::Access).ok()??;
    let out = Outgoing {
        pairing: Some(permit),
        caller: Some(backend),
        method: Method::POST,
        url: p.url.clone(),
        body: Some(body),
        sse: false,
        timeout: REQUEST_TIMEOUT,
    };
    gate::send(state, &p.dir, out, Some(&access), None)
        .await
        .ok()
}

// None means an ordinary relay event. Once selected, never fall through to
// the ordinary refresh/replay path, even if the response was lost.
pub(super) async fn mirror(
    state: &ApiState,
    p: &Prepared,
    backend: &dyn SecretBackend,
    req: &ApiRequest,
) -> Option<Result<ApiResponse, String>> {
    let body = req.body.as_ref()?;
    let kind = body.get("type")?.as_str()?;
    let ending = kind == "status" && body.get("state")?.as_str()? == "ended";
    if !ending && kind != "approval-request" {
        return None;
    }
    let permit = {
        let mut slot = state.owner.0.lock().ok()?;
        let lease = slot.as_ref()?;
        if req.path != lease.path() || p.method != Method::POST {
            return None;
        }
        // A plain event never gains an owner header, even across enrollment.
        if !ending
            && lease
                .enrollment
                .flow()
                .is_some_and(|f| !f.task_bound(&lease.relay, body))
        {
            return None;
        }
        if p.epoch != lease.epoch
            || p.base != lease.base
            || !p.pairing_id.as_ref().is_some_and(|(id, eligible)| {
                Arc::ptr_eq(id, &lease.id)
                    && (ending || *eligible || lease.enrollment.flow().is_some_and(|f| !f.bound()))
            })
        {
            return Some(Err("Stale relay session".into()));
        }
        if ending {
            slot.take();
            return None;
        }
        lease.handle.as_ref()?;
        if lease.enrollment.flow().is_some_and(|f| !f.bound()) {
            return None;
        }
        Permit {
            id: lease.id.clone(),
            issue: false,
            route: None,
        }
    };
    let refused = || Err("Owner mirror unavailable".to_owned());
    if req.auth == Some(false) || req.sse == Some(true) {
        return Some(refused());
    }
    if !enroll::recheck(state, &p.dir, backend, &permit.id).await {
        state.owner.retire(&permit.id);
        return Some(refused());
    }
    let status = post_once(state, p, backend, body, &permit)
        .await
        .map(|r| r.status());
    if status != Some(StatusCode::ACCEPTED) || !permit.current(state) {
        state.owner.retire(&permit.id);
        return Some(refused());
    }
    // 202 is only a relay acknowledgement. Never forward response data.
    Some(Ok(ApiResponse {
        status: 202,
        status_text: status_text(StatusCode::ACCEPTED),
        headers: HashMap::new(),
        body: "{}".into(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issuance_is_exact_and_never_accepts_redirects_or_error_payloads() {
        let valid = "ab".repeat(32);
        let bytes = serde_json::to_vec(&serde_json::json!({"handle":valid})).unwrap();
        assert_eq!(issued(StatusCode::CREATED, &bytes), Some(valid.clone()));
        for status in [200, 202, 301, 302, 307, 308, 400, 401, 403, 404, 429, 503] {
            assert!(issued(StatusCode::from_u16(status).unwrap(), &bytes).is_none());
        }
        for bad in [
            valid.to_uppercase(),
            "0".repeat(63),
            "g".repeat(64),
            "0".repeat(65),
            format!("{valid}\n"),
        ] {
            assert!(issued(
                StatusCode::CREATED,
                &serde_json::to_vec(&serde_json::json!({"handle":bad})).unwrap()
            )
            .is_none());
        }
        for extra in ["extra", "handle"] {
            let bad = format!(r#"{{"handle":"{valid}","{extra}":"{valid}"}}"#);
            assert!(issued(StatusCode::CREATED, bad.as_bytes()).is_none());
        }
    }
}
