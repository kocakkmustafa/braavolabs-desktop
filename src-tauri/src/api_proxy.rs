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
//! - **The API base is locked while signed in.** It may be chosen (https, or
//!   http on loopback) only while signed out; once credentials exist, any other
//!   base is refused, so a script cannot redirect the bearer to its own server.
//! - **No redirects are followed** (a 307 must not replay credentials).
//! - **Tokens are scrubbed from auth responses**: `/auth/*` bodies handed back
//!   to the webview never contain `token` / `refreshToken`; the webview receives
//!   a claims-only placeholder (`userId`, `tenantId`) so it can namespace local
//!   history without holding anything usable as a credential.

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
    auth_clear, config_dir, make_backend, Governance, SecretBackend, ACCT_REFRESH, ACCT_TOKEN,
};

const BASE_FILE: &str = "api-base";
const MAX_REQUEST_BODY: usize = 8 * 1024 * 1024;
const MAX_RESPONSE_BODY: usize = 32 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

// ── Pure helpers (unit-tested) ───────────────────────────────────────────────

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1")
}

/// Parse an API base: https, or http on loopback only; no credentials, query or fragment.
pub(crate) fn parse_base(api_url: &str) -> Result<Url, String> {
    let url = Url::parse(api_url).map_err(|_| "Invalid API URL".to_string())?;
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
        return Err("API requires HTTPS or loopback, without credentials, query or fragment".into());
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
    let prefix = base.path().trim_end_matches('/');
    let origin = base.origin().ascii_serialization();
    let url = Url::parse(&format!("{origin}{prefix}{path}")).map_err(|_| REFUSED.to_string())?;
    if url.origin() != base.origin() || !url.path().starts_with(&format!("{prefix}/")) {
        return Err(REFUSED.into());
    }
    Ok(url)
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

/// Remove credential fields from an auth response body before it leaves the host.
pub(crate) fn scrub_auth_body(body: &mut Value, replace_token_with: Option<String>) {
    if let Value::Object(map) = body {
        map.remove("refreshToken");
        map.remove("refresh_token");
        map.remove("accessToken");
        let had = map.remove("token").is_some();
        if had {
            if let Some(p) = replace_token_with {
                map.insert("token".into(), Value::String(p));
            }
        }
    }
}

fn is_auth_path(path: &str) -> bool {
    path.starts_with("/auth/")
}

/// Response headers the webview may see (never `set-cookie`).
fn exposable(name: &str) -> bool {
    !matches!(name, "set-cookie" | "set-cookie2" | "authorization")
}

// ── State ────────────────────────────────────────────────────────────────────

pub struct ApiState {
    client: reqwest::Client,
    refresh_gate: tokio::sync::Mutex<()>,
    cancels: Mutex<HashMap<String, oneshot::Sender<()>>>,
}

impl Default for ApiState {
    fn default() -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(concat!("Braavolabs-Desktop/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("http client");
        Self { client, refresh_gate: tokio::sync::Mutex::new(()), cancels: Mutex::new(HashMap::new()) }
    }
}

impl ApiState {
    fn register(&self, id: &str) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        if let Ok(mut m) = self.cancels.lock() {
            m.insert(id.to_owned(), tx);
        }
        rx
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

// ── Credential access (host only) ────────────────────────────────────────────

struct Credentials {
    token: Option<String>,
    refresh_token: Option<String>,
}

fn load_credentials(dir: &Path, backend: &dyn SecretBackend) -> Result<Credentials, String> {
    if auth_clear::is_signed_out(dir)? {
        return Ok(Credentials { token: None, refresh_token: None });
    }
    super::migrate_legacy(backend, dir)?;
    Ok(Credentials { token: backend.get(ACCT_TOKEN)?, refresh_token: backend.get(ACCT_REFRESH)? })
}

fn store_credentials(
    dir: &Path,
    backend: &dyn SecretBackend,
    token: &str,
    refresh_token: Option<&str>,
) -> Result<(), String> {
    backend.set(ACCT_TOKEN, token)?;
    if let Some(r) = refresh_token {
        backend.set(ACCT_REFRESH, r)?;
    }
    auth_clear::allow_rehydrate(dir)
}

fn read_locked_base(dir: &Path) -> Option<String> {
    std::fs::read_to_string(dir.join(BASE_FILE)).ok().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn lock_base(dir: &Path, base: &Url) {
    let _ = std::fs::write(dir.join(BASE_FILE), base.as_str());
}

// ── Commands ─────────────────────────────────────────────────────────────────

/// Signed-in state for startup. Returns NO credential, only a claims-only placeholder.
#[tauri::command]
pub fn auth_session(app: AppHandle) -> Result<AuthSession, String> {
    let dir = config_dir(&app)?;
    let backend = make_backend(&dir);
    let creds = load_credentials(&dir, backend.as_ref())?;
    Ok(match creds.token {
        Some(t) => AuthSession { signed_in: true, placeholder: Some(placeholder_token(&t)) },
        None => AuthSession { signed_in: creds.refresh_token.is_some(), placeholder: creds.refresh_token.as_ref().map(|_| placeholder_token("")) },
    })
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

struct Prepared {
    dir: std::path::PathBuf,
    base: Url,
    url: Url,
    method: Method,
    path: String,
}

fn prepare(app: &AppHandle, req: &ApiRequest) -> Result<(Prepared, Box<dyn SecretBackend>), String> {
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
    let dir = config_dir(app)?;
    let backend = make_backend(&dir);
    let signed_in = load_credentials(&dir, backend.as_ref())?.token.is_some();
    let locked = read_locked_base(&dir);
    let base = choose_base(&req.api_url, locked.as_deref(), signed_in)?;
    let url = resolve_url(&base, &req.path)?;
    Ok((Prepared { dir, base, url, method, path: req.path.clone() }, backend))
}

async fn send_once(
    client: &reqwest::Client,
    p: &Prepared,
    req: &ApiRequest,
    bearer: Option<&str>,
    body_override: Option<&Value>,
) -> Result<reqwest::Response, String> {
    let mut rb = client.request(p.method.clone(), p.url.clone()).header("Content-Type", "application/json");
    if req.sse == Some(true) {
        rb = rb.header("Accept", "text/event-stream");
    } else {
        rb = rb.timeout(REQUEST_TIMEOUT);
    }
    if let Some(t) = bearer {
        rb = rb.bearer_auth(t);
    }
    if let Some(b) = body_override.or(req.body.as_ref()) {
        rb = rb.body(b.to_string());
    }
    rb.send().await.map_err(|e| {
        if e.is_timeout() { "API request timed out".to_string() } else { "API request failed".to_string() }
    })
}

/// Rotate the pair once (single flight). Returns the fresh access token, `None`
/// if the server rejected the refresh token, or an `Err((status, message))` for
/// a transient / protocol failure.
async fn refresh(
    state: &ApiState,
    p: &Prepared,
    backend: &dyn SecretBackend,
    stale_token: Option<&str>,
    gov: &Governance,
) -> Result<Option<String>, (u16, String)> {
    let _flight = state.refresh_gate.lock().await;
    let creds = load_credentials(&p.dir, backend).map_err(|e| (503, e))?;
    // Someone already rotated while we waited: reuse the fresh pair.
    if let (Some(now), Some(stale)) = (creds.token.as_deref(), stale_token) {
        if now != stale {
            return Ok(Some(now.to_owned()));
        }
    }
    let Some(refresh_token) = creds.refresh_token else { return Ok(None) };
    let url = resolve_url(&p.base, "/auth/refresh").map_err(|e| (0, e))?;
    let resp = state
        .client
        .post(url)
        .timeout(REQUEST_TIMEOUT)
        .header("Content-Type", "application/json")
        .body(serde_json::json!({ "refreshToken": refresh_token }).to_string())
        .send()
        .await
        .map_err(|_| (503u16, "Authentication refresh temporarily unavailable".to_string()))?;
    let status = resp.status();
    if !status.is_success() {
        if status == StatusCode::REQUEST_TIMEOUT || status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
            return Err((status.as_u16(), "Authentication refresh temporarily unavailable".into()));
        }
        return Ok(None);
    }
    let text = resp.text().await.map_err(|_| (503u16, "Authentication refresh temporarily unavailable".to_string()))?;
    let invalid = || (503u16, "Invalid authentication response".to_string());
    let v: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    let token = v.get("token").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).ok_or_else(invalid)?.to_owned();
    let new_refresh = match v.get("refreshToken") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
        Some(_) => return Err(invalid()),
    };
    store_credentials(&p.dir, backend, &token, new_refresh.as_deref())
        .map_err(|_| (503u16, "Unable to persist refreshed session".to_string()))?;
    if let Ok(mut g) = gov.0.lock() {
        g.invalidate_all();
    }
    Ok(Some(token))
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
/// (never for `/auth/*`).
async fn send_authed(
    state: &ApiState,
    p: &Prepared,
    req: &ApiRequest,
    backend: &dyn SecretBackend,
    gov: &Governance,
    body_override: Option<&Value>,
) -> Result<Result<reqwest::Response, ApiResponse>, String> {
    let authed = req.auth != Some(false);
    let creds = if authed { load_credentials(&p.dir, backend)? } else { Credentials { token: None, refresh_token: None } };
    let used = creds.token.clone();
    let resp = send_once(&state.client, p, req, used.as_deref(), body_override).await?;
    if resp.status() == StatusCode::UNAUTHORIZED && authed && creds.refresh_token.is_some() && !is_auth_path(&p.path) {
        match refresh(state, p, backend, used.as_deref(), gov).await {
            Ok(Some(fresh)) => return send_once(&state.client, p, req, Some(&fresh), body_override).await.map(Ok),
            Ok(None) => {}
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

async fn read_bounded(resp: reqwest::Response) -> Result<String, String> {
    let mut out: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let c = chunk.map_err(|_| "API response failed".to_string())?;
        if out.len() + c.len() > MAX_RESPONSE_BODY {
            return Err("API response too large".into());
        }
        out.extend_from_slice(&c);
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// `/auth/login`: keep the credential here, hand the webview a scrubbed body.
fn absorb_login(
    p: &Prepared,
    backend: &dyn SecretBackend,
    gov: &Governance,
    body: &mut Value,
) -> Result<(), String> {
    let token = body.get("token").and_then(Value::as_str).map(str::to_owned);
    let refresh_token = body.get("refreshToken").and_then(Value::as_str).map(str::to_owned);
    if let Some(t) = token {
        if let Ok(mut g) = gov.0.lock() {
            g.invalidate_all();
        }
        store_credentials(&p.dir, backend, &t, refresh_token.as_deref())?;
        lock_base(&p.dir, &p.base);
        scrub_auth_body(body, Some(placeholder_token(&t)));
    } else {
        scrub_auth_body(body, None);
    }
    Ok(())
}

/// Perform one API call from the host. Never returns a credential.
#[tauri::command]
pub async fn api_request(
    app: AppHandle,
    state: State<'_, ApiState>,
    gov: State<'_, Governance>,
    req: ApiRequest,
) -> Result<ApiResponse, String> {
    let (p, backend) = prepare(&app, &req)?;
    let id = req.id.clone();
    let cancel = state.register(&id);
    let work = async {
        // `/auth/logout`: the webview holds no refresh token; the host supplies it.
        let logout_body = if req.path == "/auth/logout" {
            let creds = load_credentials(&p.dir, backend.as_ref())?;
            let mut b = req.body.clone().unwrap_or_else(|| serde_json::json!({}));
            if let (Value::Object(m), Some(r)) = (&mut b, creds.refresh_token) {
                m.insert("refreshToken".into(), Value::String(r));
            }
            Some(b)
        } else {
            None
        };
        let resp = match send_authed(&state, &p, &req, backend.as_ref(), &gov, logout_body.as_ref()).await? {
            Ok(r) => r,
            Err(synthetic) => return Ok(synthetic),
        };
        let status = resp.status();
        let headers = collect_headers(&resp);
        let mut text = read_bounded(resp).await?;
        if is_auth_path(&p.path) {
            if let Ok(mut v) = serde_json::from_str::<Value>(&text) {
                if status.is_success() && p.path == "/auth/login" {
                    absorb_login(&p, backend.as_ref(), &gov, &mut v)?;
                } else {
                    scrub_auth_body(&mut v, None);
                }
                text = v.to_string();
            }
        }
        Ok::<ApiResponse, String>(ApiResponse { status: status.as_u16(), status_text: status_text(status), headers, body: text })
    };
    futures_util::pin_mut!(work);
    let out = match select(work, cancel).await {
        Either::Left((r, _)) => r,
        Either::Right(_) => Err("Request aborted".to_string()),
    };
    state.finish(&id);
    out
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
    if is_auth_path(&req.path) {
        return Err("Auth endpoints are not streamable".into());
    }
    let (p, backend) = prepare(&app, &req)?;
    let id = req.id.clone();
    let cancel = state.register(&id);
    let head = {
        let work = send_authed(&state, &p, &req, backend.as_ref(), &gov, None);
        futures_util::pin_mut!(work);
        match select(work, cancel).await {
            Either::Left((r, cancel)) => r.map(|r| (r, cancel)),
            Either::Right(_) => Err("Request aborted".to_string()),
        }
    };
    let (resp, mut cancel) = match head {
        Ok(v) => v,
        Err(e) => {
            state.finish(&id);
            return Err(e);
        }
    };
    let resp = match resp {
        Ok(r) => r,
        Err(synthetic) => {
            state.finish(&id);
            return Ok(ApiHead { status: synthetic.status, status_text: synthetic.status_text, headers: synthetic.headers });
        }
    };
    let status = resp.status();
    let head = ApiHead { status: status.as_u16(), status_text: status_text(status), headers: collect_headers(&resp) };
    let cancels_owner = id.clone();
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut stream = resp.bytes_stream();
        let mut pending: Vec<u8> = Vec::new();
        loop {
            let next = stream.next();
            futures_util::pin_mut!(next);
            match select(next, &mut cancel).await {
                Either::Right(_) => {
                    let _ = on_event.send(ApiStreamEvent::Error { message: "Request aborted".into() });
                    break;
                }
                Either::Left((None, _)) => {
                    let _ = on_event.send(ApiStreamEvent::End);
                    break;
                }
                Either::Left((Some(Err(_)), _)) => {
                    let _ = on_event.send(ApiStreamEvent::Error { message: "API stream failed".into() });
                    break;
                }
                Either::Left((Some(Ok(bytes)), _)) => {
                    pending.extend_from_slice(&bytes);
                    let valid = match std::str::from_utf8(&pending) {
                        Ok(_) => pending.len(),
                        Err(e) => e.valid_up_to(),
                    };
                    if valid > 0 {
                        let text = String::from_utf8_lossy(&pending[..valid]).into_owned();
                        pending.drain(..valid);
                        if on_event.send(ApiStreamEvent::Chunk { text }).is_err() {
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
    use super::*;

    fn base() -> Url {
        parse_base("https://braavolabs.com/api/v1").unwrap()
    }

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
        scrub_auth_body(&mut v, Some("placeholder".into()));
        let s = v.to_string();
        assert!(!s.contains("AAA") && !s.contains("RRR") && !s.contains("refreshToken"));
        assert_eq!(v["token"], "placeholder");
        assert_eq!(v["user"]["id"], "u");
        let mut v = serde_json::json!({"token":"AAA","refreshToken":"RRR"});
        scrub_auth_body(&mut v, None);
        assert_eq!(v, serde_json::json!({}));
    }

    #[test]
    fn set_cookie_and_authorization_headers_are_not_exposed() {
        assert!(!exposable("set-cookie"));
        assert!(!exposable("authorization"));
        assert!(exposable("x-next-cursor"));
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
        for f in ["src/lib.rs", "src/api_proxy.rs", "src/daemon.rs", "src/pty.rs", "src/browser.rs", "src/computer.rs", "src/publish.rs", "src/sandbox.rs", "src/external.rs"] {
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
        let ret = |n: &str| cmds.iter().find(|(c, _)| c == n).unwrap().1.clone();
        assert!(ret("auth_session").contains("AuthSession"));
        assert!(ret("api_request").contains("ApiResponse"));
    }

    #[test]
    fn credential_struct_is_not_serializable_in_production() {
        let lib = read("src/lib.rs");
        let at = lib.find("struct Secrets").unwrap();
        let head = lib[at.saturating_sub(200)..at].replace("cfg_attr(test, derive(Serialize))", "");
        assert!(!head.contains("derive(Serialize") && !head.contains("derive(Deserialize, Serialize") && !head.contains(", Serialize"), "Secrets must not derive Serialize outside cfg(test): {head}");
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

    #[test]
    fn capabilities_grant_no_token_command() {
        let caps = read("capabilities/default.json");
        assert!(!caps.contains("secure_store_get") && !caps.contains("secure_store_set"));
    }
}
