//! Host-side API client (YENI-17). The identity token never reaches the webview.
//!
//! The access + refresh tokens live only in the secret backend (OS keychain on
//! macOS/Windows) and in this process while a request is in flight. The webview
//! asks the host to perform API calls (`api_request`, `api_stream`); the host
//! attaches the bearer, performs the single transparent refresh on 401 and
//! persists the rotated pair itself. If a webview is compromised (XSS) it can
//! still *use* the session through these commands while it lives, but it can no
//! longer read or exfiltrate the credential.
//!
//! Boundaries enforced here (the webview cannot widen them):
//! - **Relative paths only.** `path` must start with a single `/` and resolve
//!   inside the configured API base; absolute URLs, scheme-relative `//host`,
//!   backslashes, `..` escapes and a different origin are refused.
//! - **The API base is locked while any credential exists** (access OR refresh
//!   token). It may be chosen (https, or http on loopback) only while signed out;
//!   only a missing lock with a pre-lock login marker permits one adoption.
//!   Damaged locks and unmarked credentials require local sign-out.
//! - **One exit for every credential** (`gate`): bearer, replay, refresh POST and
//!   sign-out body are attached only in `gate::send`, only from a
//!   `CheckedCredential`, and only while the request's session epoch is current
//!   and the destination is inside the locked base.
//! - **No redirects are followed** (a 307 must not replay credentials).
//! - **Tokens are scrubbed from EVERY response**, recursively: no JSON field named
//!   like a credential (`token`, `refreshToken`, `accessToken`, ...) reaches the
//!   webview from any endpoint. Non-JSON bodies and SSE are filtered line by line:
//!   JSON events are scrubbed, and a line that carries a credential-named key or a
//!   JWT-shaped string is replaced by an SSE comment. After login the webview
//!   receives a claims-only placeholder (`userId`, `tenantId`) so it can namespace
//!   local history without holding anything usable as a credential.
//! - **`/auth/*` is decided on the normalized URL path** (dot-segments resolved,
//!   percent-decoded, lowercased), never on the raw string; `%2f`, `%5c`, `%2e`
//!   are refused outright.
//! - **Sign-out is host-side**: `/auth/logout` revokes server-side (best effort)
//!   and then clears the local credentials itself, even on network failure.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use futures_util::future::{select, Either};
use futures_util::StreamExt;
use reqwest::{Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};
use tokio::sync::oneshot;

use super::{
    auth_clear, config_dir, make_backend, Governance, SecretBackend,
};

pub(crate) const BASE_FILE: &str = "api-base";
const MAX_REQUEST_BODY: usize = 8 * 1024 * 1024;
const MAX_RESPONSE_BODY: usize = 32 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const LOGOUT_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// A stream that sends nothing for this long is cut (no unbounded hang).
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
const STREAM_MAX_LINE: usize = 1024 * 1024;
/// An SSE request whose response head does not arrive within this is cut (the
/// body itself is governed by `STREAM_IDLE_TIMEOUT`).
#[cfg(not(test))]
const SSE_HEAD_TIMEOUT: Duration = Duration::from_secs(60);
#[cfg(test)]
const SSE_HEAD_TIMEOUT: Duration = Duration::from_secs(1);

// ── Pure helpers (unit-tested) ───────────────────────────────────────────────

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1")
}

/// Parse an API base: https, or http on loopback only; no credentials, query or fragment.
/// The error is a fixed text (r12): it can travel out of the gate unchanged.
pub(crate) fn parse_base(api_url: &str) -> Result<Url, &'static str> {
    let url = Url::parse(api_url).map_err(|_| "Invalid API URL")?;
    let host_ok = match url.host_str() {
        Some(h) => url.scheme() == "https" || (url.scheme() == "http" && is_loopback_host(h)),
        None => false,
    };
    if !host_ok
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || api_url.contains('\\')
    {
        return Err("API requires HTTPS or loopback, without credentials, query or fragment");
    }
    Ok(url)
}

fn same_base(a: &Url, b: &Url) -> bool {
    a.origin() == b.origin() && a.path().trim_end_matches('/') == b.path().trim_end_matches('/')
}

/// Resolve a webview-supplied relative path against the API base. Anything that
/// is not strictly inside the base (other origin, absolute URL, escape) is refused.
pub(crate) fn resolve_url(base: &Url, path: &str) -> Result<Url, String> {
    const REFUSED: &str = "Request must remain inside the configured API";
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('\\')
        || path.contains('#')
        || path.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(REFUSED.into());
    }
    let lower = path.to_ascii_lowercase();
    if ["%2f", "%5c", "%2e"].iter().any(|e| lower.contains(e)) {
        return Err(REFUSED.into());
    }
    let prefix = base.path().trim_end_matches('/');
    let origin = base.origin().ascii_serialization();
    let url = Url::parse(&format!("{origin}{prefix}{path}")).map_err(|_| REFUSED.to_string())?;
    if !inside_base(base, &url) {
        return Err(REFUSED.into());
    }
    Ok(url)
}

/// `url` has the base's origin and sits strictly under the base's path prefix.
fn inside_base(base: &Url, url: &Url) -> bool {
    let prefix = base.path().trim_end_matches('/');
    url.origin() == base.origin() && url.path().starts_with(&format!("{prefix}/"))
}

/// Which base may be used for this call. While signed in, only the locked base.
pub(crate) fn choose_base(
    requested: &str,
    locked: Option<&str>,
    signed_in: bool,
) -> Result<Url, String> {
    let req = parse_base(requested)?;
    if !signed_in {
        return Ok(req);
    }
    match locked {
        Some(l) => {
            let locked = parse_base(l)?;
            if same_base(&locked, &req) {
                Ok(locked)
            } else {
                Err("API base is locked while signed in".into())
            }
        }
        // Session saved by a build that predates the lock file: adopt once.
        None => Ok(req),
    }
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// `userId` / `tenantId` out of an access token's claims. The token is only
/// *parsed* here; the result carries no credential material.
pub(crate) fn claims_of(access_token: &str) -> Option<(Option<String>, Option<String>)> {
    let mut parts = access_token.split('.');
    let (_h, payload, _s) = (parts.next()?, parts.next()?, parts.next()?);
    if payload.len() > 16_384 {
        return None;
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    if claims.get("typ").and_then(Value::as_str) == Some("refresh") {
        return None;
    }
    let pick = |k: &str| claims.get(k).and_then(Value::as_str).map(str::to_owned);
    Some((pick("userId"), pick("tenantId")))
}

/// A claims-only, unsigned placeholder shaped like a JWT. The webview uses it as
/// the "signed in" marker and to derive the history namespace. It authenticates
/// nothing: the host never accepts it and never sends it anywhere.
pub(crate) fn placeholder_token(access_token: &str) -> String {
    let (user, tenant) = claims_of(access_token).unwrap_or((None, None));
    let payload = serde_json::json!({ "userId": user, "tenantId": tenant, "placeholder": true });
    format!(
        "{}.{}.{}",
        b64url(br#"{"alg":"none","typ":"JWT"}"#),
        b64url(payload.to_string().as_bytes()),
        "x"
    )
}

/// Field names (case/`_`/`-` insensitive) that never go to the webview.
const SENSITIVE_KEYS: [&str; 6] = ["token", "refreshtoken", "accesstoken", "idtoken", "jwt", "secondstephandle"];

fn is_sensitive_key(key: &str) -> bool {
    let n: String = key.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect();
    SENSITIVE_KEYS.contains(&n.as_str())
}

/// Secrets shorter than this are not value-masked (a short string would mangle
/// ordinary text); real tokens are far longer.
const MIN_MASKED_SECRET: usize = 8;
const MASK: &str = "[withheld]";

use gate::Masker;

/// Recursively drop every credential-named field (objects inside arrays
/// included), mask stored secret values anywhere, and withhold JWT-shaped strings.
fn scrub_value(v: &mut Value, secrets: &Masker) {
    match v {
        Value::Object(m) => {
            let old = std::mem::take(m);
            for (k, mut val) in old {
                if is_sensitive_key(&k) {
                    continue;
                }
                let key = secrets.mask(&k);
                if has_jwt_shape(&key) {
                    continue;
                }
                scrub_value(&mut val, secrets);
                m.insert(key, val);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|x| scrub_value(x, secrets)),
        Value::String(s) => {
            let masked = secrets.mask(s);
            *s = if has_jwt_shape(&masked) { MASK.to_owned() } else { masked };
        }
        _ => {}
    }
}

/// Scrub a response body. A top-level `token` is swapped for `replace_token_with`
/// (the claims-only placeholder) when given; everything else is removed.
fn scrub_auth_body(body: &mut Value, replace_token_with: Option<String>, secrets: &Masker) {
    let had = body.get("token").is_some();
    scrub_value(body, secrets);
    if had {
        if let (Some(p), Value::Object(map)) = (replace_token_with, &mut *body) {
            map.insert("token".into(), Value::String(p));
        }
    }
}

/// True when `text` holds a quoted credential-named key followed by `:`.
fn has_credential_key(text: &str) -> bool {
    let b = text.as_bytes();
    for (i, _) in text.match_indices('"') {
        let window = &b[i + 1..b.len().min(i + 1 + 24)];
        let Some(end) = window.iter().position(|&c| c == b'"') else { continue };
        let Ok(name) = std::str::from_utf8(&window[..end]) else { continue };
        if is_sensitive_key(name) && text[i + 1 + end + 1..].trim_start().starts_with(':') {
            return true;
        }
    }
    false
}

/// True when `text` contains something shaped like a JWT (`eyJ...` x.y.z).
fn has_jwt_shape(text: &str) -> bool {
    let jwt_char = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
    text.match_indices("eyJ").any(|(i, _)| {
        let run = &text[i..];
        let run = &run[..run.find(|c| !jwt_char(c)).unwrap_or(run.len())];
        let parts: Vec<&str> = run.split('.').collect();
        parts.len() >= 3 && parts.iter().take(3).all(|p| !p.is_empty()) && run.len() >= 20
    })
}

const WITHHELD: &str = ": withheld";

/// One line of a non-JSON body / SSE stream. JSON payloads are scrubbed; other
/// text carrying a credential key or JWT shape is withheld (as an SSE comment).
fn sanitize_line(line: &str, secrets: &Masker) -> String {
    let (prefix, payload) = match line.strip_prefix("data:") {
        Some(rest) => ("data: ", rest.trim()),
        None => ("", line.trim()),
    };
    if let Ok(mut v) = serde_json::from_str::<Value>(payload) {
        if matches!(v, Value::Object(_) | Value::Array(_)) {
            scrub_value(&mut v, secrets);
            return format!("{prefix}{v}");
        }
    }
    let masked = secrets.mask(line);
    if has_credential_key(&masked) || has_jwt_shape(&masked) {
        return WITHHELD.to_owned();
    }
    masked
}

/// Line-buffered filter for SSE / non-JSON bodies. A line longer than `max_line`
/// is dropped (fail closed) rather than passed through unexamined.
pub(crate) struct LineSanitizer {
    buf: String,
    max_line: usize,
    discarding: bool,
    secrets: Masker,
}

impl LineSanitizer {
    fn new(max_line: usize, secrets: Masker) -> Self {
        Self { buf: String::new(), max_line, discarding: false, secrets }
    }

    pub(crate) fn push(&mut self, text: &str) -> String {
        let mut out = String::new();
        let mut rest = text;
        if self.discarding {
            match rest.find('\n') {
                Some(i) => {
                    self.discarding = false;
                    rest = &rest[i..];
                }
                None => return out,
            }
        }
        self.buf.push_str(rest);
        while let Some(i) = self.buf.find('\n') {
            let line: String = self.buf.drain(..=i).collect();
            let body = line.trim_end_matches(['\n', '\r']);
            out.push_str(&sanitize_line(body, &self.secrets));
            out.push_str(&line[body.len()..]);
        }
        if self.buf.len() > self.max_line {
            self.buf.clear();
            self.discarding = true;
            out.push_str(WITHHELD);
            out.push('\n');
        }
        out
    }

    pub(crate) fn finish(&mut self) -> String {
        if self.buf.is_empty() {
            return String::new();
        }
        let line = std::mem::take(&mut self.buf);
        sanitize_line(&line, &self.secrets)
    }
}

/// Filter a whole response body: JSON is scrubbed recursively; anything else goes
/// through the line filter.
fn sanitize_body(text: &str, secrets: &Masker) -> String {
    if let Ok(mut v) = serde_json::from_str::<Value>(text) {
        scrub_value(&mut v, secrets);
        return v.to_string();
    }
    let mut s = LineSanitizer::new(MAX_RESPONSE_BODY, secrets.clone());
    let mut out = s.push(text);
    out.push_str(&s.finish());
    out
}

/// Percent-decode and lowercase a URL path (for routing decisions only).
fn decode_lower(path: &str) -> String {
    let b = path.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(h) = path.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(h);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_lowercase()
}

/// The request path relative to the API base, taken from the NORMALIZED url
/// (dot-segments resolved), percent-decoded and lowercased.
pub(crate) fn normalized_api_path(base: &Url, url: &Url) -> String {
    let prefix = base.path().trim_end_matches('/');
    let rel = url.path().strip_prefix(prefix).unwrap_or(url.path());
    decode_lower(rel)
}

fn is_auth_path(norm: &str) -> bool {
    norm == "/auth" || norm.starts_with("/auth/")
}

/// Response headers the webview may see (allowlist; never cookies or credentials).
fn exposable(name: &str) -> bool {
    matches!(
        name,
        "content-type"
            | "content-length"
            | "content-language"
            | "cache-control"
            | "etag"
            | "last-modified"
            | "retry-after"
            | "link"
            | "x-next-cursor"
            | "x-total-count"
            | "x-request-id"
            | "idempotency-replayed"
    ) || name.starts_with("x-ratelimit-")
}

// ── State ────────────────────────────────────────────────────────────────────

mod owner;
mod second_step;

pub struct ApiState {
    owner: owner::Slot,
    /// The sign-in that waits for a code. Dropped whenever the session changes.
    second_step: second_step::Slot,
    relay: owner::enroll::Registration,
    #[cfg(test)]
    owner_fake: Option<tests::owner_transport::Responder>,
    pub(super) computer: crate::ComputerState,
    pub(super) browser: crate::BrowserHostState,
    /// The only handle to the network; its inner client is private to `gate`.
    client: gate::Sender,
    refresh_gate: tokio::sync::Mutex<()>,
    /// EK1-06: proves which app is calling; off unless the build has the switch.
    pub(crate) caller: crate::computer_executor::caller::Caller,
    /// Credential epoch. Sign-out and login bump it and hold this lock while they
    /// touch the keychain; a refresh that started before the bump must not write.
    epoch: Mutex<u64>,
    /// The epoch that began when the server answered a refresh with "account closed" (0 = never):
    /// what is asked in it, or was still waiting then, gets that answer and not a plain 401.
    closed: std::sync::atomic::AtomicU64,
    cancels: Mutex<HashMap<String, oneshot::Sender<()>>>,
    /// Test-only pause points (see `checkpoint`): force an interleaving instead
    /// of hoping a race happens.
    #[cfg(test)]
    pauses: Mutex<Vec<TestPause>>,
}

/// (point, hits to let through first, "reached" signal, "resume" wait).
#[cfg(test)]
type TestPause = (&'static str, usize, std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>);

impl Default for ApiState {
    fn default() -> Self {
        Self {
            owner: Default::default(),
            second_step: Default::default(),
            relay: Default::default(),
            #[cfg(test)]
            owner_fake: None,
            computer: Default::default(),
            browser: Default::default(),
            client: gate::Sender::new(),
            refresh_gate: tokio::sync::Mutex::new(()),
            caller: Default::default(),
            epoch: Mutex::new(0),
            closed: Default::default(),
            cancels: Mutex::new(HashMap::new()),
            #[cfg(test)]
            pauses: Mutex::new(Vec::new()),
        }
    }
}

impl ApiState {
    // Called only while holding the credential epoch for the outgoing owner.
    pub(super) fn retire_controls(&self) {
        self.relay.reset(self);
        self.computer.retire();
        self.browser.retire_owner();
        self.caller.clear();
        self.second_step.forget();
    }

    fn epoch_guard(&self) -> std::sync::MutexGuard<'_, u64> {
        self.epoch.lock().unwrap_or_else(|p| p.into_inner())
    }
    fn current_epoch(&self) -> u64 {
        *self.epoch_guard()
    }
    fn closed_at(&self, epoch: u64) -> bool {
        epoch != 0 && self.closed.load(std::sync::atomic::Ordering::SeqCst) == epoch
    }
    /// A named point in the credential flow. Production: nothing. Tests: may
    /// block here until the test has changed the session (never called while
    /// a lock is held).
    #[cfg(not(test))]
    #[inline]
    fn checkpoint(&self, _point: &'static str) {}
    #[cfg(test)]
    fn checkpoint(&self, point: &'static str) {
        let hit = {
            let mut v = self.pauses.lock().unwrap();
            let Some(i) = v.iter().position(|(p, ..)| *p == point) else { return };
            if v[i].1 > 0 {
                v[i].1 -= 1;
                return;
            }
            v.remove(i)
        };
        let (_, _, reached, resume) = hit;
        let _ = reached.send(());
        let _ = resume.recv();
    }
    /// Pause the `skip + 1`-th arrival at `point`. Returns (reached, resume).
    #[cfg(test)]
    fn pause_at(&self, point: &'static str, skip: usize) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (reached_tx, reached_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        self.pauses.lock().unwrap().push((point, skip, reached_tx, resume_rx));
        (reached_rx, resume_tx)
    }
    /// Register a cancel handle. A duplicate id is refused (never replaces the
    /// live request's handle, which would make it uncancellable).
    fn register(&self, id: &str) -> Result<oneshot::Receiver<()>, String> {
        let (tx, rx) = oneshot::channel();
        let mut m = self.cancels.lock().map_err(|_| "Request registry unavailable".to_string())?;
        if m.contains_key(id) {
            return Err("Duplicate request id".into());
        }
        m.insert(id.to_owned(), tx);
        Ok(rx)
    }
    fn finish(&self, id: &str) {
        if let Ok(mut m) = self.cancels.lock() {
            m.remove(id);
        }
    }
}

// ── Wire types ───────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiRequest {
    library_epoch: Option<String>,
    /// Correlation id for `api_cancel`.
    id: String,
    /// The API base the user selected; honoured only while signed out.
    api_url: String,
    method: String,
    /// Relative to the API base, e.g. `/research/compare`.
    path: String,
    body: Option<Value>,
    /// Default true: attach the stored bearer.
    auth: Option<bool>,
    /// Ask for `text/event-stream`.
    sse: Option<bool>,
    /// The caller decides whether this request goes out once more: after a renewed sign-in it is
    /// answered with `SEND_AGAIN` and not replayed here.
    hold_replay: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponse {
    status: u16,
    status_text: String,
    headers: HashMap<String, String>,
    body: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiHead {
    status: u16,
    status_text: String,
    headers: HashMap<String, String>,
}

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ApiStreamEvent {
    Chunk { text: String },
    End,
    Error { message: String },
}

/// What the webview learns about the session. Deliberately no token field.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSession {
    signed_in: bool,
    /// Claims-only placeholder (see `placeholder_token`), present when signed in.
    placeholder: Option<String>,
}


/// Auth endpoints are request/response only; they are never streamed.
fn stream_allowed(norm: &str) -> Result<(), String> {
    if is_auth_path(norm) {
        Err("Auth endpoints are not streamable".into())
    } else {
        Ok(())
    }
}

/// Header of the answer to a request with `hold_replay` whose sign-in was renewed. It is not in
/// `exposable`, so no server can set it.
const SEND_AGAIN: &str = "x-braavo-send-again";

/// Nothing was done with the request; the sign-in is fresh now, and the caller may send it again.
fn send_again() -> ApiResponse {
    let st = StatusCode::UNAUTHORIZED;
    ApiResponse {
        status: st.as_u16(),
        status_text: status_text(st),
        headers: HashMap::from([(SEND_AGAIN.to_owned(), "1".to_owned())]),
        body: serde_json::json!({ "error": status_text(st) }).to_string(),
    }
}

fn reviewed_write(method: &Method, norm: &str) -> bool {
    // Require the preview account epoch and never replay its approved write.
    *method == Method::POST && (norm.starts_with("/marketplace/templates/")
        || (norm.starts_with("/companies/build/") && norm.ends_with("/confirm")))
}

/// One transparent refresh + replay: only for an authenticated 401 that holds a
/// refresh token, and never for `/auth/*` (a failed login or refresh is final).
fn should_refresh(status: StatusCode, authed: bool, has_refresh: bool, norm: &str) -> bool {
    status == StatusCode::UNAUTHORIZED && authed && has_refresh && !is_auth_path(norm)
}

// ── Credential access (host only) ────────────────────────────────────────────

/// Only an absent directory entry is missing. In particular a dangling link
/// or a file that disappears between inspection and read is a hard failure.
fn read_locked_base(dir: &Path) -> Result<Option<String>, &'static str> {
    const FAILED: &str = "Could not read the API base lock";
    let path = dir.join(BASE_FILE);
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(meta) if meta.is_file() => {}
        _ => return Err(FAILED),
    }
    let value = std::fs::read_to_string(path).map_err(|_| FAILED)?;
    let base = value.trim();
    parse_base(base)?;
    Ok(Some(base.to_owned()))
}

/// Persist the lock (write-then-rename). An error means the lock does NOT exist.
fn lock_base(dir: &Path, base: &Url) -> Result<(), String> {
    const FAILED: &str = "Could not lock the API base";
    let tmp = dir.join(format!("{BASE_FILE}.tmp"));
    std::fs::write(&tmp, base.as_str()).map_err(|_| FAILED.to_string())?;
    std::fs::rename(&tmp, dir.join(BASE_FILE)).map_err(|_| {
        let _ = std::fs::remove_file(&tmp);
        FAILED.to_string()
    })
}

/// Serialises first-request adoption so two racing requests cannot lock different bases.
static ADOPT_GATE: Mutex<()> = Mutex::new(());

/// Pick the base for this call and, when credentials exist but no lock does
/// (session saved by a build that predates the lock), lock the adopted base NOW.
/// The keychain read happens OUTSIDE the adoption gate (r8: a macOS permission
/// prompt must not stall every request). A lock is only ever written after the
/// read is repeated under the gate, so a stale "has credentials" answer cannot
/// lock a base for a session that a sign-out has since removed.
fn select_base(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, requested: &str) -> Result<Url, String> {
    // Any credential (access OR refresh) locks the base.
    let early = gate::has_credentials(dir, backend)?;
    let _gate = ADOPT_GATE.lock().unwrap_or_else(|p| p.into_inner());
    let locked = read_locked_base(dir)?;
    let has_credentials = if early && locked.is_none() { gate::has_credentials(dir, backend)? } else { early };
    // Test-only pause (runs under the adoption gate): a login may try to slip in here.
    state.checkpoint("adopt");
    let base = choose_base(requested, locked.as_deref(), has_credentials)?;
    if has_credentials {
        let legacy = auth_clear::has_legacy_login(dir)?;
        if locked.is_none() {
            if !legacy {
                return Err("Missing API base lock. Sign out and sign in again.".into());
            }
            lock_base(dir, &base)?;
        }
        // Also retire the old marker for sessions already locked by #79.
        if legacy {
            auth_clear::require_base_lock(dir)?;
        }
    }
    Ok(base)
}

/// The lock must exist and match `base` before any credential is sent to it.
/// Fixed error texts (r12), so a gate refusal carries no runtime value.
fn ensure_locked(dir: &Path, base: &Url) -> Result<(), &'static str> {
    match read_locked_base(dir)? {
        Some(l) if same_base(&parse_base(&l)?, base) => Ok(()),
        Some(_) => Err("API base is locked while signed in"),
        None => Err("API base is not locked"),
    }
}

/// The single network exit (YENI-17 r4). Every API request leaves the process
/// through `gate::send`, and a credential can only be attached there, only as a
/// `CheckedCredential`, which only `gate::credential_for_send` can build (its
/// fields are private to this module). A structural test keeps the bearer, the
/// `Authorization` header and the refresh-token body inside `send`.
mod gate {
    use super::*;

    /// Stored-session account names (r7): private to the gate. Nothing outside
    /// this module names them, so nothing outside can read or write the pair.
    const ACCT_TOKEN: &str = "auth.token";
    const ACCT_REFRESH: &str = "auth.refreshToken";

    /// The only network handle (YENI-17 r5). The `reqwest::Client` is private to
    /// this module: nothing outside `gate` can build a request, so nothing outside
    /// `gate::send` can reach the network.
    pub(super) struct Sender {
        client: reqwest::Client,
    }

    impl Sender {
        pub(super) fn new() -> Self {
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(CONNECT_TIMEOUT)
                .user_agent(concat!("Braavolabs-Desktop/", env!("CARGO_PKG_VERSION")))
                .build()
                .expect("http client");
            Self { client }
        }
    }

    /// Signed in = access token OR refresh token (a refresh token alone can mint a session).
    pub(super) fn session_of(token: Option<&str>, refresh: Option<&str>) -> AuthSession {
        match token {
            Some(t) => AuthSession { signed_in: true, placeholder: Some(placeholder_token(t)) },
            None => AuthSession { signed_in: refresh.is_some(), placeholder: refresh.map(|_| placeholder_token("")) },
        }
    }

    /// What the webview may learn about the stored session (no credential).
    pub(super) fn session(dir: &Path, backend: &dyn SecretBackend) -> Result<AuthSession, String> {
        let c = load_credentials(dir, backend)?;
        Ok(session_of(c.token.as_deref(), c.refresh_token.as_deref()))
    }

    /// Whether any credential (access OR refresh) is stored.
    pub(super) fn has_credentials(dir: &Path, backend: &dyn SecretBackend) -> Result<bool, String> {
        let c = load_credentials(dir, backend)?;
        Ok(c.token.is_some() || c.refresh_token.is_some())
    }

    pub(super) fn has_refresh(dir: &Path, backend: &dyn SecretBackend) -> Result<bool, String> {
        Ok(load_credentials(dir, backend)?.refresh_token.is_some())
    }

    /// Delete both accounts (marker kept). Used by sign-out and a rejected refresh.
    /// The API base lock goes with the credentials (r6): with no credential there
    /// is nothing to protect, and a stale lock would block a sign-in on another
    /// base. Callers hold ADOPT_GATE and then the epoch lock (that order).
    pub(super) fn clear_pair(dir: &Path, backend: &dyn SecretBackend) -> Result<(), String> {
        auth_clear::clear_auth(dir, [ACCT_TOKEN, ACCT_REFRESH], |a| backend.delete(a))?;
        match std::fs::remove_file(dir.join(BASE_FILE)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("Could not release the API base lock".into()),
        }
    }

    struct Credentials {
        token: Option<String>,
        refresh_token: Option<String>,
    }

    impl std::fmt::Debug for Credentials {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("<redacted>")
        }
    }

    fn load_credentials(dir: &Path, backend: &dyn SecretBackend) -> Result<Credentials, String> {
        if auth_clear::is_signed_out(dir)? {
            return Ok(Credentials { token: None, refresh_token: None });
        }
        crate::migrate_legacy(backend, dir)?;
        Ok(Credentials { token: backend.get(ACCT_TOKEN)?, refresh_token: backend.get(ACCT_REFRESH)? })
    }

    fn restore_account(backend: &dyn SecretBackend, account: &str, prev: &Option<String>) -> Result<(), String> {
        match prev {
            Some(v) => backend.set(account, v),
            None => backend.delete(account),
        }
    }

    /// Opaque masker (YENI-17 r6). Holds stored secret VALUES in a private field
    /// and can only mask text with them: there is no accessor, no `Debug` of the
    /// values and no way to read them from outside `mod gate`, so the values
    /// cannot be sent anywhere except through `send`.
    #[derive(Clone, Default)]
    pub(super) struct Masker {
        values: Vec<String>,
    }

    impl std::fmt::Debug for Masker {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("<redacted>")
        }
    }

    impl Masker {
        /// Nothing to mask (tests).
        #[cfg(test)]
        pub(super) fn none() -> Self {
            Self::default()
        }

        /// Values go IN only (longest first, so a long secret is not cut by a short one).
        pub(super) fn from_values(mut values: Vec<String>) -> Self {
            values.sort_by_key(|s| std::cmp::Reverse(s.len()));
            values.dedup();
            Self { values }
        }

        /// Mask the credentials stored right now.
        pub(super) fn snapshot(dir: &Path, backend: &dyn SecretBackend) -> Result<Self, String> {
            let c = load_credentials(dir, backend)?;
            Ok(Self::from_values(c.token.into_iter().chain(c.refresh_token).collect()))
        }

        /// This masker plus another one (a new masker; nothing is exposed).
        pub(super) fn union(&self, other: &Masker) -> Self {
            Self::from_values(self.values.iter().chain(other.values.iter()).cloned().collect())
        }

        /// This masker plus extra values to hide.
        pub(super) fn extended(&self, extra: Vec<String>) -> Self {
            Self::from_values(self.values.iter().cloned().chain(extra).collect())
        }

        /// Replace every occurrence of a stored secret VALUE with a mask, whatever
        /// the field or line it sits in.
        pub(super) fn mask(&self, text: &str) -> String {
            let mut out = text.to_owned();
            for s in self.values.iter().filter(|s| s.len() >= MIN_MASKED_SECRET) {
                if out.contains(s.as_str()) {
                    out = out.replace(s.as_str(), MASK);
                }
            }
            out
        }
    }

    /// Persist the rotated pair as one unit: if any step fails, both accounts are put
    /// back as they were, so no half-written pair (new token, old refresh) remains;
    /// if even the restore fails, both accounts are deleted (signed out, never mixed).
    /// `replace_refresh`: a login without a refresh token must drop the previous
    /// account's refresh token instead of pairing it with the new access token.
    pub(super) fn store_credentials(
        dir: &Path,
        backend: &dyn SecretBackend,
        token: &str,
        refresh_token: Option<&str>,
        replace_refresh: bool,
    ) -> Result<(), String> {
        let prev_token = backend.get(ACCT_TOKEN)?;
        let prev_refresh = backend.get(ACCT_REFRESH)?;
        let written = (|| {
            backend.set(ACCT_TOKEN, token)?;
            match refresh_token {
                Some(r) => backend.set(ACCT_REFRESH, r)?,
                None if replace_refresh => backend.delete(ACCT_REFRESH)?,
                None => {}
            }
            auth_clear::allow_rehydrate(dir)
        })();
        if written.is_err() {
            let a = restore_account(backend, ACCT_TOKEN, &prev_token);
            let b = restore_account(backend, ACCT_REFRESH, &prev_refresh);
            if a.is_err() || b.is_err() {
                // Last resort: a half pair is worse than no pair.
                let _ = backend.delete(ACCT_TOKEN);
                let _ = backend.delete(ACCT_REFRESH);
            }
        }
        written
    }

    /// Legacy plaintext file shape (read once, then deleted by the caller).
    #[derive(serde::Deserialize, Default)]
    #[serde(default, rename_all = "camelCase")]
    struct LegacySecrets {
        token: Option<String>,
        refresh_token: Option<String>,
    }

    impl std::fmt::Debug for LegacySecrets {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("<redacted>")
        }
    }

    /// Parse a legacy `secrets.json` and move its pair into the backend. The file
    /// stays untouched when a `set` fails. Returns whether it parsed.
    pub(super) fn migrate_legacy_secrets(backend: &dyn SecretBackend, bytes: &[u8]) -> Result<bool, String> {
        let Ok(s) = serde_json::from_slice::<LegacySecrets>(bytes) else { return Ok(false) };
        if let Some(t) = s.token {
            backend.set(ACCT_TOKEN, &t)?;
        }
        if let Some(r) = s.refresh_token {
            backend.set(ACCT_REFRESH, &r)?;
        }
        Ok(true)
    }

    /// What a successful refresh left behind. Carries no value.
    #[derive(Debug, PartialEq, Eq)]
    pub(super) enum RefreshOutcome {
        /// The rotated pair is stored.
        Stored,
        /// The session changed while the refresh was in flight; nothing was stored.
        Stale,
    }

    /// Read and apply a successful `/auth/refresh` answer (r7). The response body
    /// is parsed, validated and stored HERE: the new tokens exist only inside this
    /// function; the caller learns only the outcome. Error texts are fixed (r12):
    /// nothing read here can ride out in one.
    pub(super) async fn apply_refresh_response(
        state: &ApiState,
        p: &Prepared,
        backend: &dyn SecretBackend,
        started_at: u64,
        resp: reqwest::Response,
    ) -> Result<RefreshOutcome, (u16, &'static str)> {
        let text = resp.text().await.map_err(|_| (503u16, "Authentication refresh temporarily unavailable"))?;
        let invalid = || (503u16, "Invalid authentication response");
        let v: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
        let token = v.get("token").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or_else(invalid)?.to_owned();
        let new_refresh = match v.get("refreshToken") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            Some(_) => return Err(invalid()),
        };
        state.checkpoint("refresh-store");
        // A sign-out (or login) that began while this refresh was in flight wins:
        // its epoch bump means this result must not resurrect the old session.
        let epoch = state.epoch_guard();
        if *epoch != started_at {
            return Ok(RefreshOutcome::Stale);
        }
        store_credentials(&p.dir, backend, &token, new_refresh.as_deref(), false)
            .map_err(|_| (503u16, "Unable to persist refreshed session"))?;
        Ok(RefreshOutcome::Stored)
    }

    /// A response body as received, before any masking. Only the gate can look
    /// inside: outside, it can be masked (`sanitized`) or, for a login answer,
    /// absorbed (`into_login_body`). There is no accessor.
    pub(super) struct RawBody {
        text: String,
    }

    /// Never prints the body (it may hold tokens).
    impl std::fmt::Debug for RawBody {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("<redacted>")
        }
    }

    impl RawBody {
        /// Every ordinary body leaves the host masked.
        pub(super) fn sanitized(&self, secrets: &Masker) -> String {
            sanitize_body(&self.text, secrets)
        }

        /// The answer of a sign-in route (`/auth/login`, `/auth/second-step`): parse it,
        /// keep the tokens (or the handle of a question) here, and return the body the
        /// webview may see (scrubbed). `answer`: its status and the sign-in it belongs to.
        pub(super) fn into_login_body(
            self,
            state: &ApiState,
            p: &Prepared,
            backend: &dyn SecretBackend,
            gov: &Governance,
            secrets: &Masker,
            answer: (StatusCode, u64),
        ) -> Result<String, String> {
            let (status, turn) = answer;
            match serde_json::from_str::<Value>(&self.text) {
                Ok(v) if !status.is_success() => {
                    state.second_step.refused(turn, &p.base, status, &v);
                    Ok(sanitize_body(&self.text, secrets))
                }
                Ok(mut v) => {
                    absorb_login(state, p, backend, gov, &mut v, secrets, turn)?;
                    Ok(v.to_string())
                }
                Err(_) => Ok(sanitize_body(&self.text, secrets)),
            }
        }
    }

    pub(super) async fn read_bounded(resp: reqwest::Response) -> Result<RawBody, String> {
        let mut out: Vec<u8> = Vec::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let c = chunk.map_err(|_| "API response failed".to_string())?;
            if out.len() + c.len() > MAX_RESPONSE_BODY {
                return Err("API response too large".into());
            }
            out.extend_from_slice(&c);
        }
        Ok(RawBody { text: String::from_utf8_lossy(&out).into_owned() })
    }

    /// The login request WAS sent and answered; its session was replaced by a newer one.
    const LOGIN_REPLACED: &str = "A newer sign-in replaced this one";

    /// A sign-in answer: keep the credential here, hand the webview a scrubbed body.
    fn absorb_login(
        state: &ApiState,
        p: &Prepared,
        backend: &dyn SecretBackend,
        gov: &Governance,
        body: &mut Value,
        secrets: &Masker,
        turn: u64,
    ) -> Result<(), String> {
        let token = body.get("token").and_then(Value::as_str).map(str::to_owned);
        let refresh_token = body.get("refreshToken").and_then(Value::as_str).map(str::to_owned);
        if let Some(t) = token {
            {
                // Lock write + credential store are ONE step under the adoption gate:
                // two concurrent logins cannot leave base B locked with A's tokens.
                let _gate = ADOPT_GATE.lock().unwrap_or_else(|p| p.into_inner());
                let mut epoch = state.epoch_guard();
                // A login response prepared in an older session (a sign-out or another
                // login landed since) must not overwrite what is there now.
                if *epoch != p.epoch {
                    return Err(LOGIN_REPLACED.to_owned());
                }
                // Nor may an answer whose sign-in was left, or followed by another
                // attempt, meanwhile: the page shows the newer one.
                if !state.second_step.current(turn) {
                    return Err(LOGIN_REPLACED.to_owned());
                }
                *epoch += 1;
                state.retire_controls();
                if let Ok(mut g) = gov.0.lock() {
                    g.invalidate_all();
                }
                // Lock first: if the lock cannot be written, no credential is stored.
                lock_base(&p.dir, &p.base)?;
                store_credentials(&p.dir, backend, &t, refresh_token.as_deref(), true)?;
            }
            let mut fresh = vec![t.clone()];
            fresh.extend(refresh_token);
            let secrets = secrets.extended(fresh);
            scrub_auth_body(body, Some(placeholder_token(&t)), &secrets);
        } else {
            scrub_auth_body(body, None, secrets);
        }
        Ok(())
    }

    /// Tests drive the login absorption with a ready-made body, as the open sign-in.
    #[cfg(test)]
    pub(super) fn absorb_login_for_tests(
        state: &ApiState,
        p: &Prepared,
        backend: &dyn SecretBackend,
        gov: &Governance,
        body: &mut Value,
        secrets: &Masker,
    ) -> Result<(), String> {
        absorb_login(state, p, backend, gov, body, secrets, state.second_step.turn())
    }

    /// Which stored credential a send needs.
    #[derive(Clone, Copy)]
    pub(super) enum Which {
        Access,
        Refresh,
    }

    /// A stored credential that passed the lock check for `base` while the
    /// session epoch was `epoch`. Cannot be built outside this module.
    pub(super) struct CheckedCredential {
        base: Url,
        epoch: u64,
        value: String,
    }

    /// Never prints the value.
    impl std::fmt::Debug for CheckedCredential {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("<redacted>")
        }
    }

    impl CheckedCredential {
        pub(super) fn epoch(&self) -> u64 {
            self.epoch
        }
        /// Compare two checked values without handing either one out.
        pub(super) fn same_value(&self, other: &CheckedCredential) -> bool {
            self.value == other.value
        }
    }

    /// Why a send did not happen. The texts are fixed (`&'static str`, r12): no
    /// value read inside the gate can leave it in an error.
    pub(super) enum SendError {
        /// The session the request belongs to is gone (sign-out, login, clear,
        /// rejected refresh). Nothing was sent.
        Stale,
        /// Refused before sending (lock or destination mismatch).
        Refused(&'static str),
        /// The network attempt failed.
        Network(&'static str),
    }

    pub(super) const STALE: &str = "Session changed; request not sent";

    /// The stored session could not be read for a send (fixed text, r12).
    const CREDENTIALS_UNREADABLE: &str = "Could not read the saved session";

    impl From<SendError> for String {
        fn from(e: SendError) -> String {
            match e {
                SendError::Stale => STALE.to_owned(),
                SendError::Refused(m) | SendError::Network(m) => m.to_owned(),
            }
        }
    }

    /// The only way to obtain a sendable credential. Loaded and checked under the
    /// epoch lock: it is handed out only if the request's session (`p.epoch`) is
    /// still the current one and the base lock matches `p.base`. `None` means
    /// there is nothing stored (nothing will be attached).
    pub(super) fn credential_for_send(
        state: &ApiState,
        p: &Prepared,
        backend: &dyn SecretBackend,
        which: Which,
    ) -> Result<Option<CheckedCredential>, SendError> {
        let epoch = state.epoch_guard();
        let creds = load_credentials(&p.dir, backend).map_err(|_| SendError::Refused(CREDENTIALS_UNREADABLE))?;
        let value = match which {
            Which::Access => creds.token,
            Which::Refresh => creds.refresh_token,
        };
        let Some(value) = value else { return Ok(None) };
        if *epoch != p.epoch {
            return Err(SendError::Stale);
        }
        ensure_locked(&p.dir, &p.base).map_err(SendError::Refused)?;
        Ok(Some(CheckedCredential { base: p.base.clone(), epoch: p.epoch, value }))
    }

    /// What goes on the wire, minus any credential.
    pub(super) struct Outgoing<'a> {
        pub(super) method: Method,
        pub(super) url: Url,
        /// JSON body; never carries a credential (see `refresh_in_body`).
        pub(super) body: Option<&'a Value>,
        pub(super) sse: bool,
        pub(super) timeout: Duration,
        pub(super) pairing: Option<&'a owner::Permit>,
        /// Where the key for the caller proof is (EK1-06). `None`: this request never carries one.
        pub(super) caller: Option<&'a dyn SecretBackend>,
    }

    /// A send that carries no credential still goes only where the session is
    /// locked: inside the locked base. With no lock (signed out, first login) the
    /// destination must be an allowed API base shape (https, or http on loopback).
    fn check_anonymous_target(dir: &Path, url: &Url) -> Result<(), SendError> {
        const REFUSED: &str = "Request must remain inside the configured API";
        match read_locked_base(dir).map_err(SendError::Refused)? {
            Some(l) => {
                let locked = parse_base(&l).map_err(SendError::Refused)?;
                if inside_base(&locked, url) {
                    Ok(())
                } else {
                    Err(SendError::Refused(REFUSED))
                }
            }
            None => {
                let ok = url.scheme() == "https" || (url.scheme() == "http" && url.host_str().is_some_and(is_loopback_host));
                if ok {
                    Ok(())
                } else {
                    Err(SendError::Refused(REFUSED))
                }
            }
        }
    }

    /// Send one request. Each attached credential is re-validated NOW: its epoch
    /// must still be current, the destination must sit inside the base it was
    /// checked for, and that base must still be the locked one. Otherwise nothing
    /// is sent. `refresh_in_body` puts the refresh token into the JSON object body
    /// as `refreshToken` (refresh and sign-out).
    pub(super) async fn send(
        state: &ApiState,
        dir: &Path,
        out: Outgoing<'_>,
        bearer: Option<&CheckedCredential>,
        refresh_in_body: Option<&CheckedCredential>,
    ) -> Result<reqwest::Response, SendError> {
        state.checkpoint("send");
        if bearer.is_none() && refresh_in_body.is_none() {
            check_anonymous_target(dir, &out.url)?;
        }
        for c in bearer.iter().chain(refresh_in_body.iter()) {
            if state.current_epoch() != c.epoch {
                return Err(SendError::Stale);
            }
            if !inside_base(&c.base, &out.url) {
                return Err(SendError::Refused("Request must remain inside the configured API"));
            }
            ensure_locked(dir, &c.base).map_err(SendError::Refused)?;
        }
        let mut body = out.body.cloned();
        if let Some(c) = refresh_in_body {
            let mut map = match body {
                None => serde_json::Map::new(),
                Some(Value::Object(m)) => m,
                Some(_) => return Err(SendError::Refused("Request body must be a JSON object")),
            };
            map.insert("refreshToken".into(), Value::String(c.value.clone()));
            body = Some(Value::Object(map));
        }
        // EK1-06: which app is calling, signed over exactly this attempt for the account of this bearer.
        // Without a usable key it goes out as before, and the server decides.
        let mut caller = None;
        if let (true, Some(c), Some(backend)) = (state.caller.on(), bearer, out.caller) {
            let method = out.method.as_str();
            if crate::computer_executor::caller::covers(method, &normalized_api_path(&c.base, &out.url)) {
                let path = &out.url[url::Position::BeforePath..url::Position::AfterQuery];
                let path = path.strip_prefix(c.base.path().trim_end_matches('/')).unwrap_or(path);
                let at = crate::computer_dispatch::wall_ms();
                caller = owner_of(&c.base, &c.value)
                    .and_then(|owner| state.caller.header(backend, &owner, method, path, body.as_ref(), at))
                    .and_then(|raw| reqwest::header::HeaderValue::from_str(&raw).ok());
                if let Some(h) = &mut caller {
                    h.set_sensitive(true);
                }
                state.checkpoint("caller");
                // The key store may have taken long: the session can be over by now.
                if state.current_epoch() != c.epoch {
                    state.caller.clear();
                    return Err(SendError::Stale);
                }
                ensure_locked(dir, &c.base).map_err(SendError::Refused)?;
            }
        }
        // Pairing never follows redirects or retries, including HTTP/2 retries.
        let once;
        let mut pairing = None;
        let client = if let Some(permit) = out.pairing {
            if out.sse || out.method != Method::POST || refresh_in_body.is_some() {
                return Err(SendError::Stale);
            }
            once = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .connect_timeout(CONNECT_TIMEOUT)
                .build().map_err(|_| SendError::Refused("Pairing unavailable"))?;
            let epoch = bearer.ok_or(SendError::Stale)?.epoch();
            if state.current_epoch() != epoch { return Err(SendError::Stale); }
            if let Some(raw) = permit.validate(state, epoch, &out.url, out.body).map_err(|_| SendError::Stale)? {
                let mut h = reqwest::header::HeaderValue::from_str(&raw).map_err(|_| SendError::Stale)?;
                h.set_sensitive(true);
                pairing = Some(h);
            }
            if state.current_epoch() != epoch { return Err(SendError::Stale); }
            ensure_locked(dir, &bearer.ok_or(SendError::Stale)?.base).map_err(SendError::Refused)?;
            if !permit.live(state, epoch) { return Err(SendError::Stale); }
            &once
        } else {
            &state.client.client
        };
        let mut rb = client.request(out.method, out.url).header("Content-Type", "application/json");
        if let Some(h) = pairing {
            rb = rb.header("X-Braavo-Pairing-Handle", h);
        }
        if let Some(h) = caller {
            rb = rb.header("X-Braavo-Caller", h);
        }
        if out.sse {
            rb = rb.header("Accept", "text/event-stream");
        } else {
            rb = rb.timeout(out.timeout);
        }
        if let Some(c) = bearer {
            rb = rb.bearer_auth(&c.value);
        }
        if let Some(b) = body {
            rb = rb.body(b.to_string());
        }
        #[cfg(test)]
        if let Some(fake) = state.owner_fake {
            return Ok(fake(rb.build().expect("test request")));
        }
        let network = |e: reqwest::Error| {
            SendError::Network(if e.is_timeout() { "API request timed out" } else { "API request failed" })
        };
        if out.sse {
            // A stream has no total timeout, but its head must arrive.
            match tokio::time::timeout(SSE_HEAD_TIMEOUT, rb.send()).await {
                Ok(r) => r.map_err(network),
                Err(_) => Err(SendError::Network("API request timed out")),
            }
        } else {
            rb.send().await.map_err(network)
        }
    }

    /// Test fixtures only: the names, so tests can look at a fake backend.
    #[cfg(test)]
    pub(crate) mod accounts {
        pub(crate) const ACCT_TOKEN: &str = super::ACCT_TOKEN;
        pub(crate) const ACCT_REFRESH: &str = super::ACCT_REFRESH;
    }
}

