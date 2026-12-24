//! Owner enrollment v1. Only native responses advance the state machine.
use super::*;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};

#[cfg(not(test))]
const BASE: &str = "https://braavolabs.com/api/v1";
#[cfg(test)]
const BASE: &str = "https://api.example.invalid/api/v1";
const STATUS: &str = "/device-pairing/v1/delegation/status";

#[derive(Default)]
pub(in crate::api_proxy) struct Registration(Mutex<Option<Relay>>);
struct Relay {
    ticket: Arc<()>,
    epoch: u64,
    id: Option<String>,
    flow: Option<Arc<Flow>>,
}
impl Registration {
    pub(in crate::api_proxy) fn reset(&self, state: &ApiState) {
        let mut reg = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(f) = reg.take().and_then(|r| r.flow) {
            f.cancelled.store(true, SeqCst);
        }
        state.owner.clear();
    }
    pub(in crate::api_proxy) fn observe(
        &self,
        state: &ApiState,
        p: &Prepared,
        req: &ApiRequest,
    ) -> Option<Arc<()>> {
        if p.method != Method::POST || p.base.as_str().trim_end_matches('/') != BASE {
            return None;
        }
        let epoch = state.epoch_guard();
        if *epoch != p.epoch {
            return None;
        }
        let body = req.body.as_ref()?;
        if req.path == "/relay/sessions"
            && req.auth != Some(false)
            && body.get("surface")? == "desktop"
        {
            let ticket = Arc::new(());
            let mut reg = self.0.lock().ok()?;
            if let Some(f) = reg.take().and_then(|r| r.flow) {
                f.cancelled.store(true, SeqCst);
            }
            state.owner.clear();
            *reg = Some(Relay {
                ticket: ticket.clone(),
                epoch: *epoch,
                id: None,
                flow: None,
            });
            return Some(ticket);
        }
        if body.get("type") == Some(&json!("status")) && body.get("state") == Some(&json!("ended"))
        {
            let mut reg = self.0.lock().ok()?;
            let same = match (&p.pairing_id, state.owner.snapshot()) {
                (Some((a, _)), Some((b, _))) => Arc::ptr_eq(a, &b),
                (None, None) => true,
                _ => false,
            };
            if same
                && reg
                    .as_ref()
                    .and_then(|r| r.id.as_ref())
                    .is_some_and(|id| req.path == format!("/relay/sessions/{id}/events"))
            {
                if let Some(f) = reg.take().and_then(|r| r.flow) {
                    f.cancelled.store(true, SeqCst);
                }
                state.owner.clear();
            }
        }
        None
    }
    pub(in crate::api_proxy) fn complete(&self, ticket: Arc<()>, text: &str) {
        let Ok(mut reg) = self.0.lock() else { return };
        if let Some(r) = reg.as_mut().filter(|r| Arc::ptr_eq(&ticket, &r.ticket)) {
            r.id = serde_json::from_str::<Value>(text)
                .ok()
                .and_then(|v| Some(v["sessionId"].as_str()?.to_owned()))
                .filter(|s| identifier(s));
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(u64::MAX, |d| d.as_millis() as u64)
}
fn hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Challenge {
    qr_text: String,
    link: String,
    expires_at_ms: u64,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Review {
    intent_id: String,
    device_id: String,
    key_id: String,
    fingerprint: String,
    expires_at_ms: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approved {
    decision: String,
    valid_until: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Denied {
    decision: String,
}
#[derive(Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Device {
    device_id: String,
    key_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Inventory {
    devices: Vec<Device>,
}

enum Phase {
    New,
    Ready,
    Scanned(String),
    Reviewed(String, Review),
    Approved(String, Review),
    Bound(String, Review),
    Listed(Vec<Device>),
    Busy,
}
pub(in crate::api_proxy) struct Flow {
    name: String,
    cancelled: AtomicBool,
    attempted: AtomicBool,
    ceiling: u64,
    until: AtomicU64,
    phase: Mutex<Phase>,
}
impl Flow {
    pub(super) fn task_bound(&self, _relay: &str, _event: &Value) -> bool {
        #[cfg(test)]
        {
            _relay == "relay_one"
                && _event
                    == &json!({"type":"approval-request","actionId":"act_1","kind":"sample","dialogText":"synthetic"})
        }
        #[cfg(not(test))]
        {
            false
        }
    }
    pub(super) fn erase(&self) {
        self.cancelled.store(true, SeqCst);
        *self.phase.lock().unwrap_or_else(|e| e.into_inner()) = Phase::Busy;
    }
    fn schedule(self: &Arc<Self>, slot: &Slot) {
        let weak = Arc::downgrade(self);
        let owner = Arc::downgrade(&slot.0);
        let until = self.until.load(SeqCst);
        let delay = Duration::from_millis(until.saturating_sub(now()).min(300000));
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            if let (Some(f), Some(owner)) = (weak.upgrade(), owner.upgrade()) {
                let mut slot = owner.lock().unwrap_or_else(|e| e.into_inner());
                if f.until.load(SeqCst) == until
                    && slot
                        .as_ref()
                        .and_then(|l| l.enrollment.flow())
                        .is_some_and(|v| std::ptr::eq(v, f.as_ref()))
                {
                    slot.take();
                }
            }
        });
    }
    pub(super) fn bound(&self) -> bool {
        self.phase
            .lock()
            .is_ok_and(|p| matches!(*p, Phase::Bound(..)))
    }
}
impl Enrollment for Flow {
    fn flow(&self) -> Option<&Flow> {
        Some(self)
    }
    fn current(&self) -> bool {
        !self.cancelled.load(SeqCst) && now() < self.until.load(SeqCst)
    }
    // Enrollment is not task authority. No production task binding yet.
    // The synthetic harness supplies one exact fixture only.
    fn permits(&self, _handle: &str, _relay: &str, _event: &Value) -> bool {
        self.current() && self.bound() && self.task_bound(_relay, _event)
    }
}
struct Client<'a> {
    state: &'a ApiState,
    dir: &'a Path,
    backend: &'a dyn SecretBackend,
    id: Arc<()>,
}
impl Client<'_> {
    async fn post<T: serde::de::DeserializeOwned>(&self, path: &str, body: Value) -> Option<T> {
        let (status, bytes) = self.reply(path, body).await?;
        let expected = if path.ends_with("/paired-review") {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        };
        if status != expected {
            return None;
        }
        serde_json::from_slice(&bytes).ok()
    }
    /// One request, never repeated: the status and the bounded body of its answer.
    async fn reply(&self, path: &str, body: Value) -> Option<(StatusCode, Vec<u8>)> {
        let permit = Permit {
            id: self.id.clone(),
            issue: false,
            route: Some(path.into()),
        };
        if !permit.current(self.state) {
            return None;
        }
        let base = parse_base(BASE).ok()?;
        let p = Prepared {
            dir: self.dir.to_owned(),
            url: resolve_url(&base, path).ok()?,
            base,
            method: Method::POST,
            norm: path.into(),
            pairing_id: None,
            epoch: self.state.current_epoch(),
        };
        let mut response = post_once(self.state, &p, self.backend, &body, &permit).await?;
        drop(body);
        let status = response.status();
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > 65536 {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        permit.current(self.state).then_some((status, bytes))
    }
    /// The server's cost offer for a run of this pipeline. `Some(None)`: no consent is asked for,
    /// because the switch is off, the server is older than the route, or it cannot quote now: a
    /// server that needs a consent then refuses the review by itself. `None`: no clear answer.
    async fn cost_offer(&self, pipeline: &str) -> Option<Option<CostOffer>> {
        let path = format!("/pipelines/{pipeline}/cost-quote");
        let (status, bytes) = self.reply(&path, json!({})).await?;
        match status {
            StatusCode::OK => cost_offer(&serde_json::from_slice(&bytes).ok()?, pipeline),
            _ => Some(None),
        }
    }
    async fn status(&self, hash: &str, r: &Review) -> Option<u64> {
        let v: Review = self
            .post(STATUS, json!({"challengeHash":hash,"intentId":r.intent_id}))
            .await?;
        (v.intent_id == r.intent_id
            && v.device_id == r.device_id
            && v.key_id == r.key_id
            && v.fingerprint == r.fingerprint
            && v.expires_at_ms > now()
            && v.expires_at_ms <= now().saturating_add(300000))
        .then_some(v.expires_at_ms)
    }
}
pub(super) async fn recheck(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    id: &Arc<()>,
) -> bool {
    let proof = state.owner.0.lock().ok().and_then(|s| {
        s.as_ref()
            .filter(|l| Arc::ptr_eq(id, &l.id))
            .map(|l| l.enrollment.clone())
    });
    let Some(proof) = proof else { return false };
    let Some(flow) = proof.flow() else {
        return cfg!(test);
    };
    let (hash, r) = match flow.phase.lock().as_deref() {
        Ok(Phase::Bound(hash, r)) => (hash.clone(), r.clone()),
        _ => return false,
    };
    let client = Client {
        state,
        dir,
        backend,
        id: id.clone(),
    };
    let Some(end) = client.status(&hash, &r).await else {
        return false;
    };
    flow.until.fetch_min(end, SeqCst);
    flow.current() && flow.bound()
}
/// The one verified phone of this owner session, as the body of a grant names it.
fn bound_phone(state: &ApiState, session: &NativeSession) -> Option<(Arc<()>, Value)> {
    let slot = state.owner.0.lock().ok()?;
    let lease = slot.as_ref()?;
    if lease.epoch != session.epoch || lease.base != session.base {
        return None;
    }
    let phase = lease.enrollment.flow()?.phase.lock().ok()?;
    let Phase::Bound(hash, r) = &*phase else {
        return None;
    };
    let body = json!({"relaySessionId":lease.relay,
        "deviceId":r.device_id,"keyId":r.key_id,"challengeHash":hash});
    Some((lease.id.clone(), body))
}
/// BIL-02 d: whether [`ask_grant`] has a phone to ask now. Sends nothing.
pub(in crate::api_proxy) fn phone_ready(state: &ApiState, session: &NativeSession) -> bool {
    bound_phone(state, session).is_some_and(|(id, _)| Permit { id, issue: false, route: None }.current(state))
}
/// Sends one question about an assignment to this owner session's one verified phone. `Err(true)`:
/// nothing was sent. `Err(false)`: no answer that proves anything.
async fn ask_phone(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    session: &NativeSession,
    (assignment, question): (&str, &str),
    extra: Value,
) -> Result<reqwest::Response, bool> {
    let (id, mut body) = bound_phone(state, session).ok_or(true)?;
    if let (Some(body), Value::Object(extra)) = (body.as_object_mut(), extra) {
        body.extend(extra);
    }
    let route = format!("{EXECUTOR}/assignments/{assignment}/{question}");
    as_owner(state, dir, backend, session, (id, route), body).await
}
/// One request in the name of this owner session, on the one route the permit names.
async fn as_owner(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    session: &NativeSession,
    (id, route): (Arc<()>, String),
    body: Value,
) -> Result<reqwest::Response, bool> {
    let permit = Permit {
        id,
        issue: false,
        route: Some(route.clone()),
    };
    let p = Prepared {
        pairing_id: None,
        dir: dir.to_owned(),
        base: session.base.clone(),
        url: resolve_url(&session.base, &route).map_err(|_| true)?,
        method: Method::POST,
        norm: route,
        epoch: session.epoch,
    };
    // 408 and 429 can come from a gateway after the request went through: they prove nothing.
    let proves = |s: u16| (200..300).contains(&s) || ((400..500).contains(&s) && !matches!(s, 408 | 429));
    post_once(state, &p, backend, &body, &permit)
        .await
        .filter(|r| proves(r.status().as_u16()))
        .ok_or(false)
}
/// BIL-02 d: ask this owner session's one verified phone for the execution grant of an assignment's
/// effect (contract `POST /assignments/:id/grant`). Asking grants nothing: the phone decides.
pub(in crate::api_proxy) async fn ask_grant(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    session: &NativeSession,
    assignment: &str,
    request: &str,
    place: Option<&crate::computer_review::Place>,
) -> crate::computer_executor::Ask {
    use crate::computer_executor::Ask;
    let mut body = json!({"surface":"desktop","requestId":request});
    if let Some(place) = place {
        body["target"] = json!(place);
    }
    match ask_phone(state, dir, backend, session, (assignment, "grant"), body).await {
        // The phone was asked in any case: an answer that cannot be read has no review to show.
        Ok(r) if r.status().is_success() => Ask::Sent(part(r, "review").await.map(Box::new)),
        Ok(r) if r.status().as_u16() == 409 => match part::<String>(r, "error").await.as_deref() {
            Some("review_too_long") => Ask::TooLong,
            _ => Ask::Refused,
        },
        Ok(_) | Err(true) => Ask::Refused,
        Err(false) => Ask::Unknown,
    }
}
/// BIL-02 f: ask the same phone about the point an agent wants to click, on the capture this computer
/// holds (contract `POST /assignments/:id/click`). A yes is no click.
pub(in crate::api_proxy) async fn ask_click(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    session: &NativeSession,
    assignment: &str,
    request: &str,
    shown: &crate::computer_executor::Shown,
) -> Result<crate::computer_executor::Asked, bool> {
    let body = json!({"requestId":request,"preview":shown});
    let r = ask_phone(state, dir, backend, session, (assignment, "click"), body).await?;
    if !r.status().is_success() {
        return Err(true);
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Answer {
        approval_id: String,
        click: crate::computer_executor::Point,
    }
    let a: Answer = answer(r).await.ok_or(false)?;
    Ok(crate::computer_executor::Asked { approval_id: a.approval_id, point: a.click })
}
/// BIL-03: ask the same phone whether an agent may read a site (contract `site-permission-api.md`,
/// `POST /request`). Only native can name the phone and carry the pairing handle.
pub(in crate::api_proxy) async fn ask_site(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    session: &NativeSession,
    mut question: Value,
) -> Result<Value, bool> {
    let (id, mut phone) = bound_phone(state, session).ok_or(true)?;
    phone["host"] = json!("desktop");
    question["phone"] = phone;
    let route = "/site-permissions/v1/request".to_owned();
    let r = as_owner(state, dir, backend, session, (id, route), question).await?;
    if !r.status().is_success() {
        return Err(true);
    }
    answer(r).await.ok_or(false)
}
const FRAMES: &str = "/approval-frames/v1";
/// BIL-05: give the phone of this owner session the picture its question is about (contract
/// `approval-frame.md`). The server takes it only for a question that this phone has opened and whose
/// signed text names this very picture. `None`: nobody knows whether it was taken.
pub(in crate::api_proxy) async fn deposit(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    session: &NativeSession,
    approval: &str,
    picture: &crate::computer_frame::Picture,
) -> Option<bool> {
    let Some((id, _)) = bound_phone(state, session) else {
        return Some(false);
    };
    let body = json!({"approvalId":approval,"mediaType":"image/png","redacted":true,"pngBase64":picture.png_base64});
    match as_owner(state, dir, backend, session, (id, format!("{FRAMES}/deposit")), body).await {
        Ok(r) if r.status().is_success() => {
            (part::<String>(r, "pngSha256").await? == picture.sha256).then_some(true)
        }
        Ok(_) | Err(true) => Some(false),
        Err(false) => None,
    }
}
/// Take that picture back. True: the server has none of this question any more.
pub(in crate::api_proxy) async fn revoke(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    session: &NativeSession,
    approval: &str,
) -> bool {
    let Some((id, _)) = bound_phone(state, session) else {
        return false;
    };
    let body = json!({"approvalId":approval});
    as_owner(state, dir, backend, session, (id, format!("{FRAMES}/revoke")), body)
        .await
        .is_ok_and(|r| r.status().is_success())
}
/// One part of the server's answer. A review is private text: it is shown, never logged.
async fn part<T: serde::de::DeserializeOwned>(response: reqwest::Response, name: &str) -> Option<T> {
    let mut whole: Value = answer(response).await?;
    serde_json::from_value(whole.get_mut(name)?.take()).ok()
}
async fn answer<T: serde::de::DeserializeOwned>(mut response: reqwest::Response) -> Option<T> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 65536 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).ok()
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Operation {
    Local,
    Prepare,
    Open {
        password: String,
    },
    Issue,
    Link,
    Review,
    Approve {
        fingerprint: String,
        password: String,
    },
    Deny {
        password: String,
    },
    Verify,
    RequestReview {
        pipeline: String,
    },
    List,
    Revoke {
        index: usize,
    },
    Cancel,
}
fn close(state: &ApiState, f: &Flow) {
    f.cancelled.store(true, SeqCst);
    if let Ok(mut slot) = state.owner.0.lock() {
        if slot
            .as_ref()
            .and_then(|l| l.enrollment.flow())
            .is_some_and(|other| std::ptr::eq(f, other))
        {
            slot.take();
        }
    }
    if let Ok(mut phase) = f.phase.lock() {
        *phase = Phase::Busy;
    }
}

pub(in crate::api_proxy) async fn step<F: std::future::Future<Output = bool>>(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    request: Value,
    confirm: impl FnOnce(String) -> F,
) -> Option<Value> {
    let mut fields = request.as_object()?.clone();
    drop(request);
    let name = fields.remove("flow")?.as_str()?.to_owned();
    let relay = fields.remove("relay")?.as_str()?.to_owned();
    if !identifier(&name) {
        return None;
    }
    let op: Operation = serde_json::from_value(Value::Object(fields)).ok()?;
    let epoch = state.current_epoch();
    let f = {
        let mut reg = state.relay.0.lock().ok()?;
        let r = reg
            .as_mut()
            .filter(|r| r.epoch == epoch && r.id.as_ref() == Some(&relay))?;
        if matches!(op, Operation::Prepare) {
            if let Some(old) = r.flow.take() {
                close(state, &old);
            }
            let ceiling = now().checked_add(300000)?;
            r.flow = Some(Arc::new(Flow {
                name,
                cancelled: AtomicBool::new(false),
                attempted: AtomicBool::new(false),
                ceiling,
                until: AtomicU64::new(ceiling),
                phase: Mutex::new(Phase::New),
            }));
            return Some(json!({"expiresAtMs":ceiling}));
        }
        r.flow.as_ref().filter(|f| f.name == name)?.clone()
    };
    if matches!(op, Operation::Local) {
        return (f.current() && f.bound()).then(|| json!({"active":true}));
    }
    if matches!(op, Operation::Cancel) {
        close(state, &f);
        return Some(json!({}));
    }
    let phase = std::mem::replace(&mut *f.phase.lock().ok()?, Phase::Busy);
    let result = async {
        if !f.current() {
            return None;
        }
        if let Operation::Open { password } = op {
            if !matches!(phase, Phase::New) || !(1..=72).contains(&password.len()) {
                return None;
            }
            let mut guard = open(
                state,
                dir,
                backend,
                Consent {
                    enabled: true,
                    trusted_base: parse_base(BASE).ok()?,
                    epoch,
                    relay,
                    prompt: Box::new(move || Some(password)),
                    enrollment: f.clone(),
                },
            )
            .await?;
            // Transfer ownership to the absolute timeout and explicit close.
            guard.0 = Slot::default();
            return Some((Phase::Ready, json!({"expiresAtMs":f.until.load(SeqCst)})));
        }
        let client = Client {
            state,
            dir,
            backend,
            id: state
                .owner
                .0
                .lock()
                .ok()?
                .as_ref()
                .filter(|l| {
                    l.enrollment
                        .flow()
                        .is_some_and(|other| std::ptr::eq(other, f.as_ref()))
                })?
                .id
                .clone(),
        };
        transition(client, &f, phase, op, &relay, confirm).await
    }
    .await;
    if let Some((next, view)) = result {
        if f.current()
            && state.current_epoch() == epoch
            && state.owner.0.lock().ok()?.as_ref().is_some_and(|l| {
                l.live(epoch)
                    && l.enrollment
                        .flow()
                        .is_some_and(|other| std::ptr::eq(other, f.as_ref()))
            })
        {
            if matches!(next, Phase::Busy) {
                close(state, &f);
            } else {
                {
                    let mut phase = f.phase.lock().ok()?;
                    if !f.current() {
                        return None;
                    }
                    *phase = next;
                }
                f.schedule(&state.owner);
            }
            return Some(view);
        }
    }
    close(state, &f);
    None
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewReceipt {
    run_id: String,
    approval_id: String,
    review_only: bool,
}

/// MAL-02: the part of a run-cost-quote.v1 that a person approves.
struct CostOffer {
    quote_id: String,
    /// USD with 6 decimals, only when verified. `None` is unknown and never shown or sent as zero.
    upper_bound_usd: Option<String>,
    /// `OFFER_MS` after the offer arrived, on this computer's clock: a wrong clock cannot block an approval,
    /// and the server decides about its own `validUntil`.
    ends_at: u64,
}
/// The least the server gives a quote (it accepts one for 5 to 10 minutes).
const OFFER_MS: u64 = 5 * 60_000;
impl CostOffer {
    fn line(&self) -> String {
        match &self.upper_bound_usd {
            Some(usd) => format!("Cost limit you approve: USD {usd}"),
            None => "Cost limit you approve: unknown, not verified".into(),
        }
    }
    fn consent(&self) -> Value {
        json!({"quoteId":self.quote_id,"upperBoundUsd":self.upper_bound_usd})
    }
    fn expired(&self, at: u64) -> bool {
        at >= self.ends_at
    }
}

/// Strict: an answer that is not exactly an offer for this pipeline is no answer (`None`).
fn cost_offer(answer: &Value, pipeline: &str) -> Option<Option<CostOffer>> {
    // With the server switch off nothing is asked, whatever else the answer holds.
    if !answer.get("consentRequired")?.as_bool()? {
        return Some(None);
    }
    let q = answer.get("quote")?;
    if q.get("version")? != "run-cost-quote.v1"
        || q.get("pipelineId")? != pipeline
        || q.get("planHash").is_some()
    {
        return None;
    }
    let quote_id = q.get("quoteId")?.as_str().filter(|id| hex(id))?;
    let upper = q.get("upperBoundUsd").and_then(usd)?;
    let budget = q.get("taskBudgetUsd").and_then(usd)?;
    let enforced = q.get("enforcedBy")?;
    let reasons = q.get("unverifiedReasons")?.as_array()?;
    if reasons.len() > 32 || !reasons.iter().all(|r| r.as_str().is_some_and(reason)) {
        return None;
    }
    // Status and amounts must agree; a mixed answer is not an offer.
    let agrees = match q.get("status")?.as_str()? {
        "verified" => {
            upper.is_some()
                && upper == budget
                && enforced == "provider-spend-cap"
                && reasons.is_empty()
        }
        "unverified" => {
            upper.is_none() && budget.is_some() && enforced.is_null() && !reasons.is_empty()
        }
        "unbounded" => {
            upper.is_none() && budget.is_none() && enforced.is_null() && reasons.is_empty()
        }
        _ => false,
    };
    if !agrees {
        return None;
    }
    if let Some(at) = q.get("validUntil") {
        utc_ms(at.as_str()?)?;
    }
    Some(Some(CostOffer {
        quote_id: quote_id.into(),
        upper_bound_usd: upper.map(Into::into),
        ends_at: now().saturating_add(OFFER_MS),
    }))
}

/// `null` or a decimal USD string with exactly 6 places.
fn usd(v: &Value) -> Option<Option<&str>> {
    if v.is_null() {
        return Some(None);
    }
    let text = v.as_str()?;
    let (whole, places) = text.split_once('.')?;
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    ((1..=12).contains(&whole.len()) && places.len() == 6 && digits(whole) && digits(places))
        .then_some(Some(text))
}

fn reason(code: &str) -> bool {
    (1..=81).contains(&code.len())
        && !code.starts_with('-')
        && code
            .bytes()
            .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase() || b == b'-')
}

/// `YYYY-MM-DDTHH:MM:SS[.fraction]Z` as milliseconds; `None` for anything else or a day that does not exist.
fn utc_ms(text: &str) -> Option<u64> {
    let s = text.strip_suffix('Z').filter(|s| s.is_ascii())?;
    let (s, fraction) = match s.split_once('.') {
        Some((s, f)) if (1..=9).contains(&f.len()) && f.bytes().all(|b| b.is_ascii_digit()) => {
            (s, f)
        }
        Some(_) => return None,
        None => (s, ""),
    };
    let shaped = s.len() == 19
        && s.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            10 => b == b'T',
            13 | 16 => b == b':',
            _ => b.is_ascii_digit(),
        });
    if !shaped {
        return None;
    }
    let part = |from: usize, to: usize| s[from..to].parse::<u64>().ok();
    let (year, month, day) = (part(0, 4)?, part(5, 7)?, part(8, 10)?);
    let (hour, minute, second) = (part(11, 13)?, part(14, 16)?, part(17, 19)?);
    let leap = |y: u64| (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let length = |m: u64| match m {
        2 => 28 + u64::from(leap(year)),
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    if year < 1970
        || !(1..=12).contains(&month)
        || !(1..=length(month)).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let days = (1970..year).map(|y| 365 + u64::from(leap(y))).sum::<u64>()
        + (1..month).map(length).sum::<u64>()
        + day
        - 1;
    let millis = format!("{fraction:0<3}")[..3].parse::<u64>().ok()?;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis)
}

fn uuid4(id: &str) -> bool {
    id.len() == 36
        && id.as_bytes()[14] == b'4'
        && matches!(id.as_bytes()[19], b'8' | b'9' | b'a' | b'b')
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

async fn transition<F: std::future::Future<Output = bool>>(
    client: Client<'_>,
    f: &Flow,
    phase: Phase,
    op: Operation,
    relay: &str,
    confirm: impl FnOnce(String) -> F,
) -> Option<(Phase, Value)> {
    match (phase, op) {
        (Phase::Ready, choice @ (Operation::Issue | Operation::Link)) => {
            let qr: Challenge = client.post("/device-pairing/v1/issue", json!({})).await?;
            let token = qr.qr_text.strip_prefix("BRAAVO-PAIR|1|")?;
            if !hex(token)
                || qr.link != format!("braavolabs://pair/v1#{token}")
                || qr.expires_at_ms > now().checked_add(120000)?
            {
                return None;
            }
            f.until.fetch_min(qr.expires_at_ms, SeqCst);
            let hash = format!("{:x}", Sha256::digest(qr.qr_text.as_bytes()));
            // Return only the requested representation. Both advance to
            // the same review and bind the canonical QR digest.
            let expires = f.until.load(SeqCst);
            let view = if matches!(choice, Operation::Link) {
                json!({"link":qr.link,"expiresAtMs":expires})
            } else {
                json!({"qrText":qr.qr_text,"expiresAtMs":expires})
            };
            Some((Phase::Scanned(hash), view))
        }
        (Phase::Scanned(hash), Operation::Review) => {
            let r: Review = client
                .post(
                    "/device-pairing/v1/delegation/review",
                    json!({"challengeHash":hash}),
                )
                .await?;
            if !hex(&r.intent_id)
                || !hex(&r.fingerprint)
                || !identifier(&r.device_id)
                || !identifier(&r.key_id)
                || r.expires_at_ms != f.until.load(SeqCst)
            {
                return None;
            }
            let view = json!({"deviceId":r.device_id,"keyId":r.key_id});
            Some((Phase::Reviewed(hash, r), view))
        }
        (
            Phase::Reviewed(hash, r),
            decision @ (Operation::Approve { .. } | Operation::Deny { .. }),
        ) => {
            let (action, password) = match decision {
                Operation::Approve {
                    fingerprint,
                    password,
                } if fingerprint == r.fingerprint => ("APPROVE", password),
                Operation::Deny { password } => ("DENY", password),
                _ => return None,
            };
            if !(1..=72).contains(&password.len())
                || !confirm(format!(
                    "Braavolabs · {action}\nDevice: {}\nKey: {}\nSHA-256: {}",
                    r.device_id, r.key_id, r.fingerprint
                ))
                .await
            {
                return None;
            }
            let body = json!({"intentId":r.intent_id,"decision":action,"fingerprint":r.fingerprint,"password":password});
            drop(password);
            const DECIDE: &str = "/device-pairing/v1/delegation/decide";
            if action == "DENY" {
                let v: Denied = client.post(DECIDE, body).await?;
                return (v.decision == action).then(|| (Phase::Busy, json!({})));
            }
            let v: Approved = client.post(DECIDE, body).await?;
            if v.decision != action
                || v.valid_until > r.expires_at_ms
                || v.valid_until > now().checked_add(60000)?
            {
                return None;
            }
            f.until.fetch_min(v.valid_until, SeqCst);
            Some((
                Phase::Approved(hash, r),
                json!({"expiresAtMs":v.valid_until}),
            ))
        }
        (Phase::Approved(hash, r), Operation::Verify) => {
            let end = client.status(&hash, &r).await?.min(f.ceiling);
            if !f.current() {
                return None;
            }
            f.until.store(end, SeqCst);
            Some((Phase::Bound(hash, r), json!({"expiresAtMs":end})))
        }
        (Phase::Bound(hash, r), Operation::RequestReview { pipeline }) => {
            // One attempt per verified enrollment, including ambiguous outcomes.
            // The renderer can choose a pipeline, never a target or task binding.
            if !identifier(&pipeline)
                || pipeline.contains(':')
                || !uuid4(&f.name)
                || f.attempted.swap(true, SeqCst)
            {
                return None;
            }
            // Read here, not taken from the renderer: the person approves what the server offers.
            let offer = client.cost_offer(&pipeline).await?;
            let limit = offer
                .as_ref()
                .map_or(String::new(), |o| format!("\n{}", o.line()));
            if !confirm(format!("Braavolabs · Request phone review only\nPipeline: {pipeline}\nDevice: {}\nKey: {}\nSHA-256: {}{limit}\nUses one run quota unit. No execution.", r.device_id, r.key_id, r.fingerprint)).await {
                return None;
            }
            f.until.fetch_min(client.status(&hash, &r).await?, SeqCst);
            let mut body = json!({"pairedStep":{"surface":"desktop","relaySessionId":relay,"requestId":f.name,
                "deviceId":r.device_id,"keyId":r.key_id,"challengeHash":hash}});
            if let Some(offer) = offer {
                if offer.expired(now()) {
                    return None;
                }
                body["costConsent"] = offer.consent();
            }
            let receipt: ReviewReceipt = client
                .post(&format!("/pipelines/{pipeline}/paired-review"), body)
                .await?;
            if !receipt.review_only
                || !uuid4(receipt.run_id.strip_prefix("pr16_")?)
                || !uuid4(receipt.approval_id.strip_prefix("p16_")?)
            {
                return None;
            }
            f.until.fetch_min(client.status(&hash, &r).await?, SeqCst);
            Some((
                Phase::Bound(hash, r),
                json!({"runId":receipt.run_id,"approvalId":receipt.approval_id}),
            ))
        }
        (Phase::Ready | Phase::Bound(..), Operation::List) => {
            let list: Inventory = client.post("/device-pairing/v1/list", json!({})).await?;
            if !list
                .devices
                .iter()
                .all(|d| identifier(&d.device_id) && identifier(&d.key_id))
            {
                return None;
            }
            let view = json!({"devices":list.devices});
            Some((Phase::Listed(list.devices), view))
        }
        (Phase::Listed(list), Operation::Revoke { index }) => {
            let d = list.get(index)?;
            if !confirm(format!(
                "Braavolabs · REVOKE\nDevice: {}\nKey: {}",
                d.device_id, d.key_id
            ))
            .await
            {
                return None;
            }
            let v: Device = client
                .post(
                    "/device-pairing/v1/revoke",
                    json!({"deviceId":d.device_id,"keyId":d.key_id,"confirmed":true}),
                )
                .await?;
            (v == *d).then(|| (Phase::Busy, json!({})))
        }
        _ => None,
    }
}

#[cfg(test)]
pub(in crate::api_proxy) fn offer_for_test(
    answer: &Value,
    pipeline: &str,
) -> Option<Option<Value>> {
    cost_offer(answer, pipeline).map(|o| o.map(|o| o.consent()))
}
/// Whether an offer that arrives now has run out `after` milliseconds later.
#[cfg(test)]
pub(in crate::api_proxy) fn offer_ends_for_test(answer: &Value, pipeline: &str, after: u64) -> bool {
    let offer = cost_offer(answer, pipeline).flatten().unwrap();
    offer.expired(now() + after)
}
#[cfg(test)]
pub(in crate::api_proxy) fn utc_ms_for_test(text: &str) -> Option<u64> {
    utc_ms(text)
}
#[cfg(test)]
impl Registration {
    pub(in crate::api_proxy) fn erased(&self) -> bool {
        let reg = self.0.lock().unwrap();
        let f = reg.as_ref().unwrap().flow.as_ref().unwrap();
        let empty = matches!(*f.phase.lock().unwrap(), Phase::Busy);
        !f.current() && empty
    }
}