use gate::{CheckedCredential, Outgoing, RefreshOutcome, SendError, Which};
#[cfg(test)]
use gate::store_credentials;
#[cfg(test)]
pub(crate) use gate::accounts::{ACCT_REFRESH, ACCT_TOKEN};

/// One-shot migration of a pre-S-010 `secrets.json` (r7): the file content goes IN
/// to the gate, which parses it and stores the pair; nothing comes back out.
/// `Ok(false)`: the content did not parse (the caller quarantines the file).
pub(crate) fn migrate_legacy_secrets(backend: &dyn SecretBackend, bytes: &[u8]) -> Result<bool, String> {
    gate::migrate_legacy_secrets(backend, bytes)
}

/// Sign-out of the local credential: epoch bumped (in-flight refreshes will not
/// write), gate invalidated, both accounts deleted, marker kept.
pub(crate) fn clear_local(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, gov: &Governance) -> Result<(), String> {
    clear_local_if(state, dir, backend, gov, None)
}

/// `only_epoch`: clear only while the session is still that epoch (a logout that
/// belongs to an older session must not sign out a newer one).
fn clear_local_if(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, gov: &Governance, only_epoch: Option<u64>) -> Result<(), String> {
    let _adopt = ADOPT_GATE.lock().unwrap_or_else(|p| p.into_inner());
    let mut epoch = state.epoch_guard();
    if only_epoch.is_some_and(|e| e != *epoch) {
        return Ok(());
    }
    *epoch += 1;
    state.retire_controls();
    if let Ok(mut g) = gov.0.lock() {
        g.invalidate_all();
    }
    gate::clear_pair(dir, backend)
}

// ── Commands ─────────────────────────────────────────────────────────────────

/// Signed-in state for startup. Returns NO credential, only a claims-only placeholder.
#[tauri::command]
pub fn auth_session(app: AppHandle) -> Result<AuthSession, String> {
    let dir = config_dir(&app)?;
    let backend = make_backend(&dir);
    gate::session(&dir, backend.as_ref())
}

#[tauri::command]
pub async fn owner_pairing(
    app: tauri::AppHandle, window: tauri::WebviewWindow, state: tauri::State<'_, ApiState>, request: Value,
) -> Result<Value, String> {
    if window.label() != crate::MAIN_WINDOW_LABEL || option_env!("BRAAVO_G16_OWNER") != Some("1") {
        return Err("Unavailable".into());
    }
    let dir = config_dir(&app)?;
    let backend = make_backend(&dir);
    owner::enroll::step(&state, &dir, backend.as_ref(), request, |message| async move {
        crate::native_confirm(&app, Some(&window), &message).await
    }).await.ok_or_else(|| "Pairing unavailable".into())
}

// ── Desktop executor client (BIL-02 d) ───────────────────────────────────────

const EXECUTOR: &str = "/executor/v1";

/// The signed-in session one executor turn belongs to. Holds no credential: every request goes
/// through the gate and is refused once this session has ended.
#[derive(Clone, PartialEq)]
pub(crate) struct NativeSession {
    epoch: u64,
    base: Url,
}

/// Whose session this is at the API `base`. Reads the claims only and keeps nothing of the credential.
fn owner_of(base: &Url, session: &str) -> Option<crate::computer_executor::key::Owner> {
    let (user, tenant) = claims_of(session)?;
    let id = |s: Option<String>| s.filter(|s| (1..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    Some(crate::computer_executor::key::Owner { api: base.as_str().trim_end_matches('/').to_owned(), tenant_id: id(tenant)?, user_id: id(user)? })
}

/// The account of the stored session and the API it is locked to. `None` = not signed in.
pub(crate) fn native_session(state: &ApiState, dir: &Path, backend: &dyn SecretBackend) -> Option<(crate::computer_executor::key::Owner, NativeSession)> {
    native_session_or_refusal(state, dir, backend).ok().flatten()
}

/// The same, with a key store that refuses to be read (`Err`) told from nobody being signed in.
#[allow(clippy::type_complexity)]
pub(crate) fn native_session_or_refusal(state: &ApiState, dir: &Path, backend: &dyn SecretBackend) -> Result<Option<(crate::computer_executor::key::Owner, NativeSession)>, String> {
    // Before the credentials are read: a login that lands after this makes the session stale.
    let epoch = state.current_epoch();
    let Some(base) = read_locked_base(dir).ok().flatten().and_then(|base| parse_base(&base).ok()) else { return Ok(None) };
    let owner = gate::session(dir, backend)?.placeholder.and_then(|token| owner_of(&base, &token));
    Ok(owner.map(|owner| (owner, NativeSession { epoch, base })))
}

impl ApiState {
    pub(crate) fn holds(&self, session: &NativeSession) -> bool {
        self.current_epoch() == session.epoch
    }
}

/// One request below `/executor/v1` with the owner's bearer, refreshed once on a 401 like every
/// other call. `wanted` is asked right before every send. `None` = no answer. A 204 has a null body; so
/// does an unreadable one.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn executor_call(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, gov: &Governance, session: &NativeSession, method: &str, path: &str, body: Option<&Value>, limit: Duration, wanted: &(dyn Fn() -> bool + Send + Sync)) -> Option<(u16, Value)> {
    native_call_while(state, dir, backend, gov, session, method, &format!("{EXECUTOR}{path}"), body, limit, wanted).await
}

/// One request of the native process itself to `route` below the API base, in the name of the
/// signed-in person. The same rules as [`executor_call`].
#[allow(clippy::too_many_arguments)]
pub(crate) async fn native_call(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, gov: &Governance, session: &NativeSession, method: &str, route: &str, body: Option<&Value>, limit: Duration) -> Option<(u16, Value)> {
    native_call_while(state, dir, backend, gov, session, method, route, body, limit, &|| true).await
}

/// The same, but nothing is sent once `wanted` is false: reading the key store and renewing the sign-in
/// take time, and a Stop may come meanwhile.
#[allow(clippy::too_many_arguments)]
async fn native_call_while(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, gov: &Governance, session: &NativeSession, method: &str, route: &str, body: Option<&Value>, limit: Duration, wanted: &(dyn Fn() -> bool + Send + Sync)) -> Option<(u16, Value)> {
    let method = Method::from_bytes(method.as_bytes()).ok()?;
    let url = resolve_url(&session.base, route).ok()?;
    let norm = normalized_api_path(&session.base, &url);
    let p = Prepared { pairing_id: None, dir: dir.to_owned(), base: session.base.clone(), url, method, norm, epoch: session.epoch };
    // The gate knows the routes that want no proof, `/executor/v1` among them.
    let out = || Outgoing { pairing: None, caller: Some(backend), method: p.method.clone(), url: p.url.clone(), body, sse: false, timeout: limit };
    let before = Masker::snapshot(dir, backend).ok()?;
    let access = gate::credential_for_send(state, &p, backend, Which::Access).ok()??;
    if !wanted() {
        return None;
    }
    let mut resp = gate::send(state, dir, out(), Some(&access), None).await.ok()?;
    if should_refresh(resp.status(), true, gate::has_refresh(dir, backend).ok()?, &p.norm) {
        // Never cut short by `limit`: a rotated token that is not stored would sign the user out.
        // A refresh that failed for now is no answer: this 401 says nothing about the request.
        if let Some(fresh) = refresh(state, &p, backend, Some(&access), gov).await.ok()? {
            if !wanted() {
                return None;
            }
            resp = gate::send(state, dir, out(), Some(&fresh), None).await.ok()?;
        }
    }
    let status = resp.status().as_u16();
    let raw = gate::read_bounded(resp).await.ok()?;
    let text = raw.sanitized(&before.union(&Masker::snapshot(dir, backend).ok()?));
    if state.current_epoch() != session.epoch {
        return None;
    }
    Some((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
}

/// Ask the paired phone of this owner session to approve the execution of one assignment's effect.
/// Whether a verified phone of this session can be asked now.
pub(crate) fn executor_phone(state: &ApiState, session: &NativeSession) -> bool {
    owner::enroll::phone_ready(state, session)
}

pub(crate) async fn executor_ask(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, session: &NativeSession, assignment: &str, request: &str, place: Option<&crate::computer_review::Place>) -> crate::computer_executor::Ask {
    owner::enroll::ask_grant(state, dir, backend, session, assignment, request, place).await
}

pub(crate) async fn executor_ask_click(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, session: &NativeSession, assignment: &str, request: &str, shown: &crate::computer_executor::Shown) -> Result<crate::computer_executor::Asked, bool> {
    owner::enroll::ask_click(state, dir, backend, session, assignment, request, shown).await
}

pub(crate) async fn executor_deposit(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, session: &NativeSession, approval: &str, picture: &crate::computer_frame::Picture) -> Option<bool> {
    owner::enroll::deposit(state, dir, backend, session, approval, picture).await
}

pub(crate) async fn executor_revoke(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, session: &NativeSession, approval: &str) -> bool {
    owner::enroll::revoke(state, dir, backend, session, approval).await
}

/// BIL-03: ask this owner session's one verified phone for a site permission. `Err(true)`: nothing was sent.
pub(crate) async fn site_ask_phone(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, session: &NativeSession, question: Value) -> Result<Value, bool> {
    owner::enroll::ask_site(state, dir, backend, session, question).await
}

/// A freshness fence, never a role, bearer or authorization grant.
#[tauri::command]
pub fn library_epoch(window: tauri::WebviewWindow, state: State<'_, ApiState>) -> Result<String, String> {
    if window.label() != crate::MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    Ok(state.current_epoch().to_string())
}

/// Abort an in-flight `api_request` / `api_stream`.
#[tauri::command]
pub fn api_cancel(state: State<'_, ApiState>, id: String) {
    if let Ok(mut m) = state.cancels.lock() {
        if let Some(tx) = m.remove(&id) {
            let _ = tx.send(());
        }
    }
}

/// The person left the code question at sign-in; a late answer to it stores nothing.
#[tauri::command]
pub fn second_step_drop(state: State<'_, ApiState>) {
    state.second_step.forget();
}

struct Prepared {
    pairing_id: Option<(std::sync::Arc<()>, bool)>,
    dir: std::path::PathBuf,
    base: Url,
    url: Url,
    method: Method,
    /// Normalized path relative to the base (decoded, lowercased); routing only.
    norm: String,
    /// The session epoch when the request was made. A credential is attached
    /// (first send, replay, refresh) only while this is still the current epoch.
    epoch: u64,
}

fn prepare_in(state: &ApiState, dir: &Path, backend: &dyn SecretBackend, req: &ApiRequest) -> Result<Prepared, String> {
    // Taken BEFORE the credentials are read: a login or sign-out that lands after
    // this point makes every credential of this request stale.
    let epoch = state.current_epoch();
    let pairing_id = state.owner.snapshot();
    let method = match req.method.to_ascii_uppercase().as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        _ => return Err("Method not allowed".into()),
    };
    if let Some(b) = &req.body {
        if b.to_string().len() > MAX_REQUEST_BODY {
            return Err("Request body too large".into());
        }
    }
    let base = select_base(state, dir, backend, &req.api_url)?;
    let url = resolve_url(&base, &req.path)?;
    let norm = normalized_api_path(&base, &url);
    if (req.library_epoch.is_some() || reviewed_write(&method, &norm))
        && (req.library_epoch.as_deref() != Some(epoch.to_string().as_str()) || req.auth == Some(false)) {
        return Err("Stale library session".into());
    }
    // The raw owner/phone issuance response must never reach a renderer.
    if norm.split('/').filter(|part| !part.is_empty()).eq(["auth", "pairing-session"])
        || norm.split('/').find(|part| !part.is_empty()) == Some("device-pairing") {
        return Err("Pairing requires native confirmation".into());
    }
    // Enrollment, claims, reports, released work and settlements belong to the native executor client.
    let mut parts = norm.split('/').filter(|part| !part.is_empty());
    if parts.next() == Some("executor") && (method != Method::GET || parts.next_back() == Some("effect")) {
        return Err("The computer executor is native".into());
    }
    // The picture of a click goes from native to the phone and is not for a renderer.
    if norm.split('/').find(|part| !part.is_empty()) == Some("approval-frames") {
        return Err("The picture for the phone is native".into());
    }
    Ok(Prepared { pairing_id, dir: dir.to_path_buf(), base, url, method, norm, epoch })
}

/// A credential check inside `refresh`: a stale session means "no refresh, no
/// replay" (`Ok(None)` upstream); any other refusal is an error.
fn refresh_check<T>(r: Result<T, SendError>) -> Result<Result<T, ()>, (u16, String)> {
    match r {
        Ok(v) => Ok(Ok(v)),
        Err(SendError::Stale) => Ok(Err(())),
        Err(SendError::Refused(m)) => Err((0, String::from(m))),
        Err(SendError::Network(_)) => Err((503, "Authentication refresh temporarily unavailable".into())),
    }
}

const ACCOUNT_CLOSED: &str = "This account has been closed";

/// The server's own answer for a closed account; nothing more is sent for it.
fn account_closed() -> ApiResponse {
    let status = StatusCode::FORBIDDEN;
    ApiResponse {
        status: status.as_u16(),
        status_text: status_text(status),
        headers: HashMap::new(),
        body: serde_json::json!({ "code": "ACCOUNT_CLOSED", "error": ACCOUNT_CLOSED }).to_string(),
    }
}

/// Does this refusal of a refresh say that the account was closed? An unreadable one does not.
async fn says_closed(p: &Prepared, backend: &dyn SecretBackend, resp: reqwest::Response) -> bool {
    let Ok(raw) = gate::read_bounded(resp).await else { return false };
    let Ok(secrets) = Masker::snapshot(&p.dir, backend) else { return false };
    serde_json::from_str::<Value>(&raw.sanitized(&secrets)).is_ok_and(|v| v["code"] == "ACCOUNT_CLOSED")
}

/// Rotate the pair once (single flight). Returns the fresh access token (checked
/// for this request's session and base), `None` if there is nothing to replay
/// with (refresh rejected, no refresh token, or the session changed), or an
/// `Err((status, message))` for a transient / protocol failure; 403 there means
/// that the account was closed.
async fn refresh(
    state: &ApiState,
    p: &Prepared,
    backend: &dyn SecretBackend,
    used: Option<&CheckedCredential>,
    gov: &Governance,
) -> Result<Option<CheckedCredential>, (u16, String)> {
    let _flight = state.refresh_gate.lock().await;
    // The request's session is gone (sign-out / login / clear): no refresh, no replay.
    if state.current_epoch() != p.epoch {
        return if state.closed_at(p.epoch + 1) { Err((403, ACCOUNT_CLOSED.into())) } else { Ok(None) };
    }
    // Someone already rotated while we waited: reuse the fresh token, checked
    // like every other credential (same session, locked base).
    if let Some(used) = used {
        match refresh_check(gate::credential_for_send(state, p, backend, Which::Access))? {
            Ok(Some(now)) if !now.same_value(used) => return Ok(Some(now)),
            Ok(_) => {}
            Err(()) => return Ok(None),
        }
    }
    // The refresh token may only ever go to the locked base, in this session.
    let refresh_cred = match refresh_check(gate::credential_for_send(state, p, backend, Which::Refresh))? {
        Ok(Some(c)) => c,
        Ok(None) | Err(()) => return Ok(None),
    };
    let started_at = refresh_cred.epoch();
    let url = resolve_url(&p.base, "/auth/refresh").map_err(|e| (0, e))?;
    let out = Outgoing { pairing: None, caller: None, method: Method::POST, url, body: None, sse: false, timeout: REQUEST_TIMEOUT };
    let resp = match refresh_check(gate::send(state, &p.dir, out, None, Some(&refresh_cred)).await)? {
        Ok(r) => r,
        Err(()) => return Ok(None),
    };
    let status = resp.status();
    if !status.is_success() {
        if status == StatusCode::REQUEST_TIMEOUT || status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
            return Err((status.as_u16(), "Authentication refresh temporarily unavailable".into()));
        }
        let closed = status == StatusCode::FORBIDDEN && says_closed(p, backend, resp).await;
        if closed || status == StatusCode::BAD_REQUEST || status == StatusCode::UNAUTHORIZED {
            // The server rejected the refresh token: it is dead, drop the pair
            // (unless a sign-out or login already replaced the session).
            let _adopt = ADOPT_GATE.lock().unwrap_or_else(|p| p.into_inner());
            let mut epoch = state.epoch_guard();
            if *epoch == started_at {
                *epoch += 1;
                state.retire_controls();
                if let Ok(mut g) = gov.0.lock() {
                    g.invalidate_all();
                }
                let _ = gate::clear_pair(&p.dir, backend);
                if closed {
                    state.closed.store(*epoch, std::sync::atomic::Ordering::SeqCst);
                    return Err((403, ACCOUNT_CLOSED.into()));
                }
            }
        }
        return Ok(None);
    }
    // The answer is parsed and stored inside the gate; only the outcome comes back.
    let outcome = gate::apply_refresh_response(state, p, backend, started_at, resp).await.map_err(|(s, m)| (s, String::from(m)))?;
    if outcome == RefreshOutcome::Stale {
        return Ok(None);
    }
    if let Ok(mut g) = gov.0.lock() {
        g.invalidate_all();
    }
    // The new token goes back through the same check as every other credential.
    Ok(refresh_check(gate::credential_for_send(state, p, backend, Which::Access))?.unwrap_or(None))
}

fn collect_headers(resp: &reqwest::Response) -> HashMap<String, String> {
    resp.headers()
        .iter()
        .filter(|(k, _)| exposable(k.as_str()))
        .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.as_str().to_owned(), v.to_owned())))
        .collect()
}

fn status_text(s: StatusCode) -> String {
    s.canonical_reason().unwrap_or("").to_owned()
}

/// Send with the stored bearer; one transparent refresh + replay on 401
/// (never for `/auth/*`, never once the request's session has changed).
/// `with_refresh_body`: sign-out, the host adds its refresh token to the body.
async fn send_authed(
    state: &ApiState,
    p: &Prepared,
    req: &ApiRequest,
    backend: &dyn SecretBackend,
    gov: &Governance,
    with_refresh_body: bool,
) -> Result<Result<reqwest::Response, ApiResponse>, String> {
    let authed = req.auth != Some(false);
    let bearer = if authed { gate::credential_for_send(state, p, backend, Which::Access).map_err(String::from)? } else { None };
    if authed && bearer.is_none() && state.closed_at(p.epoch) {
        return Ok(Err(account_closed()));
    }
    let refresh_body =
        if with_refresh_body { gate::credential_for_send(state, p, backend, Which::Refresh).map_err(String::from)? } else { None };
    let has_refresh = authed && gate::has_refresh(&p.dir, backend)?;
    let out = || Outgoing {
        pairing: None,
        caller: Some(backend),
        method: p.method.clone(),
        url: p.url.clone(),
        body: req.body.as_ref(),
        sse: req.sse == Some(true),
        // Sign-out must not hang on a dead network: the local clear follows it.
        timeout: if p.norm == "/auth/logout" { LOGOUT_TIMEOUT } else { REQUEST_TIMEOUT },
    };
    let resp = gate::send(state, &p.dir, out(), bearer.as_ref(), refresh_body.as_ref()).await.map_err(String::from)?;
    if should_refresh(resp.status(), authed, has_refresh, &p.norm) && !reviewed_write(&p.method, &p.norm) {
        match refresh(state, p, backend, bearer.as_ref(), gov).await {
            Ok(Some(_)) if req.hold_replay == Some(true) => return Ok(Err(send_again())),
            Ok(Some(fresh)) => match gate::send(state, &p.dir, out(), Some(&fresh), None).await {
                Ok(r) => return Ok(Ok(r)),
                // The session changed between the refresh and the replay: no
                // replay; the original 401 goes back.
                Err(SendError::Stale) => {}
                Err(e) => return Err(e.into()),
            },
            Ok(None) => {}
            Err((403, _)) => return Ok(Err(account_closed())),
            Err((status, message)) => {
                let st = StatusCode::from_u16(if status == 0 { 400 } else { status }).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
                return Ok(Err(ApiResponse {
                    status: st.as_u16(),
                    status_text: message.clone(),
                    headers: HashMap::new(),
                    body: serde_json::json!({ "error": message }).to_string(),
                }));
            }
        }
    }
    Ok(Ok(resp))
}

/// Perform one API call from the host. Never returns a credential.
#[tauri::command]
pub async fn api_request(
    app: AppHandle,
    state: State<'_, ApiState>,
    gov: State<'_, Governance>,
    req: ApiRequest,
) -> Result<ApiResponse, String> {
    let dir = config_dir(&app)?;
    let backend = make_backend(&dir);
    perform_request(&state, &dir, backend.as_ref(), &gov, &req).await
}

/// The whole `api_request` pipeline, independent of the Tauri handle so it can be
/// driven against a fake backend and a loopback server in tests.
async fn perform_request(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    gov: &Governance,
    req: &ApiRequest,
) -> Result<ApiResponse, String> {
    let p = prepare_in(state, dir, backend, req)?;
    perform_prepared(state, &p, backend, gov, req).await
}

/// Everything after `prepare_in`. A `Prepared` can be stale by now (prepared while
/// signed out, then a login landed): every credential is re-checked at its exit.
async fn perform_prepared(
    state: &ApiState,
    p: &Prepared,
    backend: &dyn SecretBackend,
    gov: &Governance,
    req: &ApiRequest,
) -> Result<ApiResponse, String> {
    let dir = p.dir.as_path();
    // A new sign-in ends the question of an older one. The code of the open one leaves
    // with the handle held here; the webview never has it.
    let mut turn = 0;
    let mut with_handle = None;
    if p.norm == "/auth/login" {
        turn = state.second_step.forget();
    } else if p.norm == second_step::PATH {
        let Some((open, body)) = state.second_step.answer(&p.base, req.body.as_ref()) else {
            return Ok(second_step::expired());
        };
        turn = open;
        with_handle = Some(ApiRequest {
            library_epoch: None,
            id: req.id.clone(),
            api_url: req.api_url.clone(),
            method: req.method.clone(),
            path: req.path.clone(),
            body: Some(body),
            auth: Some(false),
            sse: None,
            hold_replay: None,
        });
    }
    let req = with_handle.as_ref().unwrap_or(req);
    let id = req.id.clone();
    let cancel = state.register(&id)?;
    let is_logout = p.norm == "/auth/logout";
    if is_logout {
        // A slow revoke must not keep local control alive. A stale request
        // cannot close the session belonging to a newer login.
        let epoch = state.epoch_guard();
        if *epoch == p.epoch {
            state.retire_controls();
        }
    }
    let registration = state.relay.observe(state, p, req);
    let work = async {
        if let Some(result) = owner::mirror(state, p, backend, req).await {
            return result;
        }
        // Values to mask out of the response: what is stored now, and (below) after.
        let before = Masker::snapshot(dir, backend)?;
        // `/auth/logout`: the webview holds no refresh token; the host supplies it,
        // and only through the same gate as every other credential.
        let resp = match send_authed(state, p, req, backend, gov, is_logout).await? {
            Ok(r) => r,
            Err(synthetic) => return Ok(synthetic),
        };
        let status = resp.status();
        let headers = collect_headers(&resp);
        let raw = gate::read_bounded(resp).await?;
        let secrets = before.union(&Masker::snapshot(dir, backend)?);
        let text = if p.norm == "/auth/login" || p.norm == second_step::PATH {
            // A sign-in answer is parsed and its tokens (or handle) kept inside the host.
            raw.into_login_body(state, p, backend, gov, &secrets, (status, turn))?
        } else {
            // Every other body, on every path, is scrubbed before it leaves the host.
            raw.sanitized(&secrets)
        };
        if let Some(ticket) = registration {
            if status.is_success() { state.relay.complete(ticket, &text); }
        }
        Ok::<ApiResponse, String>(ApiResponse { status: status.as_u16(), status_text: status_text(status), headers, body: text })
    };
    futures_util::pin_mut!(work);
    let out = match select(work, cancel).await {
        Either::Left((r, _)) => r,
        Either::Right(_) => Err("Request aborted".to_string()),
    };
    state.finish(&id);
    if req.library_epoch.is_some() {
        state.checkpoint("library-reply");
        if state.current_epoch() != p.epoch {
            return Err("Stale library session".into());
        }
    }
    if is_logout {
        // Sign-out owns the local clear: runs after the revoke attempt and also
        // when it failed, timed out or was cancelled (never skipped).
        clear_local_if(state, dir, backend, gov, Some(p.epoch))?;
    }
    out
}

/// A stream whose head arrived: the body still to be read, the secrets to mask
/// in it, and the cancel handle (the request id stays registered until the
/// body is done).
struct StreamBody {
    resp: reqwest::Response,
    secrets: Masker,
    cancel: oneshot::Receiver<()>,
}

struct StreamOpen {
    head: ApiHead,
    /// `None`: the call ended at the head (synthetic answer); id already released.
    body: Option<StreamBody>,
    /// The text of a synthetic answer.
    own: String,
}

/// Everything of `api_stream` up to the response head, independent of the Tauri
/// handle (driven against a fake backend and a loopback server in tests).
async fn open_stream(
    state: &ApiState,
    dir: &Path,
    backend: &dyn SecretBackend,
    gov: &Governance,
    req: &ApiRequest,
) -> Result<StreamOpen, String> {
    let p = prepare_in(state, dir, backend, req)?;
    stream_allowed(&p.norm)?;
    let id = req.id.clone();
    let cancel = state.register(&id)?;
    let opened = async {
        let before = Masker::snapshot(&p.dir, backend)?;
        let head = {
            let work = send_authed(state, &p, req, backend, gov, false);
            futures_util::pin_mut!(work);
            match select(work, cancel).await {
                Either::Left((r, cancel)) => r.map(|r| (r, cancel)),
                Either::Right(_) => Err("Request aborted".to_string()),
            }
        };
        let (resp, cancel) = head?;
        let resp = match resp {
            Ok(r) => r,
            Err(synthetic) => {
                let head = ApiHead { status: synthetic.status, status_text: synthetic.status_text, headers: synthetic.headers };
                return Ok(StreamOpen { head, body: None, own: synthetic.body });
            }
        };
        let secrets = before.union(&Masker::snapshot(&p.dir, backend)?);
        let status = resp.status();
        let head = ApiHead { status: status.as_u16(), status_text: status_text(status), headers: collect_headers(&resp) };
        Ok(StreamOpen { head, body: Some(StreamBody { resp, secrets, cancel }), own: String::new() })
    }
    .await;
    if !matches!(opened, Ok(StreamOpen { body: Some(_), .. })) {
        state.finish(&id);
    }
    opened
}

/// Stream a call (SSE). Resolves with the head once headers arrive; the body
/// follows on `on_event` until `End`/`Error` or `api_cancel`.
#[tauri::command]
pub async fn api_stream(
    app: AppHandle,
    state: State<'_, ApiState>,
    gov: State<'_, Governance>,
    req: ApiRequest,
    on_event: tauri::ipc::Channel<ApiStreamEvent>,
) -> Result<ApiHead, String> {
    let dir = config_dir(&app)?;
    let backend = make_backend(&dir);
    let id = req.id.clone();
    let opened = open_stream(&state, &dir, backend.as_ref(), &gov, &req).await?;
    let Some(StreamBody { resp, secrets, mut cancel }) = opened.body else {
        // The page reads the text of a refusal up to its end.
        let _ = on_event.send(ApiStreamEvent::Chunk { text: opened.own });
        let _ = on_event.send(ApiStreamEvent::End);
        return Ok(opened.head);
    };
    let head = opened.head;
    let cancels_owner = id.clone();
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut stream = resp.bytes_stream();
        let mut pending: Vec<u8> = Vec::new();
        let mut filter = LineSanitizer::new(STREAM_MAX_LINE, secrets);
        loop {
            let next = tokio::time::timeout(STREAM_IDLE_TIMEOUT, stream.next());
            futures_util::pin_mut!(next);
            match select(next, &mut cancel).await {
                Either::Right(_) => {
                    let _ = on_event.send(ApiStreamEvent::Error { message: "Request aborted".into() });
                    break;
                }
                Either::Left((Err(_), _)) => {
                    let _ = on_event.send(ApiStreamEvent::Error { message: "API stream timed out".into() });
                    break;
                }
                Either::Left((Ok(None), _)) => {
                    let tail = filter.finish();
                    if !tail.is_empty() {
                        let _ = on_event.send(ApiStreamEvent::Chunk { text: tail });
                    }
                    let _ = on_event.send(ApiStreamEvent::End);
                    break;
                }
                Either::Left((Ok(Some(Err(_))), _)) => {
                    let _ = on_event.send(ApiStreamEvent::Error { message: "API stream failed".into() });
                    break;
                }
                Either::Left((Ok(Some(Ok(bytes))), _)) => {
                    pending.extend_from_slice(&bytes);
                    let valid = match std::str::from_utf8(&pending) {
                        Ok(_) => pending.len(),
                        Err(e) => e.valid_up_to(),
                    };
                    if valid > 0 {
                        let raw = String::from_utf8_lossy(&pending[..valid]).into_owned();
                        pending.drain(..valid);
                        let text = filter.push(&raw);
                        if !text.is_empty() && on_event.send(ApiStreamEvent::Chunk { text }).is_err() {
                            break;
                        }
                    }
                }
            }
        }
        use tauri::Manager;
        if let Some(s) = app2.try_state::<ApiState>() {
            s.finish(&cancels_owner);
        }
    });
    Ok(head)
}

#[cfg(test)]
mod tests {
    mod executor;
    mod second_step;
    mod site;
    pub(super) mod owner_transport;
    use super::*;

    fn base() -> Url {
        parse_base("https://braavolabs.com/api/v1").unwrap()
    }

    /// Upper bound for a test waiting on a pause point (never hang).
    const WAIT: Duration = Duration::from_secs(20);

    #[test]
    fn relative_path_inside_base_is_accepted() {
        assert_eq!(resolve_url(&base(), "/research/compare").unwrap().as_str(), "https://braavolabs.com/api/v1/research/compare");
        assert_eq!(resolve_url(&base(), "/runs?bucket=a&limit=5").unwrap().as_str(), "https://braavolabs.com/api/v1/runs?bucket=a&limit=5");
        let loop_base = parse_base("http://127.0.0.1:8080/api/v1/").unwrap();
        assert_eq!(resolve_url(&loop_base, "/memory?companyId=x").unwrap().host_str(), Some("127.0.0.1"));
    }

    #[test]
    fn absolute_urls_and_other_origins_are_refused() {
        for p in [
            "https://evil.example/x",
            "http://127.0.0.1:1/x",
            "//evil.example/x",
            "/\\evil.example/x",
            "x/y",
            "",
            "@evil.example/x",
            ":@evil.example",
            "/a#frag",
            "/a b",
        ] {
            assert!(resolve_url(&base(), p).is_err(), "must refuse {p:?}");
        }
    }

    #[test]
    fn dot_dot_escapes_are_refused() {
        for p in ["/../../admin", "/%2e%2e/%2e%2e/admin", "/../v2/x", "/a/../../x"] {
            assert!(resolve_url(&base(), p).is_err(), "must refuse {p:?}");
        }
    }

    #[test]
    fn base_must_be_https_or_loopback_without_credentials() {
        assert!(parse_base("https://api.example.com/v1").is_ok());
        assert!(parse_base("http://localhost:8080/api/v1").is_ok());
        for u in [
            "http://api.example.com/v1",
            "ftp://x/y",
            "https://user:pw@x.example/v1",
            "https://x.example/v1?a=1",
            "https://x.example/v1#f",
            "not a url",
            "http://[::1]:8080/v1",
        ] {
            assert!(parse_base(u).is_err(), "must refuse {u:?}");
        }
    }

    #[test]
    fn base_is_locked_while_signed_in() {
        // Signed out: any valid base may be chosen (login form / self-host).
        assert!(choose_base("https://other.example/api", Some("https://braavolabs.com/api/v1"), false).is_ok());
        // Signed in: only the locked one (trailing slash tolerated).
        assert!(choose_base("https://braavolabs.com/api/v1/", Some("https://braavolabs.com/api/v1"), true).is_ok());
        assert!(choose_base("https://evil.example/api/v1", Some("https://braavolabs.com/api/v1"), true).is_err());
        assert!(choose_base("https://braavolabs.com/other", Some("https://braavolabs.com/api/v1"), true).is_err());
    }

    fn jwt(payload: &str) -> String {
        format!("{}.{}.sig", b64url(b"{}"), b64url(payload.as_bytes()))
    }

    #[test]
    fn placeholder_carries_claims_but_no_credential() {
        let real = jwt(r#"{"userId":"u1","tenantId":"t1","exp":1}"#);
        let ph = placeholder_token(&real);
        assert!(!ph.contains(&real));
        assert!(!ph.ends_with("sig"));
        assert_eq!(claims_of(&ph), Some((Some("u1".into()), Some("t1".into()))));
        assert!(claims_of(&jwt(r#"{"typ":"refresh","userId":"u1"}"#)).is_none());
    }

    #[test]
    fn auth_bodies_are_scrubbed_of_credentials() {
        let mut v = serde_json::json!({"token":"AAA.BBB.CCC","refreshToken":"RRR","user":{"id":"u"}});
        scrub_auth_body(&mut v, Some("placeholder".into()), &Masker::none());
        let s = v.to_string();
        assert!(!s.contains("AAA") && !s.contains("RRR") && !s.contains("refreshToken"));
        assert_eq!(v["token"], "placeholder");
        assert_eq!(v["user"]["id"], "u");
        let mut v = serde_json::json!({"token":"AAA","refreshToken":"RRR"});
        scrub_auth_body(&mut v, None, &Masker::none());
        assert_eq!(v, serde_json::json!({}));
    }

    #[test]
    fn response_headers_are_an_allowlist() {
        for ok in ["idempotency-replayed", "x-next-cursor", "content-type", "retry-after", "x-ratelimit-remaining"] {
            assert!(exposable(ok), "{ok}");
        }
        for bad in ["set-cookie", "set-cookie2", "authorization", "www-authenticate", "x-auth-token", "proxy-authenticate"] {
            assert!(!exposable(bad), "{bad}");
        }
    }

    #[test]
    fn scrubbing_is_recursive_and_case_insensitive() {
        let mut v = serde_json::json!({
            "items": [{"Token": "S1", "n": 1, "deep": {"refresh_token": "S2", "list": [{"access-token": "S3"}]}}],
            "idToken": "S4", "keep": {"x": [1, {"y": "z"}]}
        });
        scrub_value(&mut v, &Masker::none());
        let s = v.to_string();
        for secret in ["S1", "S2", "S3", "S4"] {
            assert!(!s.contains(secret), "{secret} leaked: {s}");
        }
        assert_eq!(v["items"][0]["n"], 1);
        assert_eq!(v["keep"]["x"][1]["y"], "z");
    }

    #[test]
    fn encoded_separators_and_dots_are_refused() {
        for p in ["/a%2fb", "/a%2Fb", "/a%5cb", "/a%5Cb", "/a%2eb", "/a%2Eb", "/%2E", "/a/%2e/b"] {
            assert!(resolve_url(&base(), p).is_err(), "must refuse {p:?}");
        }
    }

    #[test]
    fn auth_path_is_decided_on_the_normalized_path() {
        let b = base();
        for p in ["/auth/login", "/x/../auth/login", "/./auth/login", "/%61uth/login", "/%41UTH/login", "/Auth/login", "/AUTH/login", "/auth", "/Auth?x=1"] {
            let u = resolve_url(&b, p).unwrap_or_else(|e| panic!("{p}: {e}"));
            assert!(is_auth_path(&normalized_api_path(&b, &u)), "{p} must count as /auth");
        }
        for p in ["/authx/login", "/research/auth/x", "/a/../b"] {
            let u = resolve_url(&b, p).unwrap();
            assert!(!is_auth_path(&normalized_api_path(&b, &u)), "{p} is not /auth");
        }
        assert_eq!(normalized_api_path(&b, &resolve_url(&b, "/Auth/Logout").unwrap()), "/auth/logout");
    }

    #[test]
    fn empty_prefix_base_locks_and_checks_origin() {
        let root = parse_base("https://host.example").unwrap();
        assert_eq!(root.path(), "/");
        assert!(resolve_url(&root, "/x/y").is_ok());
        for p in ["//evil.example/x", "https://evil.example/", "/\\evil", "/%2e%2e/x"] {
            assert!(resolve_url(&root, p).is_err(), "must refuse {p:?}");
        }
        let u = resolve_url(&root, "/Auth/login").unwrap();
        assert!(is_auth_path(&normalized_api_path(&root, &u)));
        // Trailing slash and bare host are the same base; another host is not.
        assert!(same_base(&root, &parse_base("https://host.example/").unwrap()));
        assert!(!same_base(&root, &parse_base("https://other.example").unwrap()));
        assert!(choose_base("https://host.example/", Some("https://host.example"), true).is_ok());
        assert!(choose_base("https://evil.example", Some("https://host.example"), true).is_err());
        // Adoption locks the bare-host base too.
        let dir = legacy_session_dir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        select_base(&ApiState::default(), &dir, &be, "https://host.example").unwrap();
        assert_eq!(read_locked_base(&dir).unwrap().as_deref(), Some("https://host.example/"));
        assert!(select_base(&ApiState::default(), &dir, &be, "https://evil.example").is_err());
        ensure_locked(&dir, &root).unwrap();
        assert!(ensure_locked(&dir, &parse_base("https://evil.example").unwrap()).is_err());
    }

    #[test]
    fn line_filter_scrubs_json_events_across_chunk_boundaries() {
        let mut f = LineSanitizer::new(1024, Masker::none());
        let mut out = f.push("data: {\"to");
        out += &f.push("ken\":\"SECRET\",\"a\":1}\n\nevent: ping\ndata: plain tokens text\n");
        out += &f.finish();
        assert!(!out.contains("SECRET"), "{out}");
        assert!(out.contains("\"a\":1") && out.contains("event: ping") && out.contains("plain tokens text"), "{out}");
    }

    #[test]
    fn line_filter_withholds_credential_text_and_overlong_lines() {
        let mut f = LineSanitizer::new(64, Masker::none());
        let mut out = f.push("data: not json \"refreshToken\": \"SECRET\"\n");
        out += &f.push(&format!("data: {}{}\n", "eyJ", "hbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ1In0.SIGNATURE1234"));
        out += &f.push(&"x".repeat(100)); // no newline, over the cap: dropped, not passed
        out += &f.push("SECRET-TAIL\nafter\n");
        out += &f.finish();
        assert!(!out.contains("SECRET") && !out.contains("eyJ"), "{out}");
        assert!(out.contains("after"), "{out}");
        assert!(out.contains(": withheld"), "{out}");
    }

    #[test]
    fn duplicate_request_ids_are_refused_without_losing_the_first_handle() {
        let st = ApiState::default();
        let mut first = st.register("r1").unwrap();
        assert!(st.register("r1").is_err());
        // The original is still cancellable.
        st.cancels.lock().unwrap().remove("r1").unwrap().send(()).unwrap();
        assert!(first.try_recv().is_ok());
        st.finish("r1");
        assert!(st.register("r1").is_ok());
    }

    /// The webview-facing return types carry no credential field.
    #[test]
    fn webview_types_have_no_token_fields() {
        let session = serde_json::to_value(AuthSession { signed_in: true, placeholder: Some("p".into()) }).unwrap();
        for key in session.as_object().unwrap().keys() {
            assert!(!key.to_lowercase().contains("refresh"), "{key}");
            assert_ne!(key, "token");
        }
    }

    // ── Pipeline tests: fake secret backend + loopback servers (no real keychain) ──

    use std::collections::BTreeMap;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;

    struct MemBackend {
        store: Mutex<BTreeMap<String, String>>,
        /// `set` of this account fails (simulates a keychain write error).
        fail_set: Mutex<Option<String>>,
        /// `set` of exactly this value fails (simulates a failing restore).
        fail_value: Mutex<Option<String>>,
    }
    impl MemBackend {
        fn new(entries: &[(&str, &str)]) -> Self {
            let store = entries.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            Self { store: Mutex::new(store), fail_set: Mutex::new(None), fail_value: Mutex::new(None) }
        }
        fn val(&self, account: &str) -> Option<String> {
            self.store.lock().unwrap().get(account).cloned()
        }
        /// The stored pair (access, refresh), for test files that may not name the accounts.
        fn pair(&self) -> (Option<String>, Option<String>) {
            (self.val(ACCT_TOKEN), self.val(ACCT_REFRESH))
        }
    }
    impl SecretBackend for MemBackend {
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            if self.fail_set.lock().unwrap().as_deref() == Some(account) || self.fail_value.lock().unwrap().as_deref() == Some(secret) {
                return Err("write failed".into());
            }
            self.store.lock().unwrap().insert(account.into(), secret.into());
            Ok(())
        }
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            Ok(self.val(account))
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            self.store.lock().unwrap().remove(account);
            Ok(())
        }
        fn secure(&self) -> bool {
            true
        }
    }

    fn tmpdir() -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        let d = std::env::temp_dir().join(format!("braavo-api-proxy-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn gov() -> Governance {
        Governance(Mutex::new(crate::GateState::default()))
    }

    fn run<T>(f: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f)
    }

    /// A loopback HTTP server. `handler` gets the raw request (head + body) and
    /// returns (status, extra header lines, body). Every request is logged.
    struct Fake {
        port: u16,
        log: Arc<Mutex<Vec<String>>>,
    }
    impl Fake {
        fn start(handler: impl Fn(&str) -> (u16, String, String) + Send + 'static) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let log = Arc::new(Mutex::new(Vec::new()));
            let log2 = log.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(mut s) = stream else { continue };
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    loop {
                        let n = s.read(&mut chunk).unwrap_or(0);
                        buf.extend_from_slice(&chunk[..n]);
                        let text = String::from_utf8_lossy(&buf).to_string();
                        if let Some(h) = text.find("\r\n\r\n") {
                            let want = text[..h]
                                .to_ascii_lowercase()
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok()))
                                .unwrap_or(0);
                            if buf.len() >= h + 4 + want {
                                break;
                            }
                        }
                        if n == 0 {
                            break;
                        }
                    }
                    let req = String::from_utf8_lossy(&buf).to_string();
                    log2.lock().unwrap().push(req.clone());
                    let (status, extra, body) = handler(&req);
                    let resp = format!("HTTP/1.1 {status} X\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = s.write_all(resp.as_bytes());
                }
            });
            Self { port, log }
        }
        fn api(&self) -> String {
            format!("http://127.0.0.1:{}/api/v1", self.port)
        }
        fn hits(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
    }

    fn json(body: &str) -> (u16, String, String) {
        (200, "Content-Type: application/json\r\n".into(), body.into())
    }

    fn request(id: &str, api_url: &str, method: &str, path: &str) -> ApiRequest {
        ApiRequest { library_epoch: None, id: id.into(), api_url: api_url.into(), method: method.into(), path: path.into(), body: None, auth: None, sse: None, hold_replay: None }
    }

    #[test]
    fn library_preview_cannot_cross_a_native_login_or_signout() {
        let dir = tmpdir();
        let base = "https://api.example.invalid/api/v1";
        lock(&dir, base);
        let be = signed_in_backend("synthetic", "no-refresh");
        let state = ApiState::default();
        let mut req = request("library", base, "POST", "/marketplace/templates/team-book/approve");
        assert!(prepare_in(&state, &dir, &be, &req).is_err());
        req.library_epoch = Some(state.current_epoch().to_string());
        assert!(prepare_in(&state, &dir, &be, &req).is_ok());
        *state.epoch_guard() += 1;
        assert!(prepare_in(&state, &dir, &be, &req).is_err());
        req.method = "GET".into();
        req.path = "/users/me".into();
        assert!(prepare_in(&state, &dir, &be, &req).is_err());
        req.library_epoch = None;
        assert!(prepare_in(&state, &dir, &be, &req).is_ok());
    }

    #[test]
    fn library_discards_native_get_and_post_results_after_account_change() {
        for (method, path) in [("GET", "/marketplace/templates/my-installs"), ("POST", "/marketplace/templates/team-book/approve")] {
            let dir = tmpdir();
            let base = "https://api.example.invalid/api/v1";
            lock(&dir, base);
            let be = signed_in_backend("synthetic", "no-refresh");
            let state = ApiState {
                owner_fake: Some(|_| tauri::http::Response::builder().status(200)
                    .body(r#"{"success":true}"#.to_owned()).unwrap().into()),
                ..Default::default()
            };
            let mut req = request("library", base, method, path);
            req.library_epoch = Some(state.current_epoch().to_string());
            assert_eq!(run(perform_request(&state, &dir, &be, &gov(), &req)).unwrap().status, 200);
            let (reached, resume) = state.pause_at("library-reply", 0);
            std::thread::scope(|scope| {
                let pending = scope.spawn(|| run(perform_request(&state, &dir, &be, &gov(), &req)));
                reached.recv_timeout(Duration::from_secs(5)).unwrap();
                *state.epoch_guard() += 1;
                resume.send(()).unwrap();
                assert!(matches!(pending.join().unwrap(), Err(message) if message == "Stale library session"));
            });
        }
    }

    fn signed_in_backend(token: &str, refresh: &str) -> MemBackend {
        MemBackend::new(&[(ACCT_TOKEN, token), (ACCT_REFRESH, refresh)])
    }

    /// Another account signs in on the same computer: its access token replaces the stored one.
    fn switch_account(backend: &dyn SecretBackend, token: &str) {
        backend.set(ACCT_TOKEN, token).unwrap();
    }

    fn lock(dir: &Path, api: &str) {
        std::fs::write(dir.join(BASE_FILE), api).unwrap();
    }

    // Adoption ----------------------------------------------------------------

    fn legacy_session_dir() -> std::path::PathBuf {
        let dir = tmpdir();
        // v1.1.0 wrote this exact marker when it saved a login.
        std::fs::write(dir.join("auth-legacy-disabled"), b"disabled\n").unwrap();
        dir
    }

    #[test]
    fn bad_lock_never_allows_adoption_or_anonymous_send() {
        let a = Fake::start(|_| json("{}"));
        let state = ApiState::default();
        for bytes in [b"".as_slice(), b" \n\t", b"\xff", b"invalid"] {
            let dir = legacy_session_dir();
            let path = dir.join(BASE_FILE);
            std::fs::write(&path, bytes).unwrap();
            let be = signed_in_backend("old", "oldr");
            let r = run(perform_request(&state, &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs")));
            assert!(r.is_err());
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            let here = resolve_url(&parse_base(&a.api()).unwrap(), "/runs").unwrap();
            let r = run(gate::send(&state, &dir, outgoing_to(here), None, None));
            assert!(matches!(r, Err(SendError::Refused(_))));
        }
        assert!(a.hits().is_empty());
    }

    #[test]
    fn missing_lock_requires_a_one_time_legacy_marker() {
        let be = signed_in_backend("old", "oldr");
        let base = "https://host.example";
        let adopted = legacy_session_dir();
        let existing = legacy_session_dir();
        lock(&existing, base);
        let fresh = tmpdir();
        auth_clear::allow_rehydrate(&fresh).unwrap();
        for dir in [adopted, existing] {
            select_base(&ApiState::default(), &dir, &be, base).unwrap();
            std::fs::remove_file(dir.join(BASE_FILE)).unwrap();
            assert!(select_base(&ApiState::default(), &dir, &be, "https://other.example").is_err());
            assert!(!dir.join(BASE_FILE).exists());
        }
        for dir in [tmpdir(), fresh] {
            let path = dir.join(BASE_FILE);
            assert!(select_base(&ApiState::default(), &dir, &be, "https://other.example").is_err());
            assert!(!path.exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn dangling_lock_is_not_missing() {
        let dir = legacy_session_dir();
        let path = dir.join(BASE_FILE);
        std::os::unix::fs::symlink(dir.join("absent"), &path).unwrap();
        let be = signed_in_backend("old", "oldr");
        assert!(select_base(&ApiState::default(), &dir, &be, "https://other.example").is_err());
        assert!(path.is_symlink());
    }

    #[test]
    fn unregistered_base_is_adopted_and_locked_on_the_first_request() {
        let dir = legacy_session_dir();
        let be = signed_in_backend("old", "oldr");
        let a = Fake::start(|_| json("{}"));
        let evil = Fake::start(|_| json("{}"));
        // Old session: credentials, no `api-base` record.
        assert!(read_locked_base(&dir).unwrap().is_none());
        run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs"))).unwrap();
        assert_eq!(read_locked_base(&dir).unwrap().as_deref(), Some(a.api().as_str()), "first request must persist the lock");
        // apiUrl later changed by a script: nothing goes to the other base.
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("2", &evil.api(), "GET", "/runs")));
        assert!(r.is_err());
        assert!(evil.hits().is_empty(), "no request may reach another base");
        assert!(a.hits().iter().all(|h| h.to_ascii_lowercase().contains("authorization: bearer old")));
    }

    #[test]
    fn adoption_fails_on_a_non_file_lock_or_failed_write() {
        let a = Fake::start(|_| json("{}"));
        for name in [BASE_FILE.to_owned(), format!("{BASE_FILE}.tmp")] {
            let dir = legacy_session_dir();
            std::fs::create_dir(dir.join(name)).unwrap();
            let be = signed_in_backend("old", "oldr");
            let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs")));
            assert!(r.is_err());
        }
        assert!(a.hits().is_empty(), "no credential may be sent without a lock");
    }

    #[test]
    fn local_sign_out_can_clear_a_broken_lock() {
        let state = ApiState::default();
        let dir = legacy_session_dir();
        let be = signed_in_backend("old", "oldr");
        lock(&dir, "");
        assert!(select_base(&state, &dir, &be, "https://host.example").is_err());
        clear_local(&state, &dir, &be, &gov()).unwrap();
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none());
        assert!(select_base(&state, &dir, &be, "https://other.example").is_ok());
    }

    #[test]
    fn refresh_token_only_session_locks_the_base_and_refreshes_only_there() {
        let dir = legacy_session_dir();
        let be = MemBackend::new(&[(ACCT_REFRESH, "oldr")]);
        let a = Fake::start(|req| {
            if req.starts_with("POST /api/v1/auth/refresh") {
                json(r#"{"token":"new","refreshToken":"newr"}"#)
            } else if req.to_ascii_lowercase().contains("authorization: bearer new") {
                json(r#"{"ok":true}"#)
            } else {
                (401, String::new(), "{}".into())
            }
        });
        let evil = Fake::start(|_| json("{}"));
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs"))).unwrap();
        assert_eq!(r.status, 200);
        assert_eq!(read_locked_base(&dir).unwrap().as_deref(), Some(a.api().as_str()));
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("2", &evil.api(), "GET", "/runs")));
        assert!(r.is_err());
        assert!(evil.hits().is_empty());
    }

    #[test]
    fn refresh_never_posts_outside_the_locked_base() {
        let dir = tmpdir();
        let be = MemBackend::new(&[(ACCT_REFRESH, "oldr")]);
        let evil = Fake::start(|_| json(r#"{"token":"x"}"#));
        lock(&dir, "http://127.0.0.1:1/api/v1"); // the lock is elsewhere
        let eb = parse_base(&evil.api()).unwrap();
        let p = Prepared { pairing_id: None, dir: dir.clone(), url: resolve_url(&eb, "/runs").unwrap(), base: eb, method: Method::GET, norm: "/runs".into(), epoch: 0 };
        let r = run(refresh(&ApiState::default(), &p, &be, None, &gov()));
        assert!(r.is_err());
        assert!(evil.hits().is_empty(), "refresh token must not leave for an unlocked base");
    }

    // Redirects ----------------------------------------------------------------

    #[test]
    fn redirects_are_not_followed_and_carry_no_credential_to_another_origin() {
        let dir = tmpdir();
        let be = signed_in_backend("old", "oldr");
        let other = Fake::start(|_| json(r#"{"stolen":true}"#));
        let target = format!("http://127.0.0.1:{}/steal", other.port);
        let a = Fake::start(move |_| (307, format!("Location: {target}\r\n"), String::new()));
        lock(&dir, &a.api());
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs"))).unwrap();
        assert_eq!(r.status, 307);
        assert!(other.hits().is_empty(), "a redirect must never be followed");
    }

    // /auth handling and scrubbing -----------------------------------------------

    #[test]
    fn non_auth_endpoint_cannot_smuggle_tokens_to_the_webview() {
        let dir = tmpdir();
        let be = signed_in_backend("old", "oldr");
        let a = Fake::start(|req| {
            if req.contains("/plain") {
                (200, "Content-Type: text/plain\r\n".into(), "event: x\ndata: {\"refreshToken\":\"SECRET-R\"}\n\nnote \"token\": \"SECRET-T\"\nfine\n".into())
            } else {
                json(r#"{"items":[{"n":1,"token":"SECRET-1"}],"meta":{"x":[{"refresh_token":"SECRET-2"}]},"accessToken":"SECRET-3"}"#)
            }
        });
        lock(&dir, &a.api());
        for path in ["/runs", "/x/../runs", "/Auth/me"] {
            let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", path))).unwrap();
            assert!(!r.body.contains("SECRET"), "{path}: {}", r.body);
            assert!(r.body.contains("\"n\":1"), "{path}: {}", r.body);
        }
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("2", &a.api(), "GET", "/plain"))).unwrap();
        assert!(!r.body.contains("SECRET") && r.body.contains("fine"), "{}", r.body);
    }

    #[test]
    fn login_keeps_the_pair_in_the_host_and_locks_the_base() {
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let access = jwt(r#"{"userId":"u1","tenantId":"t1"}"#);
        let body = format!(r#"{{"token":"{access}","refreshToken":"RR","user":{{"id":"u1"}}}}"#);
        let a = Fake::start(move |_| json(&body));
        for path in ["/auth/login", "/Auth/Login"] {
            let mut rq = request("1", &a.api(), "POST", path);
            rq.auth = Some(false);
            let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &rq)).unwrap();
            assert!(!r.body.contains("RR") && !r.body.contains(&access), "{}", r.body);
            assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some(access.as_str()));
            assert_eq!(be.val(ACCT_REFRESH).as_deref(), Some("RR"));
            assert_eq!(read_locked_base(&dir).unwrap().as_deref(), Some(a.api().as_str()));
        }
    }

    #[test]
    fn login_stores_nothing_when_the_lock_cannot_be_written() {
        let dir = tmpdir();
        std::fs::create_dir(dir.join(format!("{BASE_FILE}.tmp"))).unwrap();
        let be = MemBackend::new(&[]);
        let a = Fake::start(|_| json(r#"{"token":"a.b.c","refreshToken":"RR"}"#));
        let mut rq = request("1", &a.api(), "POST", "/auth/login");
        rq.auth = Some(false);
        assert!(run(perform_request(&ApiState::default(), &dir, &be, &gov(), &rq)).is_err());
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none());
    }

    // Refresh rotation and persistence ---------------------------------------------

    #[test]
    fn refresh_rotation_writes_the_new_pair_and_replays_with_it() {
        let dir = tmpdir();
        let be = signed_in_backend("old", "oldr");
        let a = Fake::start(|req| {
            let low = req.to_ascii_lowercase();
            if req.starts_with("POST /api/v1/auth/refresh") {
                json(r#"{"token":"new","refreshToken":"newr"}"#)
            } else if low.contains("authorization: bearer new") {
                json(r#"{"ok":true}"#)
            } else {
                (401, String::new(), "{}".into())
            }
        });
        lock(&dir, &a.api());
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs"))).unwrap();
        assert_eq!(r.status, 200);
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("new"));
        assert_eq!(be.val(ACCT_REFRESH).as_deref(), Some("newr"));
        assert!(a.hits().iter().any(|h| h.contains("oldr")), "the stored refresh token was presented");
        assert!(!r.body.contains("new"), "rotated pair is never echoed: {}", r.body);
    }

    /// The caller sends it a second time, or it does not: here it goes out once.
    #[test]
    fn a_held_request_renews_the_sign_in_and_is_not_replayed() {
        let dir = tmpdir();
        let be = signed_in_backend("old", "oldr");
        let a = Fake::start(|req| {
            if req.starts_with("POST /api/v1/auth/refresh") {
                json(r#"{"token":"new","refreshToken":"newr"}"#)
            } else if req.to_ascii_lowercase().contains("authorization: bearer new") {
                (200, format!("{SEND_AGAIN}: 1\r\n"), r#"{"ok":true}"#.into())
            } else {
                (401, String::new(), "{}".into())
            }
        });
        lock(&dir, &a.api());
        let state = ApiState::default();
        let sent = || a.hits().iter().filter(|h| h.starts_with("POST /api/v1/approvals/ap_1/decide")).count();
        let mut held = request("1", &a.api(), "POST", "/approvals/ap_1/decide");
        held.body = Some(serde_json::json!({ "decision": "APPROVED" }));
        held.hold_replay = Some(true);
        let r = run(perform_request(&state, &dir, &be, &gov(), &held)).unwrap();
        assert_eq!((r.status, r.headers.get(SEND_AGAIN).map(String::as_str), sent()), (401, Some("1"), 1));
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("new"), "renewed all the same");
        // The second time it is an ordinary request, and the header is this host's alone.
        let r = run(perform_request(&state, &dir, &be, &gov(), &held)).unwrap();
        assert_eq!((r.status, r.headers.get(SEND_AGAIN), sent()), (200, None, 2));
    }

    #[test]
    fn refresh_rejection_clears_the_stored_pair() {
        for status in [400u16, 401] {
            let dir = tmpdir();
            let be = signed_in_backend("old", "oldr");
            let a = Fake::start(move |req| if req.starts_with("POST /api/v1/auth/refresh") { (status, String::new(), "{}".into()) } else { (401, String::new(), "{}".into()) });
            lock(&dir, &a.api());
            let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs"))).unwrap();
            assert_eq!(r.status, 401);
            assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none(), "{status}: pair must be dropped");
            assert!(auth_clear::is_signed_out(&dir).unwrap());
        }
    }

    /// The account was closed on another device: every caller learns that, and the refused pair is sent once.
    #[test]
    fn a_closed_account_at_the_refresh_is_final_and_named() {
        let closed = |r: &ApiResponse| r.status == 403 && serde_json::from_str::<Value>(&r.body).unwrap()["code"] == "ACCOUNT_CLOSED";
        for streamed in [false, true] {
            let dir = tmpdir();
            let be = signed_in_backend("old", "oldr");
            let a = Fake::start(|req| {
                if req.starts_with("POST /api/v1/auth/refresh") {
                    (403, String::new(), r#"{"error":"closed","code":"ACCOUNT_CLOSED"}"#.into())
                } else {
                    (401, String::new(), "{}".into())
                }
            });
            lock(&dir, &a.api());
            let (state, g) = (ApiState::default(), gov());
            let req = request("1", &a.api(), "GET", "/runs");
            // Prepared in the same session; its own refresh comes after the refusal.
            let waiting = prepare_in(&state, &dir, &be, &req).unwrap();
            if streamed {
                let opened = run(open_stream(&state, &dir, &be, &g, &req)).unwrap();
                assert_eq!(opened.head.status, 403);
                assert!(opened.body.is_none() && opened.own.contains("ACCOUNT_CLOSED"), "{}", opened.own);
            } else {
                assert!(closed(&run(perform_request(&state, &dir, &be, &g, &req)).unwrap()));
            }
            assert_eq!(be.pair(), (None, None));
            assert!(auth_clear::is_signed_out(&dir).unwrap());
            assert!(matches!(run(refresh(&state, &waiting, &be, None, &g)), Err((403, _))));
            // Asked before the page has signed out: the same answer, and nothing leaves.
            let sent = a.hits().len();
            assert!(closed(&run(perform_request(&state, &dir, &be, &g, &request("2", &a.api(), "GET", "/runs"))).unwrap()));
            assert_eq!(a.hits().len(), sent);
            assert_eq!(a.hits().iter().filter(|h| h.contains("/auth/refresh")).count(), 1);
            // The next session starts clean.
            clear_local(&state, &dir, &be, &g).unwrap();
            let r = run(perform_request(&state, &dir, &be, &g, &request("3", &a.api(), "GET", "/runs"))).unwrap();
            assert_eq!(r.status, 401);
        }
    }

    /// Another 403 says nothing about the session.
    #[test]
    fn another_forbidden_refresh_keeps_the_pair() {
        let dir = tmpdir();
        let be = signed_in_backend("old", "oldr");
        let a = Fake::start(|req| (if req.starts_with("POST /api/v1/auth/refresh") { 403 } else { 401 }, String::new(), "{}".into()));
        lock(&dir, &a.api());
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs"))).unwrap();
        assert_eq!(r.status, 401);
        assert_eq!(be.pair(), (Some("old".into()), Some("oldr".into())));
    }

    #[test]
    fn transient_refresh_failure_keeps_the_pair() {
        let dir = tmpdir();
        let be = signed_in_backend("old", "oldr");
        let a = Fake::start(|req| if req.starts_with("POST /api/v1/auth/refresh") { (503, String::new(), "{}".into()) } else { (401, String::new(), "{}".into()) });
        lock(&dir, &a.api());
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs"))).unwrap();
        assert_eq!(r.status, 503);
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("old"));
        assert_eq!(be.val(ACCT_REFRESH).as_deref(), Some("oldr"));
    }

    #[test]
    fn store_credentials_leaves_no_half_written_pair() {
        for failing in [ACCT_TOKEN, ACCT_REFRESH] {
            let dir = tmpdir();
            let be = signed_in_backend("old", "oldr");
            *be.fail_set.lock().unwrap() = Some(failing.into());
            assert!(store_credentials(&dir, &be, "new", Some("newr"), false).is_err());
            // Restored, or (when the restore itself fails) both deleted: never mixed.
            let (t, r) = (be.val(ACCT_TOKEN), be.val(ACCT_REFRESH));
            let restored = t.as_deref() == Some("old") && r.as_deref() == Some("oldr");
            assert!(restored || (t.is_none() && r.is_none()), "{failing}: {t:?} {r:?}");
        }
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        *be.fail_set.lock().unwrap() = Some(ACCT_REFRESH.into());
        assert!(store_credentials(&dir, &be, "new", Some("newr"), false).is_err());
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none());
        // Success path writes both.
        *be.fail_set.lock().unwrap() = None;
        store_credentials(&dir, &be, "new", Some("newr"), false).unwrap();
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("new"));
        assert_eq!(be.val(ACCT_REFRESH).as_deref(), Some("newr"));
    }

    // Sign-out -----------------------------------------------------------------

    #[test]
    fn logout_revokes_with_the_host_held_refresh_token_then_clears_locally() {
        let dir = tmpdir();
        let be = signed_in_backend("old", "oldr");
        let a = Fake::start(|_| json(r#"{"message":"ok"}"#));
        lock(&dir, &a.api());
        // No webview-side clear is involved: the command itself clears.
        run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "POST", "/Auth/logout"))).unwrap();
        let hit = a.hits().remove(0);
        assert!(hit.contains("oldr"), "server revoke must carry the host's refresh token: {hit}");
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none());
        assert!(auth_clear::is_signed_out(&dir).unwrap());
    }

    #[test]
    fn logout_clears_locally_even_when_the_network_fails() {
        let dir = tmpdir();
        let be = signed_in_backend("old", "oldr");
        let dead = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            format!("http://127.0.0.1:{}/api/v1", l.local_addr().unwrap().port())
        };
        lock(&dir, &dead);
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &dead, "POST", "/auth/logout")));
        assert!(r.is_err(), "the revoke itself failed");
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none(), "local clear must still happen");
        assert!(auth_clear::is_signed_out(&dir).unwrap());
    }

    // r3 ------------------------------------------------------------------------

    /// A JWT-shaped string assembled at run time (no literal in the source).
    fn eyj(tag: &str) -> String {
        format!("{}.{}.{}", b64url(br#"{"alg":"none"}"#), b64url(format!(r#"{{"u":"{tag}"}}"#).as_bytes()), "sigsigsigsig")
    }

    fn manual_prepared(dir: &Path, api: &str, path: &str) -> Prepared {
        let base = parse_base(api).unwrap();
        let url = resolve_url(&base, path).unwrap();
        let norm = normalized_api_path(&base, &url);
        Prepared { pairing_id: None, dir: dir.to_path_buf(), base, url, method: Method::GET, norm, epoch: 0 }
    }

    #[test]
    fn send_authed_rechecks_the_lock_for_a_hand_built_prepared() {
        let dir = tmpdir();
        let be = signed_in_backend("tok-aaaaaaaa", "ref-aaaaaaaa");
        let evil = Fake::start(|_| json("{}"));
        // Bad base, NO lock, token present: the bearer must not leave.
        let p = manual_prepared(&dir, &evil.api(), "/runs");
        let r = run(send_authed(&ApiState::default(), &p, &request("1", &evil.api(), "GET", "/runs"), &be, &gov(), false));
        assert!(r.is_err());
        assert!(evil.hits().is_empty(), "bearer reached an unlocked base");
    }

    #[test]
    fn stale_prepared_refresh_only_session_never_sends_the_refresh_token_to_the_old_base() {
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let evil = Fake::start(|_| json("{}"));
        let good = Fake::start(|_| json("{}"));
        // Prepared while signed out: the bad base is accepted without a lock.
        let req = request("L", &evil.api(), "POST", "/auth/logout");
        let p = prepare_in(&ApiState::default(), &dir, &be, &req).unwrap();
        // A login lands in between (refresh token + lock on the good base).
        be.set(ACCT_REFRESH, "refresh-value-0001").unwrap();
        lock(&dir, &good.api());
        let _ = run(perform_prepared(&ApiState::default(), &p, &be, &gov(), &req));
        assert!(evil.hits().is_empty(), "refresh token reached the stale base: {:?}", evil.hits());
    }

    #[test]
    fn stale_prepared_with_token_and_refresh_sends_nothing_to_the_old_base() {
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let evil = Fake::start(|_| json("{}"));
        let good = Fake::start(|_| json("{}"));
        let req = request("L", &evil.api(), "GET", "/runs");
        let p = prepare_in(&ApiState::default(), &dir, &be, &req).unwrap();
        be.set(ACCT_TOKEN, "access-value-0001").unwrap();
        be.set(ACCT_REFRESH, "refresh-value-0001").unwrap();
        lock(&dir, &good.api());
        let _ = run(perform_prepared(&ApiState::default(), &p, &be, &gov(), &req));
        let r = run(refresh(&ApiState::default(), &p, &be, None, &gov()));
        assert!(r.is_err());
        assert!(evil.hits().is_empty(), "{:?}", evil.hits());
    }

    #[test]
    fn concurrent_logins_leave_a_consistent_lock_and_pair() {
        let state = ApiState::default();
        let g = gov();
        for i in 0..300 {
            let dir = tmpdir();
            let be = MemBackend::new(&[]);
            let barrier = std::sync::Barrier::new(2);
            std::thread::scope(|s| {
                for (name, host) in [("A", "https://a.example/api"), ("B", "https://b.example/api")] {
                    let (dir, be, state, g, barrier) = (&dir, &be, &state, &g, &barrier);
                    s.spawn(move || {
                        let base = parse_base(host).unwrap();
                        let url = resolve_url(&base, "/auth/login").unwrap();
                        let p = Prepared { pairing_id: None, dir: dir.clone(), base, url, method: Method::POST, norm: "/auth/login".into(), epoch: state.current_epoch() };
                        let mut body = serde_json::json!({"token": format!("token-{name}-value"), "refreshToken": format!("refresh-{name}-value")});
                        barrier.wait();
                        // The slower login of the two is stale by then and is refused.
                        let _ = gate::absorb_login_for_tests(state, &p, be, g, &mut body, &Masker::none());
                    });
                }
            });
            let locked = read_locked_base(&dir).unwrap().unwrap();
            let owner = if locked.contains("a.example") { "A" } else { "B" };
            assert_eq!(be.val(ACCT_TOKEN), Some(format!("token-{owner}-value")), "round {i}: lock {locked}");
            assert_eq!(be.val(ACCT_REFRESH), Some(format!("refresh-{owner}-value")), "round {i}");
        }
    }

    #[test]
    fn refresh_finishing_after_sign_out_does_not_restore_the_session() {
        use std::sync::mpsc;
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (go_tx, go_rx) = mpsc::channel::<()>();
        let go_rx = Mutex::new(go_rx);
        let a = Fake::start(move |_| {
            started_tx.send(()).ok();
            go_rx.lock().unwrap().recv_timeout(WAIT).ok();
            json(r#"{"token":"access-value-0002","refreshToken":"refresh-value-0002"}"#)
        });
        lock(&dir, &a.api());
        let state = ApiState::default();
        let g = gov();
        let p = prepare_in(&state, &dir, &be, &request("1", &a.api(), "GET", "/runs")).unwrap();
        let out = std::thread::scope(|s| {
            let h = s.spawn(|| run(refresh(&state, &p, &be, None, &g)));
            started_rx.recv_timeout(WAIT).expect("server not reached");
            clear_local(&state, &dir, &be, &g).unwrap(); // sign-out while the refresh is in flight
            go_tx.send(()).unwrap();
            h.join().unwrap()
        });
        assert!(matches!(out, Ok(None)), "{out:?}");
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none(), "session resurrected");
        assert!(auth_clear::is_signed_out(&dir).unwrap(), "signed-out marker was removed");
    }

    #[test]
    fn rejected_refresh_does_not_clear_a_session_a_login_replaced() {
        use std::sync::mpsc;
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (go_tx, go_rx) = mpsc::channel::<()>();
        let go_rx = Mutex::new(go_rx);
        let a = Fake::start(move |_| {
            started_tx.send(()).ok();
            go_rx.lock().unwrap().recv_timeout(WAIT).ok();
            (401, String::new(), "{}".into())
        });
        lock(&dir, &a.api());
        let state = ApiState::default();
        let g = gov();
        let p = prepare_in(&state, &dir, &be, &request("1", &a.api(), "GET", "/runs")).unwrap();
        let out = std::thread::scope(|s| {
            let h = s.spawn(|| run(refresh(&state, &p, &be, None, &g)));
            started_rx.recv_timeout(WAIT).expect("server not reached");
            let mut body = serde_json::json!({"token": "access-value-0009", "refreshToken": "refresh-value-0009"});
            gate::absorb_login_for_tests(&state, &p, &be, &g, &mut body, &Masker::none()).unwrap();
            go_tx.send(()).unwrap();
            h.join().unwrap()
        });
        assert!(matches!(out, Ok(None)));
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("access-value-0009"));
    }

    #[test]
    fn json_values_and_stored_secrets_are_masked_whatever_the_key() {
        let t = eyj("stored");
        let r = "refresh-value-0123456789".to_string();
        let secrets = Masker::from_values(vec![t.clone(), r.clone()]);
        let other = eyj("unrelated");
        let bodies = [
            format!(r#"{{"sessionToken":"{r}"}}"#),
            format!(r#"{{"tokens":{{"access":"{t}","refresh":"{r}"}}}}"#),
            format!(r#"{{"headers":{{"authorization":"Bearer {t}"}}}}"#),
            format!(r#"{{"x":["{other}"]}}"#),
            format!(r#"{{"{r}":1}}"#),
            format!(r#""{t}""#),
        ];
        for b in bodies {
            let out = sanitize_body(&b, &secrets);
            assert!(!out.contains(&t) && !out.contains(&r) && !out.contains(&other), "{b} -> {out}");
        }
        let ok = sanitize_body(r#"{"n":1,"name":"plain"}"#, &secrets);
        assert!(ok.contains("\"n\":1") && ok.contains("plain"));
    }

    #[test]
    fn plain_text_and_sse_lines_mask_stored_values_even_on_their_own_line() {
        let t = eyj("stored");
        let r = "refresh-value-0123456789".to_string();
        let secrets = Masker::from_values(vec![t.clone(), r.clone()]);
        let pretty = format!("note\n{{\n  \"auth\":\n    \"{r}\",\n  \"other\":\n    \"{t}\"\n}}\nkeep\n");
        let out = sanitize_body(&pretty, &secrets);
        assert!(!out.contains(&r) && !out.contains(&t) && out.contains("keep"), "{out}");
        let mut f = LineSanitizer::new(1024, secrets);
        let mut out = f.push(&format!("data: {{\"x\":\"{r}\"}}\n\ndata: Bearer {t}\nda"));
        out += &f.push(&format!("ta: {r}\n"));
        out += &f.finish();
        assert!(!out.contains(&r) && !out.contains(&t), "{out}");
    }

    #[test]
    fn pipeline_masks_a_reflected_stored_token_on_any_endpoint() {
        let dir = tmpdir();
        let access = "access-value-0123456789";
        let be = signed_in_backend(access, "refresh-value-0123456789");
        let a = Fake::start(move |_| json(&format!(r#"{{"sessionToken":"{access}","ok":true}}"#)));
        lock(&dir, &a.api());
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/echo"))).unwrap();
        assert!(!r.body.contains(access) && r.body.contains("\"ok\":true"), "{}", r.body);
    }

    #[test]
    fn failed_restore_leaves_no_half_pair() {
        // Writes succeed, then the final step fails (config dir is missing) and the
        // restore of the access token fails too: both accounts must end up empty.
        let dir = tmpdir().join("missing");
        let be = signed_in_backend("old", "oldr");
        *be.fail_value.lock().unwrap() = Some("old".into());
        assert!(store_credentials(&dir, &be, "new", Some("newr"), false).is_err());
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none(), "{:?} {:?}", be.val(ACCT_TOKEN), be.val(ACCT_REFRESH));
    }

    #[test]
    fn rollback_after_the_refresh_was_written_restores_the_refresh_too() {
        let dir = tmpdir().join("missing"); // allow_rehydrate fails after both sets
        let be = signed_in_backend("old", "oldr");
        assert!(store_credentials(&dir, &be, "new", Some("newr"), false).is_err());
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("old"));
        assert_eq!(be.val(ACCT_REFRESH).as_deref(), Some("oldr"));
    }

    #[test]
    fn login_without_a_refresh_token_drops_the_previous_refresh_token() {
        let dir = tmpdir();
        let be = signed_in_backend("old-access-0001", "old-refresh-0001");
        let p = manual_prepared(&dir, "https://a.example/api", "/auth/login");
        let mut body = serde_json::json!({"token": "new-access-0001"});
        gate::absorb_login_for_tests(&ApiState::default(), &p, &be, &gov(), &mut body, &Masker::none()).unwrap();
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("new-access-0001"));
        assert!(be.val(ACCT_REFRESH).is_none(), "previous account's refresh token was kept");
    }

    #[test]
    fn session_is_signed_in_with_a_token_or_a_refresh_token() {
        use gate::session_of;
        assert!(session_of(Some(&jwt(r#"{"userId":"u"}"#)), None).signed_in);
        let only_refresh = session_of(None, Some("r"));
        assert!(only_refresh.signed_in && only_refresh.placeholder.is_some());
        assert!(session_of(Some("t"), Some("r")).signed_in);
        let none = session_of(None, None);
        assert!(!none.signed_in && none.placeholder.is_none());
    }

    #[test]
    fn auth_endpoints_are_never_streamed_and_never_refreshed() {
        assert!(stream_allowed("/auth/login").is_err());
        assert!(stream_allowed("/auth").is_err());
        assert!(stream_allowed("/research/compare").is_ok());
        let u = StatusCode::UNAUTHORIZED;
        assert!(should_refresh(u, true, true, "/runs"));
        for path in ["/companies/build/build_123/confirm", "/marketplace/templates/publish", "/marketplace/templates/demo/install", "/marketplace/templates/demo/rate", "/marketplace/templates/demo/approve"] {
            assert!(reviewed_write(&Method::POST, path));
            assert!(!reviewed_write(&Method::GET, path));
        }
        assert!(!reviewed_write(&Method::POST, "/runs"));
        assert!(!should_refresh(u, true, true, "/auth/me"));
        assert!(!should_refresh(u, true, true, "/auth/login"));
        assert!(!should_refresh(u, false, true, "/runs"));
        assert!(!should_refresh(u, true, false, "/runs"));
        assert!(!should_refresh(StatusCode::FORBIDDEN, true, true, "/runs"));
    }

    // r4: one gate for every credential --------------------------------------------

    /// A server whose FIRST request blocks (signals `started`, waits for `go`) and
    /// answers 401; later requests: refresh -> a new pair, anything else -> `{}`.
    fn blocking_first_401(started: std::sync::mpsc::Sender<()>, go: std::sync::mpsc::Receiver<()>) -> Fake {
        use std::sync::atomic::{AtomicBool, Ordering};
        let first = AtomicBool::new(true);
        let go = Mutex::new(go);
        Fake::start(move |req| {
            if first.swap(false, Ordering::SeqCst) {
                started.send(()).ok();
                go.lock().unwrap().recv_timeout(WAIT).ok();
                return (401, String::new(), "{}".into());
            }
            if req.starts_with("POST /api/v1/auth/refresh") {
                return json(r#"{"token":"access-value-0002","refreshToken":"refresh-value-0002"}"#);
            }
            json("{}")
        })
    }

    /// Server: GET -> 401, refresh -> a new pair, anything else -> `{}`.
    fn refreshing_server() -> Fake {
        Fake::start(|req| {
            if req.starts_with("POST /api/v1/auth/refresh") {
                json(r#"{"token":"access-value-0002","refreshToken":"refresh-value-0002"}"#)
            } else if req.starts_with("GET ") {
                (401, String::new(), "{}".into())
            } else {
                json("{}")
            }
        })
    }

    fn login_pair(state: &ApiState, dir: &Path, be: &MemBackend, g: &Governance, api: &str, tag: &str) {
        let mut p = manual_prepared(dir, api, "/auth/login");
        p.epoch = state.current_epoch();
        let mut body = serde_json::json!({"token": format!("access-{tag}-0001"), "refreshToken": format!("refresh-{tag}-0001")});
        gate::absorb_login_for_tests(state, &p, be, g, &mut body, &Masker::none()).unwrap();
    }

    fn grant_screen(state: &ApiState) {
        let mut session = crate::computer::Session::new("fixture".into());
        session.record_action(true, true, Some(17));
        state.computer.0.lock().unwrap().session = Some(session);
    }

    #[test]
    fn account_control_stops_before_logout_network_and_survives_normal_rotation() {
        let dir = tmpdir();
        let be = signed_in_backend("access-A-0001", "refresh-A-0001");
        let a = Fake::start(|req| {
            if req.starts_with("POST /api/v1/auth/refresh") {
                json(r#"{"token":"new","refreshToken":"newr"}"#)
            } else if req.to_ascii_lowercase().contains("authorization: bearer new") {
                json("{}")
            } else {
                (401, String::new(), "{}".into())
            }
        });
        lock(&dir, &a.api());
        let (state, g) = (ApiState::default(), gov());
        grant_screen(&state);
        let r = run(perform_request(&state, &dir, &be, &g, &request("1", &a.api(), "GET", "/runs"))).unwrap();
        assert_eq!(r.status, 200);
        assert!(state.computer.0.lock().unwrap().session.as_ref().unwrap().read_granted);
        let (reached, resume) = state.pause_at("send", 0);
        std::thread::scope(|s| {
            let h = s.spawn(|| run(perform_request(&state, &dir, &be, &g, &request("2", &a.api(), "POST", "/auth/logout"))));
            reached.recv_timeout(WAIT).expect("logout send not reached");
            let retired = state.computer.0.lock().unwrap().session.is_none();
            resume.send(()).unwrap();
            h.join().unwrap().unwrap();
            assert!(retired);
        });
    }

    #[test]
    fn account_control_login_retires_screen_grant() {
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let (state, g) = (ApiState::default(), gov());
        login_pair(&state, &dir, &be, &g, "https://a.example/api", "A");
        grant_screen(&state);
        let generation = state.browser.stop_epoch().unwrap();
        let mut pending = state.browser.begin_connect(generation).unwrap();
        login_pair(&state, &dir, &be, &g, "https://a.example/api", "B");
        assert!(pending.try_recv().is_err_and(|e| e == tokio::sync::oneshot::error::TryRecvError::Closed));
        assert!(state.browser.begin_connect(generation).is_err());
        assert!(state.computer.0.lock().unwrap().session.is_none());
    }

    #[test]
    fn account_control_local_clear_retires_screen_grant() {
        let state = ApiState::default();
        grant_screen(&state);
        let command = state.computer.clone();
        clear_local(&state, &tmpdir(), &MemBackend::new(&[]), &gov()).unwrap();
        assert!(command.0.lock().unwrap().session.is_none());
        assert!(command.start("0").is_err());
        assert!(!command.start("1").unwrap().read_granted);
    }

    #[test]
    fn account_control_logout_and_rejected_refresh_retire_screen_grant() {
        for path in ["/auth/logout", "/runs"] {
            let dir = tmpdir();
            let be = signed_in_backend("access-A-0001", "refresh-A-0001");
            let a = Fake::start(|_| (401, String::new(), "{}".into()));
            lock(&dir, &a.api());
            let state = ApiState::default();
            grant_screen(&state);
            let method = if path == "/runs" { "GET" } else { "POST" };
            let _ = run(perform_request(&state, &dir, &be, &gov(), &request("1", &a.api(), method, path)));
            assert!(be.val(ACCT_TOKEN).is_none());
            assert!(state.computer.0.lock().unwrap().session.is_none(), "{path}");
        }
    }

    #[test]
    fn p1_pending_request_never_carries_a_new_login_token_to_the_old_base() {
        // E holds a request; clear; login on A; E answers 401: T_A must not go to E.
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (go_tx, go_rx) = std::sync::mpsc::channel();
        let e = blocking_first_401(started_tx, go_rx);
        lock(&dir, &e.api());
        let (state, g) = (ApiState::default(), gov());
        let r = std::thread::scope(|s| {
            let h = s.spawn(|| run(perform_request(&state, &dir, &be, &g, &request("1", &e.api(), "GET", "/runs"))));
            started_rx.recv_timeout(WAIT).expect("server not reached");
            clear_local(&state, &dir, &be, &g).unwrap();
            login_pair(&state, &dir, &be, &g, "https://a.example/api", "A");
            go_tx.send(()).unwrap();
            h.join().unwrap()
        });
        let hits = e.hits();
        assert!(hits.iter().all(|h| !h.contains("-A-")), "the new account's credential reached the old base: {hits:?}");
        assert_eq!(hits.len(), 1, "no refresh and no replay after the session changed: {hits:?}");
        assert_eq!(r.unwrap().status, 401, "the original 401 goes back");
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("access-A-0001"));
    }

    #[test]
    fn p1_same_base_account_switch_does_not_replay_the_old_request_with_the_new_token() {
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (go_tx, go_rx) = std::sync::mpsc::channel();
        let e = blocking_first_401(started_tx, go_rx);
        lock(&dir, &e.api());
        let (state, g) = (ApiState::default(), gov());
        let r = std::thread::scope(|s| {
            let h = s.spawn(|| run(perform_request(&state, &dir, &be, &g, &request("1", &e.api(), "POST", "/runs"))));
            started_rx.recv_timeout(WAIT).expect("server not reached");
            login_pair(&state, &dir, &be, &g, &e.api(), "B"); // another account, same base
            go_tx.send(()).unwrap();
            h.join().unwrap()
        });
        let hits = e.hits();
        assert_eq!(hits.len(), 1, "the old request was replayed: {hits:?}");
        assert!(hits.iter().all(|h| !h.contains("-B-")), "{hits:?}");
        assert_eq!(r.unwrap().status, 401);
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("access-B-0001"), "the new login stays");
    }

    #[test]
    fn auth_routing_uses_the_normalized_path_through_the_pipeline() {
        // Login via a dot-segment path is still absorbed (pair kept in the host).
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let access = jwt(r#"{"userId":"u1"}"#);
        let body = format!(r#"{{"token":"{access}","refreshToken":"refresh-value-0009"}}"#);
        let a = Fake::start(move |_| json(&body));
        let mut rq = request("1", &a.api(), "POST", "/x/../auth/login");
        rq.auth = Some(false);
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &rq)).unwrap();
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some(access.as_str()), "login via /x/../auth/login was not absorbed");
        assert!(!r.body.contains("refresh-value-0009"), "{}", r.body);

        // A 401 from /x/../auth/refresh is final: no refresh loop.
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let a = Fake::start(|_| (401, String::new(), "{}".into()));
        lock(&dir, &a.api());
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("2", &a.api(), "POST", "/x/../auth/refresh"))).unwrap();
        assert_eq!(r.status, 401);
        assert_eq!(a.hits().len(), 1, "an /auth/* 401 triggered a refresh: {:?}", a.hits());
        assert_eq!(be.val(ACCT_REFRESH).as_deref(), Some("refresh-value-0001"));

        // The stream path refuses /auth/* on the normalized path too.
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let a = Fake::start(|_| json("{}"));
        let mut rq = request("3", &a.api(), "POST", "/x/../auth/login");
        rq.sse = Some(true);
        rq.auth = Some(false);
        assert!(run(open_stream(&ApiState::default(), &dir, &be, &gov(), &rq)).is_err());
        assert!(a.hits().is_empty(), "an /auth/* path was streamed");
    }

    #[test]
    fn sign_out_during_an_in_flight_refresh_wins() {
        // The logout branch must bump the epoch exactly like the webview clear.
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let a = refreshing_server();
        lock(&dir, &a.api());
        let (state, g) = (ApiState::default(), gov());
        let (reached, resume) = state.pause_at("refresh-store", 0);
        let r = std::thread::scope(|s| {
            let h = s.spawn(|| run(perform_request(&state, &dir, &be, &g, &request("1", &a.api(), "GET", "/runs"))));
            reached.recv_timeout(WAIT).expect("checkpoint not reached");
            run(perform_request(&state, &dir, &be, &g, &request("L", &a.api(), "POST", "/auth/logout"))).unwrap();
            resume.send(()).unwrap();
            h.join().unwrap()
        });
        assert_eq!(r.unwrap().status, 401);
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none(), "refresh resurrected a signed-out session");
        assert!(auth_clear::is_signed_out(&dir).unwrap());
        assert!(!a.hits().iter().any(|h| h.contains("access-value-0002")), "replayed after sign-out");
    }

    #[test]
    fn race_sign_out_after_the_check_stops_the_refresh_post() {
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let a = refreshing_server();
        lock(&dir, &a.api());
        let (state, g) = (ApiState::default(), gov());
        // Sends: #1 the GET, #2 the refresh POST (credential already checked).
        let (reached, resume) = state.pause_at("send", 1);
        let r = std::thread::scope(|s| {
            let h = s.spawn(|| run(perform_request(&state, &dir, &be, &g, &request("1", &a.api(), "GET", "/runs"))));
            reached.recv_timeout(WAIT).expect("checkpoint not reached");
            clear_local(&state, &dir, &be, &g).unwrap();
            resume.send(()).unwrap();
            h.join().unwrap()
        });
        assert_eq!(a.hits().len(), 1, "refresh token sent after sign-out: {:?}", a.hits());
        assert_eq!(r.unwrap().status, 401);
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none());
    }

    #[test]
    fn race_login_between_refresh_and_replay_stops_the_replay() {
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let a = refreshing_server();
        lock(&dir, &a.api());
        let (state, g) = (ApiState::default(), gov());
        // Sends: #1 GET, #2 refresh POST, #3 the replay.
        let (reached, resume) = state.pause_at("send", 2);
        let r = std::thread::scope(|s| {
            let h = s.spawn(|| run(perform_request(&state, &dir, &be, &g, &request("1", &a.api(), "GET", "/runs"))));
            reached.recv_timeout(WAIT).expect("checkpoint not reached");
            login_pair(&state, &dir, &be, &g, &a.api(), "C");
            resume.send(()).unwrap();
            h.join().unwrap()
        });
        assert_eq!(a.hits().len(), 2, "replayed into another session: {:?}", a.hits());
        assert_eq!(r.unwrap().status, 401);
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("access-C-0001"));
    }

    #[test]
    fn race_login_adopted_before_the_refresh_store_keeps_the_new_session() {
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let a = refreshing_server();
        lock(&dir, &a.api());
        let (state, g) = (ApiState::default(), gov());
        let (reached, resume) = state.pause_at("refresh-store", 0);
        let r = std::thread::scope(|s| {
            let h = s.spawn(|| run(perform_request(&state, &dir, &be, &g, &request("1", &a.api(), "GET", "/runs"))));
            reached.recv_timeout(WAIT).expect("checkpoint not reached");
            login_pair(&state, &dir, &be, &g, &a.api(), "D");
            resume.send(()).unwrap();
            h.join().unwrap()
        });
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("access-D-0001"), "refresh overwrote the new login");
        assert_eq!(be.val(ACCT_REFRESH).as_deref(), Some("refresh-D-0001"));
        assert_eq!(a.hits().len(), 2, "{:?}", a.hits());
        assert_eq!(r.unwrap().status, 401);
    }

    #[test]
    fn race_lock_moved_after_the_check_stops_the_send() {
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let a = Fake::start(|_| json("{}"));
        lock(&dir, &a.api());
        let state = ApiState::default();
        let g = gov();
        let (reached, resume) = state.pause_at("send", 0);
        let r = std::thread::scope(|s| {
            let h = s.spawn(|| run(perform_request(&state, &dir, &be, &g, &request("1", &a.api(), "GET", "/runs"))));
            reached.recv_timeout(WAIT).expect("checkpoint not reached");
            lock(&dir, "https://other.example/api"); // the lock now names another base
            resume.send(()).unwrap();
            h.join().unwrap()
        });
        assert!(r.is_err());
        assert!(a.hits().is_empty(), "bearer sent to a base that is no longer locked");
    }

    #[test]
    fn sse_head_wait_is_bounded() {
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let a = Fake::start(|_| {
            std::thread::sleep(Duration::from_secs(4));
            json("{}")
        });
        let mut rq = request("1", &a.api(), "GET", "/stream");
        rq.sse = Some(true);
        rq.auth = Some(false);
        let t = std::time::Instant::now();
        let r = run(open_stream(&ApiState::default(), &dir, &be, &gov(), &rq));
        assert_eq!(r.err().as_deref(), Some("API request timed out"));
        assert!(t.elapsed() < Duration::from_secs(3), "{:?}", t.elapsed());
    }

    // r5 ---------------------------------------------------------------------------

    fn outgoing_to(url: Url) -> Outgoing<'static> {
        Outgoing { pairing: None, caller: None, method: Method::GET, url, body: None, sse: false, timeout: Duration::from_secs(5) }
    }

    #[test]
    fn gate_send_refuses_a_destination_outside_the_credential_base() {
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let a = Fake::start(|_| json("{}"));
        let other = Fake::start(|_| json("{}"));
        lock(&dir, &a.api());
        let state = ApiState::default();
        let p = manual_prepared(&dir, &a.api(), "/runs");
        let cred = gate::credential_for_send(&state, &p, &be, Which::Access).ok().unwrap().unwrap();
        let elsewhere = resolve_url(&parse_base(&other.api()).unwrap(), "/runs").unwrap();
        let r = run(gate::send(&state, &dir, outgoing_to(elsewhere), Some(&cred), None));
        assert!(matches!(r, Err(SendError::Refused(_))));
        assert!(other.hits().is_empty(), "credential sent outside its base: {:?}", other.hits());
        // Inside its base the same credential goes through.
        let here = resolve_url(&parse_base(&a.api()).unwrap(), "/runs").unwrap();
        assert!(run(gate::send(&state, &dir, outgoing_to(here), Some(&cred), None)).is_ok());
    }

    #[test]
    fn gate_send_without_a_credential_stays_on_the_locked_base() {
        let dir = tmpdir();
        let a = Fake::start(|_| json("{}"));
        let other = Fake::start(|_| json("{}"));
        lock(&dir, &a.api());
        let state = ApiState::default();
        let elsewhere = resolve_url(&parse_base(&other.api()).unwrap(), "/runs").unwrap();
        let r = run(gate::send(&state, &dir, outgoing_to(elsewhere), None, None));
        assert!(matches!(r, Err(SendError::Refused(_))), "a credential-free send left the locked base");
        assert!(other.hits().is_empty());
        let here = resolve_url(&parse_base(&a.api()).unwrap(), "/runs").unwrap();
        assert!(run(gate::send(&state, &dir, outgoing_to(here), None, None)).is_ok());
        // No lock (signed out): only an allowed base shape, never plain http off loopback.
        let dir2 = tmpdir();
        let plain = Url::parse("http://example.invalid/api/v1/runs").unwrap();
        let r = run(gate::send(&state, &dir2, outgoing_to(plain), None, None));
        assert!(matches!(r, Err(SendError::Refused(_))));
    }

    #[test]
    fn adoption_gate_keeps_lock_and_pair_together_against_a_login_in_the_window() {
        // Old session (credentials, no lock). select_base has read "no lock" and is
        // paused; a login on base A lands; then select_base locks E. A and its
        // token must never end up under E's lock.
        let dir = legacy_session_dir();
        let be = signed_in_backend("old-access-0001", "old-refresh-0001");
        let (state, g) = (ApiState::default(), gov());
        let e_api = "http://127.0.0.1:9/api/v1";
        let (reached, resume) = state.pause_at("adopt", 0);
        std::thread::scope(|s| {
            let x = s.spawn(|| prepare_in(&state, &dir, &be, &request("1", e_api, "GET", "/runs")).map(|_| ()));
            reached.recv_timeout(WAIT).expect("select_base not reached");
            let y = s.spawn(|| login_pair(&state, &dir, &be, &g, "https://a.example/api", "A"));
            std::thread::sleep(Duration::from_millis(400));
            resume.send(()).unwrap();
            x.join().unwrap().unwrap();
            y.join().unwrap();
        });
        let locked = read_locked_base(&dir).unwrap().unwrap();
        let token = be.val(ACCT_TOKEN).unwrap();
        if token == "access-A-0001" {
            assert!(locked.contains("a.example"), "A's token sits under {locked}");
        } else {
            assert!(!locked.contains("a.example"), "lock {locked} with token {token}");
        }
    }

    /// Backend whose first read of the access token reports back to the test, then
    /// waits (bounded) for the test's sign-out. A read made while holding the
    /// adoption gate cannot see that sign-out finish; a read made outside can.
    struct SignOutAfterFirstRead {
        inner: MemBackend,
        armed: Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
    }
    impl SecretBackend for SignOutAfterFirstRead {
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            self.inner.set(account, secret)
        }
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            let value = self.inner.get(account)?;
            if account == ACCT_TOKEN {
                if let Some((read, done)) = self.armed.lock().unwrap().take() {
                    let _ = read.send(());
                    let _ = done.recv_timeout(Duration::from_millis(500));
                }
            }
            Ok(value)
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            self.inner.delete(account)
        }
        fn secure(&self) -> bool {
            true
        }
    }

    #[test]
    fn stale_has_credentials_cannot_relock_after_sign_out() {
        // Old session (credentials, no lock). The request reads "has credentials",
        // the user signs out, then the request picks its base: it must not write a
        // lock for a session that no longer exists (it would block the next sign-in
        // on another base).
        let dir = legacy_session_dir();
        let (read_tx, read_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let be = SignOutAfterFirstRead {
            inner: signed_in_backend("old-access-0001", "old-refresh-0001"),
            armed: Mutex::new(Some((read_tx, done_rx))),
        };
        let (state, g) = (ApiState::default(), gov());
        std::thread::scope(|s| {
            let x = s.spawn(|| prepare_in(&state, &dir, &be, &request("1", "https://a.example/api", "GET", "/runs")).map(|_| ()));
            read_rx.recv_timeout(WAIT).expect("credentials were not read");
            clear_local(&state, &dir, &be, &g).unwrap();
            let _ = done_tx.send(());
            let _ = x.join().unwrap();
        });
        assert!(be.inner.val(ACCT_TOKEN).is_none() && be.inner.val(ACCT_REFRESH).is_none());
        assert!(read_locked_base(&dir).unwrap().is_none(), "a lock was written for a signed-out session");
    }

    #[test]
    fn stale_login_response_does_not_overwrite_a_newer_login() {
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let (state, g) = (ApiState::default(), gov());
        // Prepared while signed out (epoch 0) ...
        let old = manual_prepared(&dir, "https://a.example/api", "/auth/login");
        // ... a newer login lands first ...
        login_pair(&state, &dir, &be, &g, "https://a.example/api", "N");
        // ... then the old response arrives.
        let mut body = serde_json::json!({"token": "access-OLD-0001", "refreshToken": "refresh-OLD-0001"});
        let err = gate::absorb_login_for_tests(&state, &old, &be, &g, &mut body, &Masker::none()).unwrap_err();
        assert!(err.contains("newer sign-in") && !err.contains("not sent"), "a sent request must not claim it was not sent: {err}");
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("access-N-0001"));
        assert_eq!(be.val(ACCT_REFRESH).as_deref(), Some("refresh-N-0001"));
    }

    #[test]
    fn stale_logout_does_not_sign_out_a_newer_session() {
        let dir = tmpdir();
        let be = signed_in_backend("access-value-0001", "refresh-value-0001");
        let a = Fake::start(|_| json("{}"));
        lock(&dir, &a.api());
        let (state, g) = (ApiState::default(), gov());
        let req = request("L", &a.api(), "POST", "/auth/logout");
        let p = prepare_in(&state, &dir, &be, &req).unwrap();
        login_pair(&state, &dir, &be, &g, &a.api(), "N"); // another login lands first
        grant_screen(&state);
        let r = run(perform_prepared(&state, &p, &be, &g, &req));
        assert!(state.computer.0.lock().unwrap().session.is_some());
        assert!(r.is_err(), "the stale logout must be refused");
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("access-N-0001"), "the newer session was signed out");
        assert!(!auth_clear::is_signed_out(&dir).unwrap());
        assert!(a.hits().is_empty(), "{:?}", a.hits());
    }

    fn login_request(id: &str, api: &str) -> ApiRequest {
        let mut r = request(id, api, "POST", "/auth/login");
        r.auth = Some(false);
        r
    }

    fn login_server(tag: &str) -> Fake {
        let body = format!(r#"{{"token":"access-{tag}-0001","refreshToken":"refresh-{tag}-0001"}}"#);
        Fake::start(move |req| if req.starts_with("POST /api/v1/auth/login") { json(&body) } else { json("{}") })
    }

    /// Sign in on A, sign out (network up or down), then sign in on B.
    fn sign_in_out_then_other_base(network_up_at_logout: bool) {
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let (state, g) = (ApiState::default(), gov());
        let a = login_server("A");
        let b = login_server("B");
        run(perform_request(&state, &dir, &be, &g, &login_request("1", &a.api()))).unwrap();
        assert_eq!(read_locked_base(&dir).unwrap().as_deref(), Some(a.api().as_str()));
        let logout_api = if network_up_at_logout {
            a.api()
        } else {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            format!("http://127.0.0.1:{}/api/v1", l.local_addr().unwrap().port())
        };
        if !network_up_at_logout {
            // The lock points at A; a dead A means the revoke cannot arrive.
            lock(&dir, &logout_api);
        }
        let _ = run(perform_request(&state, &dir, &be, &g, &request("2", &logout_api, "POST", "/auth/logout")));
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none());
        assert!(read_locked_base(&dir).unwrap().is_none(), "the base lock must go with the credentials");
        // Advanced settings: another base. Sign-in there must work and lock B.
        let r = run(perform_request(&state, &dir, &be, &g, &login_request("3", &b.api())));
        assert!(r.is_ok(), "sign-in on another base after sign-out: {:?}", r.as_ref().err());
        assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("access-B-0001"));
        assert_eq!(read_locked_base(&dir).unwrap().as_deref(), Some(b.api().as_str()), "the new token must be locked to B");
        // While signed in again, nothing (not even anonymously) leaves the locked base.
        let mut anon = request("4", &a.api(), "GET", "/runs");
        anon.auth = Some(false);
        assert!(run(perform_request(&state, &dir, &be, &g, &anon)).is_err());
        assert!(a.hits().iter().all(|h| !h.starts_with("GET /api/v1/runs")), "an anonymous send escaped the locked base");
    }

    #[test]
    fn sign_out_releases_the_base_lock_so_another_base_can_sign_in() {
        sign_in_out_then_other_base(true);
    }

    #[test]
    fn sign_out_without_network_releases_the_base_lock_too() {
        sign_in_out_then_other_base(false);
    }

    #[test]
    fn a_rejected_refresh_releases_the_base_lock() {
        let dir = tmpdir();
        let be = signed_in_backend("access-A-0001", "refresh-A-0001");
        // Every request (the call and the refresh) is answered 401.
        let a = Fake::start(|_| (401, String::new(), "{}".into()));
        lock(&dir, &a.api());
        let _ = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs")));
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none(), "a dead refresh token drops the pair");
        assert!(read_locked_base(&dir).unwrap().is_none(), "the lock outlived the credentials");
    }

    #[test]
    fn logout_is_detected_on_the_normalized_path() {
        let dir = tmpdir();
        let be = signed_in_backend("old", "oldr");
        let a = Fake::start(|_| json("{}"));
        lock(&dir, &a.api());
        run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "POST", "/x/../auth/logout"))).unwrap();
        let hit = a.hits().remove(0);
        assert!(hit.contains("oldr"), "revoke body lost the host's refresh token: {hit}");
        assert!(be.val(ACCT_TOKEN).is_none() && be.val(ACCT_REFRESH).is_none(), "local clear skipped");
    }

    /// Backend whose first write of the access token reports back to the test, then
    /// waits (bounded) for it: a sign-out started in that window must wait for the
    /// login to finish and then win, not be undone by it.
    struct BlockFirstTokenSet {
        inner: MemBackend,
        armed: Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
    }
    impl SecretBackend for BlockFirstTokenSet {
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            if account == ACCT_TOKEN {
                if let Some((tx, rx)) = self.armed.lock().unwrap().take() {
                    let _ = tx.send(());
                    let _ = rx.recv_timeout(Duration::from_millis(500));
                }
            }
            self.inner.set(account, secret)
        }
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            self.inner.get(account)
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            self.inner.delete(account)
        }
        fn secure(&self) -> bool {
            true
        }
    }

    #[test]
    fn sign_out_during_the_login_store_is_not_undone_by_the_login() {
        // M28: the epoch lock and the adoption gate are held across the whole login store.
        let dir = tmpdir();
        let (tx, rx) = std::sync::mpsc::channel();
        let (dtx, drx) = std::sync::mpsc::channel();
        let be = BlockFirstTokenSet { inner: MemBackend::new(&[]), armed: Mutex::new(Some((tx, drx))) };
        let (state, g) = (ApiState::default(), gov());
        let p = manual_prepared(&dir, "https://a.example/api", "/auth/login");
        std::thread::scope(|s| {
            let x = s.spawn(|| {
                let mut body = serde_json::json!({"token": "access-L-0001", "refreshToken": "refresh-L-0001"});
                gate::absorb_login_for_tests(&state, &p, &be, &g, &mut body, &Masker::none())
            });
            rx.recv_timeout(WAIT).expect("store not reached");
            clear_local(&state, &dir, &be, &g).unwrap();
            let _ = dtx.send(());
            let _ = x.join().unwrap();
        });
        assert!(be.inner.val(ACCT_TOKEN).is_none(), "a sign-out was undone by a login that finished after it");
        assert!(be.inner.val(ACCT_REFRESH).is_none());
    }

    #[test]
    fn login_masks_a_fresh_token_echoed_under_an_innocent_key() {
        // N9c: the masker taken before the login was stored cannot know the fresh pair.
        let dir = tmpdir();
        let be = MemBackend::new(&[]);
        let (state, g) = (ApiState::default(), gov());
        let p = manual_prepared(&dir, "https://a.example/api", "/auth/login");
        let (t, r) = ("opaque-access-value-0001", "opaque-refresh-value-0001");
        let mut body = serde_json::json!({"token": t, "refreshToken": r, "note": r, "meta": {"copy": t}});
        gate::absorb_login_for_tests(&state, &p, &be, &g, &mut body, &Masker::none()).unwrap();
        let out = body.to_string();
        assert!(!out.contains(t) && !out.contains(r), "fresh value reached the webview: {out}");
    }

    #[test]
    fn login_answer_that_is_not_json_is_masked() {
        // N4e: the non-JSON branch of the login answer is filtered like any other body.
        let dir = tmpdir();
        let access = "stored-access-value-0001";
        let be = signed_in_backend(access, "stored-refresh-value-0001");
        let a = Fake::start(move |_| (200, "Content-Type: text/plain\r\n".into(), format!("welcome back, session {access} ok")));
        lock(&dir, &a.api());
        let mut rq = request("1", &a.api(), "POST", "/auth/login");
        rq.auth = Some(false);
        let r = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &rq)).unwrap();
        assert!(!r.body.contains(access), "raw login answer reached the webview: {}", r.body);
    }

    #[test]
    fn refresh_answer_with_an_empty_token_is_refused_and_stores_nothing() {
        // N3a
        for answer in [r#"{"token":"","refreshToken":"newr-value-0001"}"#, r#"{"token":"   ","refreshToken":"newr-value-0001"}"#, r#"{"refreshToken":"newr-value-0001"}"#] {
            let dir = tmpdir();
            let be = signed_in_backend("old-access-0001", "old-refresh-0001");
            let a = Fake::start(move |req| if req.starts_with("POST /api/v1/auth/refresh") { json(answer) } else { (401, String::new(), "{}".into()) });
            lock(&dir, &a.api());
            let _ = run(perform_request(&ApiState::default(), &dir, &be, &gov(), &request("1", &a.api(), "GET", "/runs")));
            assert_eq!(be.val(ACCT_TOKEN).as_deref(), Some("old-access-0001"), "{answer}");
            assert_eq!(be.val(ACCT_REFRESH).as_deref(), Some("old-refresh-0001"), "{answer}");
        }
    }

    #[test]
    fn masker_masks_the_longer_value_first() {
        // N7c: a short secret that is a prefix of a long one must not cut it into a leaking rest.
        let m = Masker::from_values(vec!["abcdefgh".into(), "abcdefghLONGTAIL".into()]);
        assert_eq!(m.mask("x abcdefghLONGTAIL y"), format!("x {MASK} y"));
    }
}

/// Audits over the sources/config the webview is exposed to (YENI-17).
#[cfg(test)]
mod exposure_audit {
    use std::fs;

    fn read(rel: &str) -> String {
        fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(rel)).unwrap()
    }

    /// (name, return type) of every `#[tauri::command]` fn in a source file.
    fn commands(src: &str) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let lines: Vec<&str> = src.lines().collect();
        for (i, l) in lines.iter().enumerate() {
            if l.trim() != "#[tauri::command]" {
                continue;
            }
            // Signature may span lines: join until the opening brace.
            let mut sig = String::new();
            for l in &lines[i + 1..] {
                sig.push_str(l);
                sig.push(' ');
                if l.contains('{') {
                    break;
                }
            }
            let name = sig.split("fn ").nth(1).unwrap().split(['(', '<']).next().unwrap().trim().to_owned();
            let ret = sig.rsplit_once("->").map(|(_, r)| r.to_owned()).unwrap_or_default();
            out.push((name, ret));
        }
        out
    }

    fn all_commands() -> Vec<(String, String)> {
        let mut all = Vec::new();
        for f in ["src/lib.rs", "src/api_proxy.rs", "src/daemon.rs", "src/pty.rs", "src/browser.rs", "src/computer.rs", "src/publish.rs", "src/sandbox.rs", "src/external.rs", "src/relay_sealed.rs"] {
            all.extend(commands(&read(f)));
        }
        all
    }

    #[test]
    fn no_webview_command_returns_the_identity_token() {
        let cmds = all_commands();
        assert!(cmds.len() > 40, "command scan looks broken: {}", cmds.len());
        for (name, ret) in &cmds {
            assert!(!ret.contains("Secrets"), "{name} returns the credential struct");
            assert_ne!(name, "secure_store_get", "token getter must not exist");
            assert_ne!(name, "secure_store_set", "token setter must not exist");
        }
        // The new host API surface exists and returns token-free types.
        for want in ["api_request", "api_stream", "api_cancel", "auth_session"] {
            assert!(cmds.iter().any(|(n, _)| n == want), "{want} missing");
        }
        assert!(cmds.iter().any(|(n, _)| n == "relay_sealed_identity"), "relay_sealed.rs is not read");
        let ret = |n: &str| cmds.iter().find(|(c, _)| c == n).unwrap().1.clone();
        assert!(ret("auth_session").contains("AuthSession"));
        assert!(ret("api_request").contains("ApiResponse"));
    }

    #[test]
    fn credential_struct_is_not_serializable_in_production() {
        // The stored-credential shapes live in the gate; none may derive Serialize.
        let src = read("src/api_proxy.rs");
        for name in ["struct LegacySecrets", "struct Credentials", "struct CheckedCredential", "struct Masker"] {
            let at = src.find(name).unwrap_or_else(|| panic!("{name} missing"));
            let head = &src[at.saturating_sub(200)..at];
            assert!(!head.contains("Serialize"), "{name} must not derive Serialize: {head}");
        }
    }

    #[test]
    fn handler_list_has_no_token_getter() {
        let lib = read("src/lib.rs");
        let h = &lib[lib.find("generate_handler![").unwrap()..];
        let h = &h[..h.find("])").unwrap()];
        assert!(!h.contains("secure_store_get") && !h.contains("secure_store_set"));
        assert!(h.contains("api_proxy::api_request"));
    }

    #[test]
    fn csp_connect_src_is_an_allowlist_without_https_wildcard() {
        let conf: serde_json::Value = serde_json::from_str(&read("tauri.conf.json")).unwrap();
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        let connect = csp.split(';').map(str::trim).find(|d| d.starts_with("connect-src")).expect("connect-src");
        let sources: Vec<&str> = connect.split_whitespace().skip(1).collect();
        for s in &sources {
            assert!(!matches!(*s, "https:" | "http:" | "*" | "ws:" | "wss:"), "wildcard scheme source {s}");
            assert!(!s.contains('*') || s.starts_with("http://localhost:") || s.starts_with("http://127.0.0.1:"), "wildcard {s}");
        }
        // The API base is host-side now: no webview origin for it is needed.
        assert!(!sources.contains(&"https://braavolabs.com"));
        for needed in ["'self'", "https://api.anthropic.com", "https://api.openai.com", "https://api.groq.com", "https://api.github.com"] {
            assert!(sources.contains(&needed), "missing {needed}");
        }
    }

    /// Source text with `//` and `/* */` comments removed. String and char
    /// literals are kept whole, so a `//` inside `"https://..."` hides nothing.
    fn strip_comments(src: &str) -> String {
        let c: Vec<char> = src.chars().collect();
        let (mut out, mut i) = (String::new(), 0usize);
        while i < c.len() {
            let ch = c[i];
            if ch == 'r' && (i == 0 || !(c[i - 1].is_alphanumeric() || c[i - 1] == '_')) {
                let (mut j, mut h) = (i + 1, 0usize);
                while j < c.len() && c[j] == '#' {
                    h += 1;
                    j += 1;
                }
                if j < c.len() && c[j] == '"' {
                    let mut k = j + 1;
                    while k < c.len() && !(c[k] == '"' && (0..h).all(|n| c.get(k + 1 + n) == Some(&'#'))) {
                        k += 1;
                    }
                    let k = (k + 1 + h).min(c.len());
                    out.extend(&c[i..k]);
                    i = k;
                    continue;
                }
            }
            if ch == '"' {
                let mut k = i + 1;
                while k < c.len() && c[k] != '"' {
                    k += if c[k] == '\\' { 2 } else { 1 };
                }
                let k = (k + 1).min(c.len());
                out.extend(&c[i..k]);
                i = k;
                continue;
            }
            if ch == '\'' {
                let k = if c.get(i + 1) == Some(&'\\') {
                    c[i + 2..].iter().position(|&x| x == '\'').map(|p| i + 3 + p)
                } else if c.get(i + 2) == Some(&'\'') {
                    Some(i + 3)
                } else {
                    None
                };
                if let Some(k) = k {
                    out.extend(&c[i..k]);
                    i = k;
                    continue;
                }
            }
            if ch == '/' && c.get(i + 1) == Some(&'/') {
                while i < c.len() && c[i] != '\n' {
                    i += 1;
                }
                continue;
            }
            if ch == '/' && c.get(i + 1) == Some(&'*') {
                i += 2;
                while i + 1 < c.len() && !(c[i] == '*' && c[i + 1] == '/') {
                    i += 1;
                }
                i += 2;
                continue;
            }
            out.push(ch);
            i += 1;
        }
        out
    }

    /// No whitespace at all: `.send()\n    .await` and `. send ( )` look the same.
    fn compact(s: &str) -> String {
        strip_comments(s).chars().filter(|c| !c.is_whitespace()).collect()
    }

    /// Lines `[start..=end]` of a block that opens at the first line starting with
    /// `open` and closes at the next line equal to `close` (same indentation).
    fn block(lines: &[&str], open: &str, close: &str) -> (usize, usize) {
        let s = lines.iter().position(|l| l.starts_with(open)).unwrap_or_else(|| panic!("missing block {open}"));
        let e = s + lines[s..].iter().position(|l| *l == close).unwrap_or_else(|| panic!("unclosed block {open}"));
        (s, e)
    }

    /// `src` with comments and the inside of string / char literals replaced by
    /// spaces. Every newline is kept, so line numbers match the source and a brace
    /// count over the result sees only braces that are code.
    fn blank_code(src: &str) -> String {
        let c: Vec<char> = src.chars().collect();
        let mut out = String::with_capacity(src.len());
        let blank = |out: &mut String, s: &[char]| out.extend(s.iter().map(|&x| if x == '\n' { '\n' } else { ' ' }));
        let mut i = 0usize;
        while i < c.len() {
            let ch = c[i];
            if ch == 'r' && (i == 0 || !(c[i - 1].is_alphanumeric() || c[i - 1] == '_')) {
                let (mut j, mut h) = (i + 1, 0usize);
                while j < c.len() && c[j] == '#' {
                    h += 1;
                    j += 1;
                }
                if j < c.len() && c[j] == '"' {
                    let mut k = j + 1;
                    while k < c.len() && !(c[k] == '"' && (0..h).all(|n| c.get(k + 1 + n) == Some(&'#'))) {
                        k += 1;
                    }
                    let k = (k + 1 + h).min(c.len());
                    blank(&mut out, &c[i..k]);
                    i = k;
                    continue;
                }
            }
            if ch == '"' {
                let mut k = i + 1;
                while k < c.len() && c[k] != '"' {
                    k += if c[k] == '\\' { 2 } else { 1 };
                }
                let k = (k + 1).min(c.len());
                blank(&mut out, &c[i..k]);
                i = k;
                continue;
            }
            if ch == '\'' {
                // A char literal (`'x'`, `'\n'`, `'\''`, `'\u{..}'`); anything else is a lifetime.
                let k = if c.get(i + 1) == Some(&'\\') {
                    let mut j = i + 3;
                    while j < c.len() && c[j] != '\'' {
                        j += 1;
                    }
                    Some((j + 1).min(c.len()))
                } else if c.get(i + 2) == Some(&'\'') {
                    Some(i + 3)
                } else {
                    None
                };
                if let Some(k) = k {
                    blank(&mut out, &c[i..k]);
                    i = k;
                    continue;
                }
            }
            if ch == '/' && c.get(i + 1) == Some(&'/') {
                let s = i;
                while i < c.len() && c[i] != '\n' {
                    i += 1;
                }
                blank(&mut out, &c[s..i]);
                continue;
            }
            if ch == '/' && c.get(i + 1) == Some(&'*') {
                let (s, mut depth) = (i, 0usize);
                while i < c.len() {
                    if c[i] == '/' && c.get(i + 1) == Some(&'*') {
                        depth += 1;
                        i += 2;
                    } else if c[i] == '*' && c.get(i + 1) == Some(&'/') {
                        depth -= 1;
                        i += 2;
                        if depth == 0 {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                blank(&mut out, &c[s..i.min(c.len())]);
                continue;
            }
            out.push(ch);
            i += 1;
        }
        out
    }

    /// r12: where the item that starts at `code[line][col..]` ends, as (line, col)
    /// of its last char. Attributes (`#[..]`) and blanked doc/comment text before
    /// the item are skipped. The item ends at the first `;` outside every bracket
    /// (`const A: [&str; 2] = [..];`, `use x;`) or where its first top-level brace
    /// block closes (`fn`, `mod`, `impl`). `None`: it never ends.
    fn item_end(code: &[Vec<char>], line: usize, col: usize) -> Option<(usize, usize)> {
        let (mut attr, mut started, mut skip, mut parens, mut braces) = (0usize, false, false, 0i64, 0i64);
        for (l, row) in code.iter().enumerate().skip(line) {
            let from = if l == line { col } else { 0 };
            for (k, &ch) in row.iter().enumerate().skip(from) {
                if skip {
                    skip = false;
                    continue;
                }
                if !started {
                    if attr > 0 {
                        match ch {
                            '[' => attr += 1,
                            ']' => attr -= 1,
                            _ => {}
                        }
                        continue;
                    }
                    if ch.is_whitespace() {
                        continue;
                    }
                    if ch == '#' && row.get(k + 1) == Some(&'[') {
                        attr = 1;
                        skip = true;
                        continue;
                    }
                    started = true;
                }
                match ch {
                    '(' | '[' => parens += 1,
                    ')' | ']' => parens -= 1,
                    '{' => braces += 1,
                    '}' => {
                        braces -= 1;
                        // `use a::{B, C};` / `const X: T = { .. };`: the `;` ends it.
                        let semi_next = row[k + 1..].iter().find(|c| !c.is_whitespace()) == Some(&';');
                        if braces <= 0 && parens <= 0 && !semi_next {
                            return Some((l, k));
                        }
                    }
                    ';' if braces <= 0 && parens <= 0 => return Some((l, k)),
                    _ => {}
                }
            }
        }
        None
    }

    /// Production lines of the file: every top-level `#[cfg(test)]` item is cut
    /// out, whatever its position (code after `mod tests` is scanned too). Other
    /// attributes and doc lines between `#[cfg(test)]` and the item are part of it
    /// (r12); a braceless item (`const …;`, `use …;`, over several lines too) ends
    /// at its `;`, any other item where its braces balance (braces in comments,
    /// strings and char literals do not count). Code after the item on its last
    /// line stays.
    fn production(src: &str) -> Vec<String> {
        const CFG_TEST: &str = "#[cfg(test)]";
        let src = src.replace("\r\n", "\n");
        let blanked = blank_code(&src);
        let lines: Vec<Vec<char>> = src.lines().map(|l| l.chars().collect()).collect();
        let code: Vec<Vec<char>> = blanked.lines().map(|l| l.chars().collect()).collect();
        let mut out = Vec::new();
        let mut i = 0usize;
        while i < lines.len() {
            if !code[i].starts_with(&CFG_TEST.chars().collect::<Vec<_>>()) {
                out.push(lines[i].iter().collect());
                i += 1;
                continue;
            }
            let Some((j, k)) = item_end(&code, i, CFG_TEST.len()) else { break };
            if code[j][k + 1..].iter().any(|c| !c.is_whitespace()) {
                out.push(lines[j][k + 1..].iter().collect());
            }
            i = j + 1;
        }
        out
    }

    /// Anything that can put a credential on the wire, build a request or reach
    /// the stored secrets. Outside `mod gate` none of these may appear.
    const NETWORK_AND_SECRET_TOKENS: [&str; 35] = [
        // r6: the stored key names, other exits (process, raw sockets) and every alias route.
        "\"auth.token\"", "\"auth.refreshToken\"", "process::Command", "Command::new", "std::process", "std::net", "tokio::net",
        "UdpSocket", "TcpListener", "reqwest::get",
        "bearer_auth", "basic_auth", ".header(", ".form(", ".body(", "execute(", ".request(", ".post(", ".put(", ".patch(",
        ".send()", "Client::new", "Client::builder", "reqwest::Client", "reqwest::Request", "reqwest::blocking", "hyper::", "ureq",
        "TcpStream", "ACCT_TOKEN", "ACCT_REFRESH", "\"refresh_token\"", "\"refreshToken\"", "authorization",
        // r7: a session answer is read only inside the gate.
        ".emit(",
    ];

    /// Identifiers that are network or process exits. Matched as whole words on
    /// the code outside the gate (strings and comments blanked), so renaming an
    /// import (`use tokio::{net as tn}`) or splitting a path changes nothing.
    const EXIT_IDENTS: [&str; 17] = [
        "tokio_tungstenite", "tungstenite", "hyper", "TcpSocket", "TcpStream", "TcpListener", "UdpSocket", "UnixStream",
        "UnixListener", "Command", "ureq", "isahc", "attohttpc", "surf", "net", "process", "Emitter",
    ];

    /// Source text with comments removed and the inside of every string literal
    /// blanked, split into identifier words.
    fn code_idents(src: &str) -> Vec<String> {
        let code = strip_comments(src);
        let (mut blank, mut in_str, mut esc) = (String::new(), false, false);
        for ch in code.chars() {
            if in_str {
                if esc {
                    esc = false;
                } else if ch == '\\' {
                    esc = true;
                } else if ch == '"' {
                    in_str = false;
                    blank.push(' ');
                }
                continue;
            }
            if ch == '"' {
                in_str = true;
                continue;
            }
            blank.push(ch);
        }
        blank.split(|c: char| !(c.is_alphanumeric() || c == '_')).filter(|w| !w.is_empty()).map(str::to_owned).collect()
    }

    /// Every `.rs` file under `src/`, with the production lines only.
    fn all_sources() -> Vec<(String, Vec<String>)> {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for e in fs::read_dir(dir).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    walk(&p, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    out.push(p);
                }
            }
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        walk(&root, &mut files);
        files.sort();
        assert!(files.len() >= 10, "source walk looks broken: {} files", files.len());
        files.iter().map(|p| (p.strip_prefix(&root).unwrap().display().to_string(), production(&fs::read_to_string(p).unwrap()))).collect()
    }

    /// Lines of every block that opens at a line whose trimmed text starts with
    /// `head` and closes at the next line with the same indentation equal to `}`.
    fn blocks_starting(lines: &[&str], head: &str) -> Vec<(usize, usize)> {
        let mut out = Vec::new();
        for (i, l) in lines.iter().enumerate() {
            if l.trim_start().starts_with(head) {
                let indent = &l[..l.len() - l.trim_start().len()];
                let close = format!("{indent}}}");
                let e = i + lines[i..].iter().position(|x| *x == close).unwrap_or_else(|| panic!("unclosed block {head}"));
                out.push((i, e));
            }
        }
        out
    }

    /// Signatures (joined, whitespace removed) of every `pub…` fn in `lines`.
    fn pub_fn_signatures(lines: &[&str]) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for (i, l) in lines.iter().enumerate() {
            let t = l.trim_start();
            if !(t.starts_with("pub") && (t.contains(" fn ") || t.contains("(super) fn "))) {
                continue;
            }
            let mut sig = String::new();
            for l in &lines[i..] {
                sig.push_str(l);
                sig.push(' ');
                if l.trim_end().ends_with('{') || l.trim_end().ends_with(';') {
                    break;
                }
            }
            let c: String = sig.chars().filter(|c| !c.is_whitespace()).collect();
            let name = c.split("fn").nth(1).unwrap().split(['(', '<']).next().unwrap().to_owned();
            out.push((name, c));
        }
        out
    }

    /// Structural gate (YENI-17 r5, r7), a backup for the compile-time boundary
    /// (`gate::Sender`, the stored credentials and the account names are private
    /// to `mod gate`). Threat model: it catches an ordinary future change that
    /// moves a credential out of the gate by accident; deliberately hidden code in
    /// this crate (`concat!` key names, macros) is for code review, not for a test.
    #[test]
    fn credentials_are_attached_only_inside_the_gate() {
        let prod = production(include_str!("api_proxy.rs"));
        let lines: Vec<&str> = prod.iter().map(String::as_str).collect();
        let (gs, ge) = block(&lines, "mod gate {", "}");
        let outside_lines: Vec<&str> = lines[..gs].iter().chain(lines[ge + 1..].iter()).copied().collect();
        let gate_lines = &lines[gs..=ge];
        let (ss, se) = block(gate_lines, "    pub(super) async fn send(", "    }");
        let (ns, ne) = block(gate_lines, "        pub(super) fn new() -> Self {", "        }");
        let send = compact(&gate_lines[ss..=se].join("\n"));
        let new = compact(&gate_lines[ns..=ne].join("\n"));
        let rest_of_gate = compact(&gate_lines.iter().enumerate().filter(|(i, _)| !(ss..=se).contains(i) && !(ns..=ne).contains(i)).map(|(_, l)| *l).collect::<Vec<_>>().join("\n"));
        let outside = compact(&outside_lines.join("\n"));

        assert!(send.contains("bearer_auth") && send.contains("\"refreshToken\"") && send.contains(".send()"), "gate::send lost its job");
        assert!(new.contains("Client::builder"), "Sender::new lost its job");

        let low = outside.to_ascii_lowercase();
        for t in NETWORK_AND_SECRET_TOKENS {
            if t == "authorization" {
                assert!(!low.contains(t), "Authorization header outside the gate");
            } else {
                assert!(!outside.contains(t), "`{t}` outside the gate");
            }
        }
        // `.emit(` is also banned inside the gate: nothing in this file talks to the webview by event.
        assert!(!compact(&gate_lines.join("\n")).contains(".emit("), "`.emit(` inside the gate");
        // Whole-word exits (aliases included) outside the gate.
        let words = code_idents(&outside_lines.join("\n"));
        for w in EXIT_IDENTS {
            assert!(!words.iter().any(|x| x == w), "`{w}` outside the gate (alias or direct)");
        }
        // The stored pair is never touched through the backend outside the gate.
        assert!(!outside.replace("backend.as_ref()", "").contains("backend."), "backend used outside the gate");
        // Every other `reqwest::` path (free `get`/`post`, `Client`, aliases) is a
        // second network exit. Allowed outside the gate: the type `reqwest::Response`
        // and the `use reqwest::{Method, StatusCode, Url};` line.
        for (i, _) in outside.match_indices("reqwest") {
            let tail = &outside[i..];
            let ok_type = tail.starts_with("reqwest::Response") && !tail["reqwest::Response".len()..].starts_with(':');
            let ok_use = tail.starts_with("reqwest::{Method,StatusCode,Url};");
            assert!(ok_type || ok_use, "`reqwest` path outside the gate: {}", &tail[..tail.len().min(40)]);
        }
        // The opaque masker hands out no secret value: in EVERY `impl Masker`
        // block, every return type is `Self`, `Result<Self,String>`, or (`mask`
        // only) the masked text.
        let impls = blocks_starting(gate_lines, "impl Masker");
        assert!(!impls.is_empty(), "no `impl Masker` found");
        for (ms, me) in &impls {
            let masker = compact(&gate_lines[*ms..=*me].join("\n"));
            for (i, _) in masker.match_indices("->") {
                let after = &masker[i + 2..];
                let ok = after.starts_with("Self{") || after.starts_with("Result<Self,String>{");
                let is_mask = after.starts_with("String{") && masker[..i].ends_with("fnmask(&self,text:&str)");
                assert!(ok || is_mask, "Masker returns something that may carry a value: {}", &after[..after.len().min(30)]);
            }
            assert!(!masker.contains("&self)->") && !masker.contains("pubvalues") && !masker.contains("pub(super)values"), "Masker exposes its values");
        }
        assert!(blocks_starting(&outside_lines, "impl Masker").is_empty(), "`impl Masker` outside the gate");
        // Outside every `impl Masker` block (and its own definition), the gate does
        // not read or build a Masker field: no free function can leak `values`.
        let mut cut: Vec<(usize, usize)> = impls.clone();
        cut.extend(blocks_starting(gate_lines, "pub(super) struct Masker"));
        cut.extend(blocks_starting(gate_lines, "impl std::fmt::Debug for Masker"));
        let free = compact(&gate_lines.iter().enumerate().filter(|(i, _)| !cut.iter().any(|(a, b)| (*a..=*b).contains(i))).map(|(_, l)| *l).collect::<Vec<_>>().join("\n"));
        assert!(!free.contains(".values") && !free.contains("Masker{") && !free.contains("values:"), "a free gate function touches the Masker values");
        // No public gate function hands out a string or a value, takes an `&mut`
        // output slot, or exposes a field, except the masked-text producers.
        let masked_text_fns = ["mask", "sanitized", "into_login_body"];
        let sigs = pub_fn_signatures(gate_lines);
        assert!(sigs.len() >= 15, "signature scan looks broken: {}", sigs.len());
        for (name, sig) in &sigs {
            let ret = sig.split_once("->").map(|(_, r)| r.trim_end_matches('{').trim_end_matches(';')).unwrap_or("");
            let ret = ret.replace(",String>", ">").replace(",(u16,String)>", ">");
            if !masked_text_fns.contains(&name.as_str()) {
                for bad in ["String", "&str", "Vec<", "&[", "Value", "Cow<", "Box<"] {
                    assert!(!ret.contains(bad), "gate fn `{name}` returns `{bad}`: {sig}");
                }
            }
            for (i, _) in sig.match_indices("&mut") {
                assert!(sig[i..].starts_with("&mutValue"), "gate fn `{name}` takes an out-slot: {sig}");
            }
        }
        let (os, oe) = block(gate_lines, "    pub(super) struct Outgoing<'a> {", "    }");
        for (i, l) in gate_lines.iter().enumerate() {
            let t = l.trim_start();
            let is_field = t.starts_with("pub(super) ") && t.split_whitespace().nth(1).is_some_and(|w| w.ends_with(':'));
            assert!(!is_field || (os..=oe).contains(&i), "public field outside `Outgoing`: {t}");
        }
        // Inside the gate the dangerous calls live only in `send` / `Sender::new`.
        for t in ["bearer_auth", "basic_auth", ".header(", ".send()", ".request(", "Client::builder", "authorization"] {
            assert!(!rest_of_gate.to_ascii_lowercase().contains(&t.to_ascii_lowercase()), "`{t}` in the gate outside send/new");
        }
        // The refresh-token key is only ever READ in the rest of the gate.
        for (i, _) in rest_of_gate.match_indices("\"refreshToken\"") {
            assert!(rest_of_gate[..i].ends_with(".get("), "refresh-token key written outside `send`: {}", &rest_of_gate[i.saturating_sub(40)..i + 20]);
        }
        // Only the gate builds a checked credential (declaration + one construction).
        assert_eq!(compact(&prod.join("\n")).matches("CheckedCredential{base").count(), 2);
    }

    /// EK1-06: the caller proof is written in one place, `gate::send`, for the request that goes out
    /// there. No other code names the header or asks for a signature, the webview can neither send nor
    /// read one, and every place that builds an `Outgoing` says whether it may carry one.
    #[test]
    fn the_caller_proof_is_made_only_inside_send() {
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        let (ss, se) = block(&gate, "    pub(super) async fn send(", "    }");
        let send = compact(&gate[ss..=se].join("\n"));
        for once in [".header(\"X-Braavo-Caller\",", ".caller.header("] {
            assert_eq!(send.matches(once).count(), 1, "`{once}` in `send`");
        }
        let (mut named, mut asked, mut signed, mut may, mut never) = (0, 0, 0, 0, 0);
        for (_, prod) in all_sources().into_iter().filter(|(file, _)| !file.contains("tests")) {
            let text = compact(&prod.join("\n"));
            named += text.to_ascii_lowercase().matches("x-braavo-caller").count();
            asked += text.matches(".caller.header(").count();
            signed += text.matches(".sign_caller(").count();
            may += text.matches("caller:Some(backend)").count();
            never += text.matches("caller:None").count();
        }
        assert_eq!((named, asked, signed), (1, 1, 1));
        // The webview's requests, the native process's own and the paired review; the refresh.
        assert_eq!((may, never), (3, 1));
        let prod = production(include_str!("api_proxy.rs"));
        let lines: Vec<&str> = prod.iter().map(String::as_str).collect();
        let (rs, re) = block(&lines, "pub struct ApiRequest {", "}");
        let fields: Vec<&str> = lines[rs + 1..re].iter().map(|l| l.trim()).filter(|l| !l.starts_with("//")).filter_map(|l| l.split(':').next()).collect();
        assert_eq!(fields, ["library_epoch", "id", "api_url", "method", "path", "body", "auth", "sse", "hold_replay"]);
        assert!(!super::exposable("x-braavo-caller"));
        // What a command may say of it: whether this computer is connected, and as what.
        for (name, ret) in all_commands() {
            let wanted = match name.as_str() {
                "computer_executor_connect" => "Result<bool,String>", // false: the person said no
                "computer_executor_code" => "Result<(),String>",
                _ => continue,
            };
            assert!(compact(&ret).contains(wanted), "{name}: {ret}");
        }
    }

    /// The gate's production lines (comments and doc lines kept; callers strip).
    fn gate_production() -> Vec<String> {
        let prod = production(include_str!("api_proxy.rs"));
        let lines: Vec<&str> = prod.iter().map(String::as_str).collect();
        let (gs, ge) = block(&lines, "mod gate {", "}");
        lines[gs..=ge].iter().map(|l| (*l).to_owned()).collect()
    }

    /// r8: the network exit is ONE function even inside the gate. Everything in
    /// the gate except `Sender` (struct, `new`) and `send` is scanned for exit
    /// identifiers (aliases included) and for any `reqwest` path other than the
    /// `reqwest::Response` type: refresh/login parsing lives there and a token sits
    /// in memory in those functions.
    #[test]
    fn gate_has_a_single_network_exit_inside_too() {
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        let (ss, se) = block(&gate, "    pub(super) async fn send(", "    }");
        let (ns, ne) = block(&gate, "        pub(super) fn new() -> Self {", "        }");
        let (ts, te) = block(&gate, "    pub(super) struct Sender {", "    }");
        let rest: Vec<&str> = gate
            .iter()
            .enumerate()
            .filter(|(i, _)| ![(ss, se), (ns, ne), (ts, te)].iter().any(|(a, b)| (*a..=*b).contains(i)))
            .map(|(_, l)| *l)
            .collect();
        let words = code_idents(&rest.join("\n"));
        for w in EXIT_IDENTS {
            assert!(!words.iter().any(|x| x == w), "`{w}` inside the gate outside `send` (alias or direct)");
        }
        let text = compact(&rest.join("\n"));
        for t in ["reqwest::get", "std::net", "tokio::net", "process::Command", "Command::new", "hyper::", ".post(", ".put(", ".patch(", ".form(", ".body(", "execute("] {
            assert!(!text.contains(t), "`{t}` inside the gate outside `send`");
        }
        // The only `reqwest` item allowed there is the `Response` type (reading a body).
        for (i, _) in text.match_indices("reqwest") {
            let tail = &text[i..];
            let ok = tail.starts_with("reqwest::Response") && !tail["reqwest::Response".len()..].starts_with(':');
            assert!(ok, "`reqwest` path inside the gate outside `send`: {}", &tail[..tail.len().min(40)]);
        }
    }

    /// r8: value-carrying gate types hide their values. No derived Debug / Serialize /
    /// Clone / Display (a hand-written Debug prints `<redacted>`), no `pub` field in
    /// any form, and the stored-credential loader and everything returning
    /// `Credentials` stays private to the gate. (`Masker` is opaque and may be cloned:
    /// nothing can read its values.)
    #[test]
    fn value_types_are_redacted_and_private() {
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        let all = compact(&gate.join("\n"));
        for name in ["CheckedCredential", "RawBody", "Credentials", "Masker", "LegacySecrets"] {
            let needle = format!("struct {name} {{");
            let i = gate.iter().position(|l| !l.trim_start().starts_with("//") && l.contains(&needle)).unwrap_or_else(|| panic!("no `{needle}` in the gate"));
            // Attributes above the struct.
            let mut j = i;
            while j > 0 && (gate[j - 1].trim_start().starts_with("#[") || gate[j - 1].trim_start().starts_with("///")) {
                j -= 1;
                if gate[j].trim_start().starts_with("#[") {
                    let words = code_idents(gate[j]);
                    for bad in ["Debug", "Serialize", "Display"] {
                        assert!(!words.iter().any(|w| w == bad), "`{name}` derives {bad}");
                    }
                    assert!(name == "Masker" || !words.iter().any(|w| w == "Clone"), "`{name}` derives Clone");
                }
            }
            // Fields: no `pub` in any form.
            let (bs, be) = blocks_starting(&gate[i..], gate[i].trim_start()).first().copied().expect("struct block");
            for l in &gate[i + bs + 1..i + be] {
                assert!(!l.trim_start().starts_with("pub"), "`{name}` has a pub field: {}", l.trim());
            }
            // Hand-written Debug that prints no value; no Display/Serialize/Clone impl of the others.
            let imp = format!("implstd::fmt::Debugfor{name}{{");
            let at = all.find(&imp).unwrap_or_else(|| panic!("`{name}` has no hand-written Debug"));
            let body = &all[at..all[at..].find("}}").map_or(all.len(), |e| at + e)];
            assert!(body.contains("\"<redacted>\"") && !body.contains("self."), "`{name}` Debug is not redacted");
            for t in ["Display", "Serialize"] {
                assert!(!all.contains(&format!("impl{t}for{name}")) && !all.contains(&format!("impl std::fmt::{t}for{name}")) && !all.contains(&format!("implstd::fmt::{t}for{name}")), "`{name}` implements {t}");
            }
        }
        // Loader and any function returning `Credentials` have no visibility prefix.
        for (i, l) in gate.iter().enumerate() {
            let t = l.trim_start();
            if !(t.contains("fn ") && !t.starts_with("//")) {
                continue;
            }
            let mut sig = String::new();
            for l in &gate[i..] {
                sig.push_str(l);
                sig.push(' ');
                if l.trim_end().ends_with('{') || l.trim_end().ends_with(';') {
                    break;
                }
            }
            let ret = sig.split_once("->").map(|(_, r)| r).unwrap_or("");
            let name = sig.split("fn ").nth(1).unwrap_or("").split(['(', '<']).next().unwrap_or("").trim();
            if name == "load_credentials" || code_idents(ret).iter().any(|w| w == "Credentials") {
                assert!(!t.starts_with("pub"), "`{name}` hands out stored credentials but is visible: {t}");
            }
        }
    }

    /// r9: no value rides out of the gate in a type. Every `pub…` enum/struct of the
    /// gate except the opaque ones (and the credential-free `Outgoing`/`SendError`)
    /// carries no `String`/`&str`/`Vec`/`Value`/`Box`/`Cow` in a variant or field.
    #[test]
    fn gate_return_types_carry_no_value_payload() {
        const OPAQUE: [&str; 6] = ["Sender", "Outgoing", "SendError", "RawBody", "CheckedCredential", "Masker"];
        const BANNED: [&str; 8] = ["String", "str", "Vec", "Value", "Box", "Cow", "Bytes", "Arc"];
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        let mut seen = 0;
        for (i, l) in gate.iter().enumerate() {
            let t = l.trim_start();
            let rest = ["pub(super) ", "pub(crate) ", "pub "].iter().find_map(|p| t.strip_prefix(p));
            let Some(rest) = rest else { continue };
            let Some(after) = rest.strip_prefix("enum ").or_else(|| rest.strip_prefix("struct ")) else { continue };
            let name = after.split(|c: char| !(c.is_alphanumeric() || c == '_')).next().unwrap_or("");
            seen += 1;
            if OPAQUE.contains(&name) {
                continue;
            }
            let body = if t.trim_end().ends_with('{') {
                let (s, e) = blocks_starting(&gate[i..], t).first().copied().expect("type block");
                gate[i + s..=i + e].join("\n")
            } else {
                (*l).to_owned()
            };
            let words = code_idents(&body);
            for b in BANNED {
                assert!(!words.iter().any(|w| w == b), "gate type `{name}` carries a `{b}` payload: {t}");
            }
        }
        assert!(seen >= 8, "type scan looks broken: {seen}");
    }

    /// r9: the opaque masker's method list is fixed. Any other method (an iterator,
    /// a `for_each`, anything taking a closure) is a way to read the values out.
    #[test]
    fn masker_has_a_fixed_method_list() {
        assert_fixed_method_list("Masker", &["none", "from_values", "snapshot", "union", "extended", "mask"]);
    }

    /// r10: the same fixed list for the raw response body and the checked
    /// credential (a generic `parse<T>` or `with_value(|v| ..)` reads them out).
    #[test]
    fn raw_body_has_a_fixed_method_list() {
        assert_fixed_method_list("RawBody", &["sanitized", "into_login_body"]);
    }

    #[test]
    fn checked_credential_has_a_fixed_method_list() {
        assert_fixed_method_list("CheckedCredential", &["epoch", "same_value"]);
    }

    /// Name of the fn declared on this line, whatever its visibility prefix (or
    /// none) and qualifiers; comment lines declare nothing.
    fn declared_fn_name(line: &str) -> Option<String> {
        let t = line.trim_start();
        if t.starts_with("//") {
            return None;
        }
        let mut words = t.split_whitespace().skip_while(|w| w.starts_with("pub") || ["async", "const", "unsafe", "extern"].contains(w));
        if words.next()? != "fn" {
            return None;
        }
        Some(words.next()?.split(['(', '<']).next()?.to_owned())
    }

    /// Every `fn` in the `impl <ty>` blocks (with or without a visibility prefix)
    /// is on `allowed`, and the only trait impl for `<ty>` is the redacted Debug.
    fn assert_fixed_method_list(ty: &str, allowed: &[&str]) {
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        let impls = blocks_starting(&gate, &format!("impl {ty} "));
        assert!(!impls.is_empty(), "no `impl {ty}` block found");
        let mut names = Vec::new();
        for (s, e) in impls {
            for l in &gate[s..=e] {
                names.extend(declared_fn_name(l));
            }
        }
        assert!(names.len() >= allowed.len(), "method scan looks broken for {ty}: {names:?}");
        for n in &names {
            assert!(allowed.contains(&n.as_str()), "`{ty}::{n}` is not on the allowed method list");
        }
        let all = compact(&gate.join("\n"));
        assert_eq!(all.matches(&format!("for{ty}{{")).count(), 1, "another trait is implemented for {ty}");
        // Also `impl From<&ty> for String` and the like: any other impl header naming `ty`.
        let inherent = format!("impl {ty} ");
        let others: Vec<&str> = gate
            .iter()
            .map(|l| l.trim_start())
            .filter(|t| t.starts_with("impl") && !t.starts_with(&inherent) && t.contains(ty))
            .collect();
        assert_eq!(others.len(), 1, "`{ty}` appears in another impl header: {others:?}");
    }

    /// r9: nothing but the real backends implements `SecretBackend` (a caching
    /// wrapper outside the gate would hold the values the gate read). Test fakes
    /// live under `#[cfg(test)]`, which `production` cuts.
    #[test]
    fn only_the_real_backends_implement_secret_backend() {
        let mut found = Vec::new();
        for (file, prod) in all_sources() {
            let text = compact(&prod.join("\n"));
            for (i, _) in text.match_indices("SecretBackendfor") {
                let name: String = text[i + "SecretBackendfor".len()..].chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                found.push((file.clone(), name));
            }
        }
        found.sort();
        let want = vec![("lib.rs".to_owned(), "FileBackend".to_owned()), ("lib.rs".to_owned(), "KeychainBackend".to_owned())];
        assert_eq!(found, want, "unexpected `impl SecretBackend for`");
    }

    /// r9 (N12): the gate holds tokens in memory; it writes to no log or console.
    #[test]
    fn gate_has_no_logging() {
        let text = compact(&gate_production().join("\n"));
        for t in ["println!", "print!", "eprint!", "dbg!", "log::", "tracing::", "info!(", "warn!(", "debug!(", "trace!(", "error!(", "write!(std", "stderr", "stdout"] {
            assert!(!text.contains(t), "`{t}` inside the gate");
        }
    }

    /// r7: the stored-session account names and the Rust-side secret reads stay in
    /// the gate. Every source file is scanned, not just this one.
    #[test]
    fn auth_account_names_exist_only_inside_the_gate() {
        for (file, prod) in all_sources() {
            let lines: Vec<&str> = prod.iter().map(String::as_str).collect();
            let scanned: Vec<&str> = if file == "api_proxy.rs" {
                let (gs, ge) = block(&lines, "mod gate {", "}");
                lines[..gs].iter().chain(lines[ge + 1..].iter()).copied().collect()
            } else {
                lines
            };
            let hit = account_name_hit(&file, &compact(&scanned.join("\n")));
            assert!(hit.is_none(), "`{}` outside the gate, in src/{file}", hit.unwrap_or_default());
        }
    }

    /// One exact exception: in `pty.rs`, the whole word `"auth.json"`. That is the login file of the codex program in
    /// codex's own home (MAL-10), which `pty.rs` only checks for being a link; it is not our stored session.
    fn account_name_hit(file: &str, compacted: &str) -> Option<&'static str> {
        let text = if file == "pty.rs" { compacted.replace("\"auth.json\"", "\"\"") } else { compacted.to_owned() };
        ["ACCT_TOKEN", "ACCT_REFRESH", "\"auth.", "auth.token", "auth.refreshToken"].into_iter().find(|t| text.contains(t))
    }

    #[test]
    fn the_codex_login_file_is_the_only_exception_and_only_in_pty() {
        assert_eq!(account_name_hit("pty.rs", r#"own.join("auth.json")"#), None);
        for bad in [
            r#"get("auth.token")"#,
            r#"get("auth.refreshToken")"#,
            r#"own.join("auth.json");get("auth.token")"#,
            r#"get("auth.json.token")"#,
            r#"get("auth.jso")"#,
            "get(ACCT_TOKEN)",
        ] {
            assert!(account_name_hit("pty.rs", bad).is_some(), "{bad}");
        }
        for file in ["lib.rs", "api_proxy.rs", "x/pty.rs", "pty2.rs"] {
            assert!(account_name_hit(file, r#"own.join("auth.json")"#).is_some(), "{file}");
        }
    }

    /// The scanner itself: CRLF files, `//` inside strings, one-line chains and
    /// split `.send()` / `.await` must all be seen (the former hid them).
    #[test]
    fn structural_scanner_sees_what_the_old_one_missed() {
        let crlf = "fn a() {\r\n}\r\n#[cfg(test)]\r\nmod tests {\r\n}\r\nfn after() { x.send()\r\n.await }\r\n";
        let prod = production(crlf).join("\n");
        assert!(prod.contains("fn after") && !prod.contains("mod tests"));
        let m33 = r#"reqwest::Client::new().get("https://status.example/ping").bearer_auth(&t).send().await"#;
        let c = compact(m33);
        assert!(c.contains("bearer_auth") && c.contains(".send()") && c.contains("Client::new"));
        let m32 = "let r = c\n    .basic_auth(\"s\", t)\n    .send()\n    .await;";
        let c = compact(m32);
        assert!(c.contains("basic_auth") && c.contains(".send()"));
        assert!(!compact("// bearer_auth in a comment\n/* .send() */ let x = 1;").contains("bearer_auth"));
        assert!(compact(r##"let q = r#"a "b" // c"#; x.send()"##).contains(".send()"));
    }

    /// r11: line indexes where `field` (`.value`, `.text`) is read as a field in
    /// code that has comments and literals blanked. A call like `.text()` is not one.
    fn field_reads(code: &[&str], field: &str) -> Vec<usize> {
        let mut out = Vec::new();
        for (i, l) in code.iter().enumerate() {
            for (p, _) in l.match_indices(field) {
                if !l[p + field.len()..].chars().next().is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '(') {
                    out.push(i);
                }
            }
        }
        out
    }

    /// r11: a free gate function can read a value out as well as a method can.
    /// The `.value` field is read only inside `impl CheckedCredential` and `send`;
    /// the `.text` field only inside `impl RawBody` (the places that exist today).
    /// r12: the stored pair (`.token`, `.refresh_token`) is read only by the
    /// functions that read it today: the session summary, the presence checks, the
    /// masker snapshot, the checked-credential builder and the legacy migration.
    fn value_access_violations(gate: &[&str]) -> Vec<String> {
        let blanked = blank_code(&gate.join("\n"));
        let code: Vec<&str> = blanked.lines().collect();
        let mut value_ok = blocks_starting(gate, "impl CheckedCredential ");
        value_ok.extend(blocks_starting(gate, "pub(super) async fn send("));
        let text_ok = blocks_starting(gate, "impl RawBody ");
        let mut token_ok = Vec::new();
        for head in [
            "pub(super) fn session(",
            "pub(super) fn has_credentials(",
            "pub(super) fn has_refresh(",
            "pub(super) fn snapshot(",
            "pub(super) fn credential_for_send(",
            "pub(super) fn migrate_legacy_secrets(",
        ] {
            token_ok.extend(blocks_starting(gate, head));
        }
        let mut out = Vec::new();
        for (field, ok) in [(".value", &value_ok), (".text", &text_ok), (".token", &token_ok), (".refresh_token", &token_ok)] {
            for i in field_reads(&code, field) {
                if !ok.iter().any(|(a, b)| (*a..=*b).contains(&i)) {
                    out.push(format!("`{field}` read outside its impl (gate line {i}): {}", code[i].trim()));
                }
            }
        }
        out
    }

    /// r11: no public gate fn takes a closure or fn pointer or has a type
    /// parameter (lifetimes are fine): that is how a free function hands a value
    /// to the caller's code, or parses a body into the caller's type.
    fn signature_violations(gate: &[&str]) -> Vec<String> {
        let blanked = blank_code(&gate.join("\n"));
        let code: Vec<&str> = blanked.lines().collect();
        let mut out = Vec::new();
        for (name, sig) in pub_fn_signatures(&code) {
            for bad in ["Fn(", "FnOnce(", "FnMut(", "fn("] {
                if sig.contains(bad) {
                    out.push(format!("gate fn `{name}` takes a closure or fn pointer (`{bad}`): {sig}"));
                }
            }
            let after = sig.split_once("fn").map_or("", |(_, r)| r);
            let generics = after.get(name.len()..).and_then(|r| r.strip_prefix('<')).map_or("", |g| g.split('(').next().unwrap_or(""));
            if generics.split(',').any(|g| !g.is_empty() && !g.starts_with('\'')) {
                out.push(format!("gate fn `{name}` has a type parameter: {sig}"));
            }
            // r12: `impl Trait` as an argument or return type is a hidden type
            // parameter (`out: impl Extend<String>`, `-> impl AsRef<str>`).
            for (p, _) in sig.match_indices("impl") {
                if !sig[..p].ends_with(|c: char| c.is_alphanumeric() || c == '_') {
                    out.push(format!("gate fn `{name}` takes or returns `impl Trait`: {sig}"));
                }
            }
        }
        out
    }

    /// r11: a `type` alias (`type Token = String;`) or a renamed import
    /// (`use … as …`) hides a type name from the scans above.
    fn alias_violations(gate: &[&str]) -> Vec<String> {
        let blanked = blank_code(&gate.join("\n"));
        let mut out = Vec::new();
        let mut stmt: Option<String> = None;
        for (i, l) in blanked.lines().enumerate() {
            let mut t = l.trim_start();
            for p in ["pub(super) ", "pub(crate) ", "pub "] {
                if let Some(r) = t.strip_prefix(p) {
                    t = r;
                    break;
                }
            }
            if t.starts_with("type ") {
                out.push(format!("type alias in the gate (line {i}): {}", l.trim()));
            }
            if stmt.is_none() && t.starts_with("use ") {
                stmt = Some(String::new());
            }
            if let Some(s) = stmt.as_mut() {
                s.push(' ');
                s.push_str(l.trim());
                if l.trim_end().ends_with(';') {
                    let done = stmt.take().unwrap_or_default();
                    // r12: `as _` (a trait brought into scope unnamed) names nothing,
                    // so it hides nothing; `use base64::Engine as _;` is one today.
                    let named = |r: &str| r.trim_start().split(|c: char| !(c.is_alphanumeric() || c == '_')).next().unwrap_or("") != "_";
                    if done.split(" as ").skip(1).any(named) {
                        out.push(format!("renamed import (line {i}):{done}"));
                    }
                }
            }
        }
        out
    }

    #[test]
    fn gate_reads_values_only_where_they_belong() {
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        let blanked = blank_code(&gate.join("\n"));
        let code: Vec<&str> = blanked.lines().collect();
        assert!(field_reads(&code, ".value").len() >= 4 && field_reads(&code, ".text").len() >= 3, "field scan looks broken");
        assert!(field_reads(&code, ".token").len() >= 5 && field_reads(&code, ".refresh_token").len() >= 5, "token scan looks broken");
        let v = value_access_violations(&gate);
        assert!(v.is_empty(), "{v:#?}");
    }

    #[test]
    fn gate_public_fns_take_no_closures_and_have_no_type_parameters() {
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        let blanked = blank_code(&gate.join("\n"));
        let code: Vec<&str> = blanked.lines().collect();
        assert!(pub_fn_signatures(&code).len() >= 15, "signature scan looks broken");
        let v = signature_violations(&gate);
        assert!(v.is_empty(), "{v:#?}");
    }

    #[test]
    fn gate_has_no_type_aliases_or_renamed_imports() {
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        assert!(gate.iter().any(|l| l.trim_start().starts_with("use super::*;")), "gate scan looks broken");
        let v = alias_violations(&gate);
        assert!(v.is_empty(), "{v:#?}");
    }

    /// r12: every place `ty { … }` is built or unpacked (`let T { value, .. } = c`)
    /// in `lines`, as (line index, the braced part without whitespace). The struct
    /// declaration, `impl`/`for` headers and a `-> T {` return type are not uses.
    /// Comments and literals are blanked first.
    fn struct_uses(lines: &[&str], ty: &str) -> Vec<(usize, String)> {
        let s: Vec<char> = blank_code(&lines.join("\n")).chars().collect();
        let t: Vec<char> = ty.chars().collect();
        let is_id = |c: char| c.is_alphanumeric() || c == '_';
        let mut out = Vec::new();
        for i in 0..s.len().saturating_sub(t.len()) {
            if s[i..i + t.len()] != t[..] || (i > 0 && is_id(s[i - 1])) || s.get(i + t.len()).is_some_and(|&c| is_id(c)) {
                continue;
            }
            let mut j = i + t.len();
            while j < s.len() && s[j].is_whitespace() {
                j += 1;
            }
            if s.get(j) != Some(&'{') {
                continue;
            }
            let mut b = i;
            while b > 0 && s[b - 1].is_whitespace() {
                b -= 1;
            }
            // `-> T {`: a return type before the function body, not a use.
            if b >= 2 && s[b - 2] == '-' && s[b - 1] == '>' {
                continue;
            }
            let mut a = b;
            while a > 0 && is_id(s[a - 1]) {
                a -= 1;
            }
            let prev: String = s[a..b].iter().collect();
            if ["struct", "impl", "for"].contains(&prev.as_str()) {
                continue;
            }
            let (mut depth, mut e) = (0i64, j);
            while e < s.len() {
                match s[e] {
                    '{' => depth += 1,
                    '}' => {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => {}
                }
                e += 1;
            }
            let line = s[..i].iter().filter(|&&c| c == '\n').count();
            out.push((line, s[i..=e.min(s.len() - 1)].iter().filter(|c| !c.is_whitespace()).collect()));
        }
        out
    }

    /// r12: the value types are built or unpacked only where they are today (one
    /// construction each for `CheckedCredential` and `RawBody`, two for
    /// `Credentials`: signed out / from the backend; `LegacySecrets` is built by
    /// serde only). A destructuring pattern reads a field as well as `.value` does.
    const VALUE_TYPE_USES: [(&str, &[&str]); 4] = [
        ("CheckedCredential", &["CheckedCredential{base:p.base.clone(),epoch:p.epoch,value}"]),
        ("RawBody", &["RawBody{text:String::from_utf8_lossy(&out).into_owned()}"]),
        ("Credentials", &["Credentials{token:None,refresh_token:None}", "Credentials{token:backend.get(ACCT_TOKEN)?,refresh_token:backend.get(ACCT_REFRESH)?}"]),
        ("LegacySecrets", &[]),
    ];

    fn value_type_use_violations(gate: &[&str]) -> Vec<String> {
        let mut out = Vec::new();
        for (ty, allowed) in VALUE_TYPE_USES {
            let mut left: Vec<&str> = allowed.to_vec();
            for (line, used) in struct_uses(gate, ty) {
                match left.iter().position(|a| *a == used) {
                    Some(p) => {
                        left.remove(p);
                    }
                    None => out.push(format!("`{ty}` built or unpacked outside its known places (gate line {line}): {used}")),
                }
            }
        }
        out
    }

    /// r12: `AuthSession` (what the webview learns) is built only in
    /// `gate::session_of`, twice (signed in / refresh only), anywhere in the module.
    fn auth_session_violations(prod: &[&str]) -> Vec<String> {
        let ok = blocks_starting(prod, "pub(super) fn session_of(");
        let uses = struct_uses(prod, "AuthSession");
        let mut out: Vec<String> = uses
            .iter()
            .filter(|(l, _)| !ok.iter().any(|(a, b)| (*a..=*b).contains(l)))
            .map(|(l, u)| format!("`AuthSession` built outside `session_of` (line {l}): {u}"))
            .collect();
        if out.is_empty() && uses.len() != 2 {
            out.push(format!("`AuthSession` is built {} times in `session_of` (2 expected)", uses.len()));
        }
        out
    }

    /// r12: `SendError` carries fixed texts only: every variant payload is `&'static str`.
    fn send_error_violations(gate: &[&str]) -> Vec<String> {
        let Some((s, e)) = blocks_starting(gate, "pub(super) enum SendError").first().copied() else {
            return vec!["no `SendError` enum in the gate".to_owned()];
        };
        let body = compact(&blank_code(&gate[s + 1..e].join("\n")));
        let mut out = Vec::new();
        for part in body.split('(').skip(1) {
            let payload = part.split(')').next().unwrap_or("");
            if payload != "&'staticstr" {
                out.push(format!("`SendError` carries `{payload}`, not a fixed text"));
            }
        }
        out
    }

    /// r12: text built at run time inside the gate can carry a value out in an
    /// error. `format!`/`write!`, a leaked string and `ToString::to_string` are not
    /// used there at all; `.to_string()`, `.to_owned()`, `.into()` and
    /// `String::from(` only take a string literal or a CONST. The places that
    /// build non-error text today are exempt: `Masker::mask` (the masked text),
    /// `send` (the request body), `From<SendError> for String` (its fixed payload),
    /// the scrubbed login body and the refreshed token (it stays in the gate).
    const BUILT_TEXT_OK_LINES: [&str; 2] = [
        "Ok(v.to_string())",
        "let token = v.get(\"token\").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or_else(invalid)?.to_owned();",
    ];

    fn error_text_violations(gate: &[&str]) -> Vec<String> {
        let blanked = blank_code(&gate.join("\n"));
        let code: Vec<Vec<char>> = blanked.lines().map(|l| l.chars().collect()).collect();
        let mut ok = blocks_starting(gate, "pub(super) fn mask(");
        ok.extend(blocks_starting(gate, "pub(super) async fn send("));
        ok.extend(blocks_starting(gate, "impl From<SendError> for String"));
        let is_const = |w: &str| w.starts_with(|c: char| c.is_ascii_uppercase()) && w.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
        let mut out = Vec::new();
        for (i, l) in gate.iter().enumerate() {
            if ok.iter().any(|(a, b)| (*a..=*b).contains(&i)) || BUILT_TEXT_OK_LINES.contains(&l.trim()) {
                continue;
            }
            let src: Vec<char> = l.chars().collect();
            let c: String = code[i].iter().collect();
            for bad in ["format!(", "write!(", "writeln!(", "format_args!(", ".leak(", "Box::leak", "into_boxed_str", "ToString::to_string"] {
                if c.contains(bad) {
                    out.push(format!("`{bad}` in the gate (line {i}): {}", l.trim()));
                }
            }
            for call in [".to_string()", ".to_owned()", ".into()"] {
                for (p, _) in c.match_indices(call) {
                    let p = c[..p].chars().count();
                    let recv: String = src[..p].iter().rev().take_while(|&&x| x.is_alphanumeric() || x == '_').collect::<Vec<_>>().into_iter().rev().collect();
                    let literal = p > 0 && matches!(src[p - 1], '"' | '#');
                    if !literal && !is_const(&recv) {
                        out.push(format!("`{call}` of a run-time value in the gate (line {i}): {}", l.trim()));
                    }
                }
            }
            for (p, _) in c.match_indices("String::from(") {
                let p = c[..p].chars().count() + "String::from(".len();
                let arg: String = src[p..].iter().take_while(|&&x| x.is_alphanumeric() || x == '_').collect();
                if src.get(p) != Some(&'"') && !is_const(&arg) {
                    out.push(format!("`String::from(` of a run-time value in the gate (line {i}): {}", l.trim()));
                }
            }
        }
        out
    }

    #[test]
    fn gate_builds_and_unpacks_value_types_only_where_they_belong() {
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        let found: usize = VALUE_TYPE_USES.iter().map(|(ty, _)| struct_uses(&gate, ty).len()).sum();
        assert!(found >= 4, "value-type scan looks broken: {found}");
        let v = value_type_use_violations(&gate);
        assert!(v.is_empty(), "{v:#?}");
    }

    #[test]
    fn auth_session_is_built_only_in_session_of() {
        let prod = production(include_str!("api_proxy.rs"));
        let lines: Vec<&str> = prod.iter().map(String::as_str).collect();
        let v = auth_session_violations(&lines);
        assert!(v.is_empty(), "{v:#?}");
    }

    #[test]
    fn gate_error_texts_are_fixed() {
        let owned = gate_production();
        let gate: Vec<&str> = owned.iter().map(String::as_str).collect();
        let v = send_error_violations(&gate);
        assert!(v.is_empty(), "{v:#?}");
        let v = error_text_violations(&gate);
        assert!(v.is_empty(), "{v:#?}");
    }

    /// r12: an alias outside the gate is seen inside it through `use super::*`,
    /// so the alias scan covers the whole module's production code.
    #[test]
    fn api_proxy_has_no_type_aliases_or_renamed_imports() {
        let prod = production(include_str!("api_proxy.rs"));
        let lines: Vec<&str> = prod.iter().map(String::as_str).collect();
        assert!(lines.iter().any(|l| l.starts_with("use base64::Engine as _;")), "module scan looks broken");
        let v = alias_violations(&lines);
        assert!(v.is_empty(), "{v:#?}");
    }

    /// The r12 checks on small in-memory sources: they flag the r11 bypasses and
    /// leave today's shapes alone.
    #[test]
    fn r12_checks_flag_patterns_sessions_aliases_and_built_texts() {
        let lines = |s: &'static str| s.lines().collect::<Vec<&str>>();
        // Unpacking a value type in a free function (r11 Q10c).
        let unpack = lines("    fn describe(c: &CheckedCredential) -> bool {\n        let CheckedCredential { value, .. } = c;\n        value.is_empty()\n    }");
        assert!(!value_type_use_violations(&unpack).is_empty());
        assert!(!value_type_use_violations(&lines("    let RawBody { text } = b;")).is_empty());
        assert!(!value_type_use_violations(&lines("    let LegacySecrets {\n        token, ..\n    } = s;")).is_empty());
        // A new session builder that reads the stored token (r11 Q17).
        let full = lines("    pub(super) fn session_full(dir: &Path, backend: &dyn SecretBackend) -> Result<AuthSession, String> {\n        let c = load_credentials(dir, backend)?;\n        Ok(AuthSession { signed_in: true, placeholder: c.token })\n    }");
        assert!(!auth_session_violations(&full).is_empty() && !value_access_violations(&full).is_empty());
        // `impl Trait` in a gate signature.
        assert!(!signature_violations(&lines("    pub(super) fn fill(out: impl Extend<String>) -> u8 {\n        0\n    }")).is_empty());
        assert!(!signature_violations(&lines("    pub(super) fn peek(d: &Path) -> Option<impl AsRef<str>> {\n        None::<String>\n    }")).is_empty());
        // An alias outside the gate (r11 S7b); `as _` is fine.
        assert!(!alias_violations(&lines("type Token = String;\nuse base64::Engine as _;")).is_empty());
        assert!(alias_violations(&lines("use base64::Engine as _;\nuse std::{fmt::Write as _, io};")).is_empty());
        assert!(!alias_violations(&lines("use std::{fmt::Write as _, io as stdio};")).is_empty());
        // A value in an error text (r11 Q19, Q18r) and the other run-time builders.
        for bad in [
            "        let invalid = || (503u16, format!(\"Invalid authentication response: {text}\"));",
            "        ensure_locked(&p.dir, &p.base).map_err(|e| SendError::Refused(Box::leak(e.into_boxed_str())))?;",
            "            let c = chunk.map_err(|e| e.to_string())?;",
            "            return Err(value.to_owned());",
            "            Err(String::from(value))",
            "            Err(t.clone().into())",
            "            .map_err(ToString::to_string)?;",
        ] {
            assert!(!error_text_violations(&[bad]).is_empty(), "not flagged: {bad}");
        }
        assert!(!send_error_violations(&lines("    pub(super) enum SendError {\n        Stale,\n        Refused(String),\n    }")).is_empty());
        // What is fine today.
        for fine in [
            "            Err(_) => Err(\"Could not release the API base lock\".into()),",
            "                    return Err(LOGIN_REPLACED.to_owned());",
            "        Err(String::from(\"x\"))",
            "        Err(String::from(STALE))",
            "    // format!(\"{value}\") in a comment, \"value.to_string()\" in a literal",
        ] {
            assert!(error_text_violations(&[fine]).is_empty(), "flagged: {fine}");
        }
        assert!(send_error_violations(&lines("    pub(super) enum SendError {\n        /// Gone (a comment (with parens)).\n        Stale,\n        Refused(&'static str),\n    }")).is_empty());
    }

    /// The three checks above, on small in-memory gates: they flag the bad shapes
    /// and leave today's shapes alone.
    #[test]
    fn gate_checks_flag_free_value_readers_and_aliases() {
        let lines = |s: &'static str| s.lines().collect::<Vec<&str>>();
        let with_value = lines("    pub(super) fn with_value<R>(c: &CheckedCredential, f: impl FnOnce(&str) -> R) -> R {\n        f(&c.value)\n    }");
        assert!(!value_access_violations(&with_value).is_empty() && !signature_violations(&with_value).is_empty());
        let parse_body = lines("    pub(super) fn parse_body<T: serde::de::DeserializeOwned>(b: &RawBody) -> Result<T, String> {\n        serde_json::from_str(&b.text).map_err(|e| e.to_string())\n    }");
        assert!(!value_access_violations(&parse_body).is_empty() && !signature_violations(&parse_body).is_empty());
        let stored = lines("    pub(super) fn with_stored_token<R>(\n        dir: &Path,\n        backend: &dyn SecretBackend,\n        f: impl FnOnce(&str) -> R,\n    ) -> Result<Option<R>, String> {\n        let c = load_credentials(dir, backend)?;\n        Ok(c.token.as_deref().map(f))\n    }");
        assert!(!signature_violations(&stored).is_empty());
        let ptr = lines("    pub(crate) fn run(f: fn(&str) -> u8) -> u8 {\n        f(\"\")\n    }");
        assert!(!signature_violations(&ptr).is_empty());
        let alias = lines("    type Token = String;\n    pub(super) fn current_token() -> Result<Option<Token>, String> {\n        Ok(None)\n    }");
        assert!(!alias_violations(&alias).is_empty());
        assert!(!alias_violations(&lines("    type CC = CheckedCredential;")).is_empty());
        assert!(!alias_violations(&lines("    use super::{\n        RawBody as Body,\n    };")).is_empty());
        assert!(!alias_violations(&lines("    use super::RawBody as Body;")).is_empty());
        // What is fine today.
        let own = lines("    impl CheckedCredential {\n        pub(super) fn same_value(&self, o: &CheckedCredential) -> bool {\n            self.value == o.value\n        }\n    }");
        assert!(value_access_violations(&own).is_empty());
        let fine = lines("    pub(super) fn f<'a>(o: Outgoing<'a>) -> u8 {\n        let t = resp.text();\n        1\n    }\n    // type Token = String; and .value in a comment, \"type X\"\n    use super::*;");
        assert!(value_access_violations(&fine).is_empty() && signature_violations(&fine).is_empty() && alias_violations(&fine).is_empty());
    }

    const CUT_FIXTURE: &str = "fn head() {}\n#[cfg(test)]\nfn x() {}\nfn after() { reqwest::get(\"u\"); }\n#[cfg(test)]\nmod tests {\n    const S: &str = \"}\";\n    const C: char = '}';\n    const R: &str = r#\"}\"#;\n    // }\n    fn f() { let _ = \"impl {ty} \"; }\n}\nfn tail() {}\n#[cfg(test)]\nuse std::fmt;\nfn kept() {}\n#[cfg(test)]\nfn y(\n    a: u8,\n) -> u8 {\n    a\n}\nfn z() {}\n";

    /// r11: a one-line `#[cfg(test)]` item must not swallow the production code
    /// after it; a longer one ends where its braces balance, braces in strings,
    /// char literals and comments aside.
    #[test]
    fn production_cuts_cfg_test_items_by_brace_balance() {
        let p = production(CUT_FIXTURE).join("\n");
        for keep in ["fn head", "fn after", "reqwest::get", "fn tail", "fn kept", "fn z"] {
            assert!(p.contains(keep), "`{keep}` was cut: {p}");
        }
        for gone in ["fn x", "mod tests", "const S", "impl {ty}", "use std::fmt", "fn y"] {
            assert!(!p.contains(gone), "`{gone}` was kept: {p}");
        }
    }

    const CUT_FIXTURE_R12: &str = "fn head() {}\n#[cfg(test)]\n#[allow(dead_code)]\nconst PROBE: u8 = 0;\nfn after() { reqwest::get(\"u\"); }\n#[cfg(test)] #[allow(unused_imports)] use std::fmt;\nfn after2() {}\n#[cfg(test)]\n/// doc {\n#[allow(dead_code)]\nconst A: [&str; 2] = [\n    \"a {\",\n    \"b\",\n];\nfn after3() {}\n#[cfg(test)]\n#[cfg_attr(\n    test,\n    allow(dead_code)\n)]\nfn gone() {\n}\nfn after4() {}\n#[cfg(test)] use std::io; fn after5() {}\n#[cfg(test)] mod t { fn inner() {} }\nfn after6() {}\n#[cfg(test)]\npub(crate) use a::{B, C};\nfn after7() {}\n";

    /// r12: attributes and doc lines between `#[cfg(test)]` and its item belong
    /// to the item, and a braceless item (one line or several) ends at its `;`:
    /// the production code after it is kept, in LF and CRLF text alike.
    #[test]
    fn production_skips_attributes_and_stops_at_braceless_items() {
        let p = production(CUT_FIXTURE_R12).join("\n");
        for keep in ["fn head", "fn after()", "reqwest::get", "fn after2", "fn after3", "fn after4", "fn after5", "fn after6", "fn after7"] {
            assert!(p.contains(keep), "`{keep}` was cut: {p}");
        }
        for gone in ["PROBE", "use std::fmt", "const A", "\"a {\"", "fn gone", "use std::io", "fn inner", "mod t", "use a::"] {
            assert!(!p.contains(gone), "`{gone}` was kept: {p}");
        }
        assert!(!p.lines().any(|l| l.trim() == ";"), "a stray `;` was kept: {p}");
        assert_eq!(production(&CUT_FIXTURE_R12.replace('\n', "\r\n")), production(CUT_FIXTURE_R12));
    }

    /// r11: CRLF text reads exactly as LF text (in memory only), and a ban in CRLF
    /// text is seen by the same scan the structural test uses.
    #[test]
    fn production_reads_crlf_like_lf_and_sees_a_ban_in_it() {
        assert_eq!(production(&CUT_FIXTURE.replace('\n', "\r\n")), production(CUT_FIXTURE));
        let src = include_str!("api_proxy.rs");
        let crlf = src.replace('\n', "\r\n");
        let lf_prod = production(src);
        assert_eq!(production(&crlf), lf_prod);
        let outside = |prod: &[String]| {
            let lines: Vec<&str> = prod.iter().map(String::as_str).collect();
            let (gs, ge) = block(&lines, "mod gate {", "}");
            compact(&lines[..gs].iter().chain(lines[ge + 1..].iter()).copied().collect::<Vec<_>>().join("\n"))
        };
        let clean = outside(&production(&crlf));
        assert!(!NETWORK_AND_SECRET_TOKENS.iter().any(|t| *t != "authorization" && clean.contains(t)), "clean CRLF text has a ban");
        let evil = outside(&production(&format!("fn evil() {{ reqwest::get(\"u\"); }}\r\n{crlf}")));
        assert!(evil.contains("reqwest::get") && NETWORK_AND_SECRET_TOKENS.iter().any(|t| evil.contains(t)));
    }

    #[test]
    fn alias_scanner_sees_renamed_imports() {
        let w = code_idents("use tokio::{net as tn};\nuse std::{process, sync::Arc};\nlet m = \"net process\"; // net");
        assert!(w.iter().any(|x| x == "net") && w.iter().any(|x| x == "process"));
        let w = code_idents("let m = \"net process\"; // net\n/* process */");
        assert!(!w.iter().any(|x| x == "net" || x == "process"), "strings and comments are blanked: {w:?}");
    }

    /// r11: a method declared without a visibility prefix is still a method.
    #[test]
    fn method_names_are_read_with_or_without_a_visibility_prefix() {
        assert_eq!(declared_fn_name("        fn parse_x(&self) -> String {").as_deref(), Some("parse_x"));
        assert_eq!(declared_fn_name("    pub(super)\tasync fn send(").as_deref(), Some("send"));
        assert_eq!(declared_fn_name("        pub(super) fn with_value<R>(").as_deref(), Some("with_value"));
        assert_eq!(declared_fn_name("    // fn nope()"), None);
        assert_eq!(declared_fn_name("    impl RawBody {"), None);
    }

    #[test]
    fn capabilities_grant_no_token_command() {
        let caps = read("capabilities/default.json");
        assert!(!caps.contains("secure_store_get") && !caps.contains("secure_store_set"));
    }
}
