//! Lane-C governed CDP browser HOST — the Rust half of the governed
//! computer-control surface. `src/browser.ts` is the pure, unit-tested webview
//! core (the action model + `browserActionToGate` redacted summaries + the
//! `governedBrowser` chokepoint); THIS module is the real `BrowserDriver` that
//! core INJECTS — a Chrome DevTools Protocol (CDP) client the webview physically
//! cannot be: it opens a TCP/WebSocket connection to a browser's DevTools
//! endpoint and drives a page, host-side.
//!
//! The security shape mirrors `governed_command` / `pty_spawn` (the other
//! host-side chokepoints):
//!   * An action drives a page ONLY on an approved, one-time governance token the
//!     host spends (`try_consume_token`) — a compromised webview that skips the
//!     gate hands over a token that fails to consume, so nothing runs.
//!   * The non-http(s) navigation HARD-DENY is re-checked HOST-side BEFORE the
//!     token is spent (see lib.rs `browser_dispatch`). This is LOAD-BEARING:
//!     production `createTauriGovernance.request()` delegates straight to the Rust
//!     `classify`, so the TS `isSafeHttpUrl` never runs there — the host copy is
//!     the real enforcement (the exact lesson from the pty dangerous-flag deny).
//!   * The audit trail carries ONLY the op + (for navigate) the URL — never the
//!     raw typed value (it may be a password) or eval JS (arbitrary code); those
//!     reach the CDP driver SEPARATELY and never touch the ledger.
//!
//! The `#[tauri::command]` wiring (token spend, connection registry, audit) lives
//! in lib.rs where the governance state is owned; this module holds the reusable,
//! headlessly-testable pieces: the pure `is_safe_http_url` (byte-parity mirror of
//! governance.ts), the DevTools endpoint discovery, and the async CDP connection
//! that actually navigates / reads / interacts / evals a page.
//!
//! ## CDP model (why these domains/methods)
//! A DevTools endpoint exposes an HTTP discovery URL (`http://127.0.0.1:<port>/json`)
//! listing per-page WebSocket targets, and a JSON-RPC-ish protocol over each
//! target's WebSocket: `{id, method, params}` requests, `{id, result|error}`
//! responses, and id-less `{method, params}` events. We enable `Page` + `Runtime`
//! and drive:
//!   * navigate → `Page.navigate` + wait for `Page.loadEventFired`, then read the
//!     final `location.href`;
//!   * read     → `Page.captureScreenshot` (data-uri) · `document.documentElement
//!     .outerHTML` (dom) · `location.href` (url) via `Runtime.evaluate`;
//!   * interact → `Runtime.evaluate` of a snippet that `querySelector`s the target
//!     and clicks/types/scrolls/selects it (selector+value embedded as JSON string
//!     literals — no injection seam);
//!   * eval     → `Runtime.evaluate(js, returnByValue, awaitPromise)`.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

/// Upper bound for a single CDP request→response round-trip. Generous (page
/// operations can be slow) but bounded so a wedged endpoint can't hang a command.
const CDP_TIMEOUT: Duration = Duration::from_secs(30);
/// How long to wait for `Page.loadEventFired` after a navigate before reading the
/// final URL anyway. NON-fatal: a page that never fires load (or already fired it)
/// still yields its `location.href`.
const LOAD_TIMEOUT: Duration = Duration::from_secs(10);
/// Bound on the DevTools HTTP discovery fetch so a non-responding port can't hang.
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
/// OOM guard: the DevTools `/json` target list is a few KB, so cap the discovery
/// body well above that — a hostile / wrong endpoint can't make us buffer without
/// bound. (Not a security boundary, a resource one.)
const MAX_HTTP_BODY: usize = 8 * 1024 * 1024;
/// Upper bound on a `browser.eval` STRING result before it is truncated (P3-4).
/// Keeps a hostile eval from flooding the webview IPC channel; the DOM read is
/// exempt (that's a deliberate full read — see `evaluate_raw`).
const MAX_EVAL_RESULT_BYTES: usize = 512 * 1024;

/// Truncate an over-long eval STRING result at a UTF-8 boundary and mark it, so a
/// hostile eval can't return an unbounded payload over IPC. Non-string results
/// (numbers/objects/arrays) pass through unchanged. Pure — unit-tested.
fn cap_eval_value(v: Value) -> Value {
    if let Value::String(s) = &v {
        if s.len() > MAX_EVAL_RESULT_BYTES {
            let mut end = MAX_EVAL_RESULT_BYTES;
            while end > 0 && !s.is_char_boundary(end) {
                end -= 1;
            }
            let mut out = s[..end].to_string();
            out.push_str("…[truncated]");
            return Value::String(out);
        }
    }
    v
}

// ── non-http(s) hard-deny (byte-parity mirror of governance.ts isSafeHttpUrl) ──

/// ONLY http/https navigations are ever approvable. Everything else — file://
/// (read local disk), javascript: (script injection), data: (inline payload),
/// chrome://, chrome-extension://, about: (privileged/internal surfaces) — is
/// denied, so a browser-control agent cannot pivot off the web into the local
/// machine or the browser's own internals. An unparseable / scheme-less string
/// fails closed (false).
///
/// LOAD-BEARING host-side copy: production `createTauriGovernance.request()`
/// delegates straight to the Rust `classify`, so the TS `isSafeHttpUrl` never runs
/// there — this is the real enforcement point (same lesson as the pty
/// dangerous-flag hard-deny). Deliberately STRICTER than `new URL()` on exotic
/// inputs (e.g. an embedded tab/newline the WHATWG parser would strip): the
/// stricter direction is the safe one for a deny gate. The documented parity cases
/// (http/https true; file/javascript/data/chrome/chrome-extension/about false;
/// empty/malformed false) match `new URL()` exactly.
pub fn is_safe_http_url(url: Option<&str>) -> bool {
    let raw = match url {
        Some(u) => u,
        None => return false,
    };
    // WHATWG URL parsing (what `new URL()` does on the TS dev/test path) first
    // REMOVES every ASCII tab (0x09) / LF (0x0A) / CR (0x0D) from the WHOLE string,
    // THEN strips leading/trailing C0-control-or-space, and only then reads the
    // scheme. Mirror both steps so dev(TS)/prod(Rust) reach the SAME verdict on the
    // SAME input — e.g. "ht\ttp://x" is http in both, "java\tscript:x" is denied in
    // both. We remove only what WHATWG removes, so this stays a faithful (and still
    // fail-closed) mirror rather than an ad-hoc, drifting copy.
    let stripped: String = raw.chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect();
    let trimmed = stripped.trim_matches(|c: char| c <= ' ');
    // The scheme is the run before the first ':'. No ':' ⇒ not an absolute URL
    // (a bare "example.com" throws in `new URL`) ⇒ fail-closed.
    let scheme = match trimmed.split_once(':') {
        Some((s, _)) => s,
        None => return false,
    };
    // A valid URL scheme is ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ). Anything
    // else in the "scheme" slot (a space, a slash, an empty run) means it was never
    // a scheme at all → fail-closed.
    let mut chars = scheme.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() => {}
        _ => return false,
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')) {
        return false;
    }
    let lower = scheme.to_ascii_lowercase();
    lower == "http" || lower == "https"
}

// ── loopback-only CDP endpoint (SSRF / loopback-escape guard) ─────────────────

/// Extract the host from a `ws://` / `wss://` URL (case-insensitive scheme). Strips
/// any userinfo (`user@`) and port, and unwraps a bracketed IPv6 literal. Returns
/// the lowercased host, or None for a non-ws(s) / malformed URL.
pub fn ws_host(ws_url: &str) -> Option<String> {
    let t = ws_url.trim();
    // Case-insensitive scheme strip; the byte offset is safe (scheme is ASCII).
    let after = {
        let lower = t.to_ascii_lowercase();
        if lower.starts_with("ws://") {
            &t[5..]
        } else if lower.starts_with("wss://") {
            &t[6..]
        } else {
            return None;
        }
    };
    // authority = everything up to the first '/', '?' or '#'.
    let authority = after.split(['/', '?', '#']).next().unwrap_or("");
    // Drop any userinfo — `127.0.0.1@evil.com` has host evil.com, not 127.0.0.1, so
    // taking the part AFTER the last '@' is what defeats a userinfo-spoof.
    let hostport = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(rest) = hostport.strip_prefix('[') {
        // [::1]:port → the bracketed IPv6 literal.
        rest.split(']').next().unwrap_or("")
    } else {
        // host:port → host is before the (single) ':'.
        hostport.split(':').next().unwrap_or("")
    };
    let host = host.trim();
    if host.is_empty() {
        None
    } else {
        Some(host.to_ascii_lowercase())
    }
}

/// True iff the CDP endpoint's host is loopback (`127.0.0.1`, `::1`, `localhost`).
/// `browser_connect` gates on this so an compromised webview can't point the host
/// at `ws://169.254.169.254/` (cloud metadata) or a LAN browser — the DevTools
/// endpoint discovery already pins loopback, and this keeps the direct-connect path
/// symmetric. Fail-closed: any non-loopback / unparseable host is refused.
pub fn is_loopback_ws_host(ws_url: &str) -> bool {
    match ws_host(ws_url) {
        Some(h) => h == "127.0.0.1" || h == "::1" || h == "localhost",
        None => false,
    }
}

// ── DevTools endpoint discovery ───────────────────────────────────────────────

/// Discover a page target's WebSocket debugger URL from a DevTools HTTP endpoint
/// on `127.0.0.1:<port>`. Fetches `/json` (the target list) and picks a page
/// target's `webSocketDebuggerUrl`. Host is HARD-CODED to loopback — this never
/// reaches out beyond the local machine.
pub async fn discover_ws_endpoint(port: u16) -> Result<String, String> {
    let body = http_get_json(port, "/json").await?;
    pick_page_ws_url(&body).ok_or_else(|| "no CDP page target found on the DevTools endpoint".into())
}

/// Minimal loopback HTTP/1.1 GET returning the response body. Hand-rolled over a
/// TCP stream (same dependency-frugal spirit as the regex-free `redact` and the
/// dependency-free base64) rather than pulling a full HTTP client for one request.
/// Chrome's DevTools HTTP server keeps the socket alive (it ignores `Connection:
/// close`) and always sends a `Content-Length`, so we read the headers, then
/// exactly that many body bytes — a `read_to_end` here would block forever on the
/// kept-alive connection. Wrapped in a timeout so a non-responding port can't hang.
async fn http_get_json(port: u16, path: &str) -> Result<String, String> {
    let fut = async {
        let mut stream = TcpStream::connect(("127.0.0.1", port))
            .await
            .map_err(|e| format!("CDP HTTP connect failed: {e}"))?;
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;

        // 1. Read until the end of the headers (CRLF CRLF).
        let mut buf: Vec<u8> = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
                break pos + 4;
            }
            if buf.len() > 1 << 20 {
                return Err("CDP HTTP headers too large".into());
            }
            let n = stream.read(&mut tmp).await.map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("CDP HTTP closed before headers".into());
            }
            buf.extend_from_slice(&tmp[..n]);
        };

        // 2. Honour Content-Length (Chrome always sends it). Absent ⇒ read to EOF
        //    (bounded by the outer timeout) as a best-effort fallback.
        let header_text = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        let mut body = buf[header_end..].to_vec();
        match parse_content_length(&header_text) {
            Some(len) => {
                if len > MAX_HTTP_BODY {
                    return Err("CDP HTTP body too large".into());
                }
                while body.len() < len {
                    let n = stream.read(&mut tmp).await.map_err(|e| e.to_string())?;
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&tmp[..n]);
                }
                body.truncate(len.min(body.len()));
            }
            None => loop {
                let n = stream.read(&mut tmp).await.map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                body.extend_from_slice(&tmp[..n]);
                if body.len() > MAX_HTTP_BODY {
                    return Err("CDP HTTP body too large".into());
                }
            },
        }
        Ok::<String, String>(String::from_utf8_lossy(&body).into_owned())
    };
    match tokio::time::timeout(HTTP_TIMEOUT, fut).await {
        Ok(r) => r,
        Err(_) => Err("CDP HTTP discovery timed out".into()),
    }
}

/// First index of `needle` in `haystack` (small, dependency-free — used only to
/// find the header terminator in a short DevTools response).
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Parse the `Content-Length` from raw header text (case-insensitive header name,
/// tolerant of a missing space after the colon — Chrome sends `Content-Length:2108`).
fn parse_content_length(headers: &str) -> Option<usize> {
    headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if name.trim().eq_ignore_ascii_case("content-length") {
            value.trim().parse::<usize>().ok()
        } else {
            None
        }
    })
}

/// Extract a page target's WebSocket debugger URL from a `/json` response body.
/// Pure (so it is unit-tested with a static string): slices out the JSON array
/// (robust against HTTP headers / trailing chunk markers around it), prefers a
/// `"type":"page"` target, and falls back to any target exposing a
/// `webSocketDebuggerUrl`.
pub fn pick_page_ws_url(body: &str) -> Option<String> {
    // A `webSocketDebuggerUrl` never contains an unescaped ']', so first-'[' to
    // last-']' isolates the array even if HTTP headers or chunk terminators frame it.
    let start = body.find('[')?;
    let end = body.rfind(']')?;
    if end < start {
        return None;
    }
    let arr: Value = serde_json::from_str(&body[start..=end]).ok()?;
    let targets = arr.as_array()?;
    // Prefer an actual page target…
    for t in targets {
        if t.get("type").and_then(Value::as_str) == Some("page") {
            if let Some(u) = t.get("webSocketDebuggerUrl").and_then(Value::as_str) {
                return Some(u.to_string());
            }
        }
    }
    // …else any target that exposes a ws debugger url.
    targets
        .iter()
        .find_map(|t| t.get("webSocketDebuggerUrl").and_then(Value::as_str).map(str::to_string))
}

// ── the CDP connection ────────────────────────────────────────────────────────

/// A live CDP session over one page target's WebSocket. Owns the socket + a
/// monotonic request-id counter. Not `Clone` — there is at most one active
/// connection, taken out of the host state for the duration of a dispatch.
pub struct CdpConnection {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    id: u64,
    /// When set, EVERY request the page makes (documents, redirects, fetch/XHR, images,
    /// scripts) is paused with CDP `Fetch` and judged by the URL policy before it may
    /// continue; the same policy judges the page address before reads and actions.
    guard: Option<Guard>,
    /// Interception replies that could not be written or answered (bounded). The caller
    /// drains these into the audit trail via `take_event_errors`.
    event_errors: Vec<String>,
}

/// The URL policy plus a short-lived name-resolution cache shared by the request
/// interceptor and the page-address check.
struct Guard {
    policy: BrowserPolicy,
    cache: std::sync::Arc<ResolveCache>,
    /// BIL-09: when bound, requests and the page address must also stay inside the consented site.
    session: Option<crate::site_session::SiteSessionGrant>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(u64::MAX)
}

/// Bound on remembered interception failures per connection.
const MAX_EVENT_ERRORS: usize = 16;

/// `Fetch.enable` parameters: pause every request, whatever its resource type, at the
/// request stage (not just `Document`), so page scripts cannot reach private addresses.
fn fetch_enable_params() -> Value {
    json!({ "patterns": [{ "urlPattern": "*", "requestStage": "Request" }] })
}

impl CdpConnection {
    /// Guarded connect (name resolver injected so tests never touch the network). Like `connect`, but also enables CDP request interception: every request and
    /// redirect pauses at `Fetch.requestPaused` and is continued only if the URL policy
    /// (resolve-then-check) allows it, else failed `BlockedByClient`. Failing to enable
    /// interception fails the connect (fail-closed). Residual gaps: WebSocket
    /// connections are not interceptable with `Fetch`, and the checked address can differ
    /// from the one the browser connects to (see `policy_block_reason_resolved`).
    pub async fn connect_guarded_with(ws_url: &str, policy: BrowserPolicy, resolver: SharedResolver) -> Result<Self, String> {
        let mut conn = Self::connect(ws_url).await?;
        conn.guard = Some(Guard { policy, cache: std::sync::Arc::new(ResolveCache::new(resolver, RESOLVE_CACHE_TTL)), session: None });
        conn.send("Fetch.enable", fetch_enable_params())
            .await
            .map_err(|e| format!("request interception unavailable: {e}"))?;
        Ok(conn)
    }

    /// Bind the connection to one consented site session (BIL-09). Needs a guarded
    /// connection: an unguarded one cannot enforce egress, so binding fails closed.
    #[allow(dead_code)] // BIL-09: not mounted until the server consent route lands
    pub fn bind_site_session(&mut self, grant: crate::site_session::SiteSessionGrant) -> Result<(), String> {
        match &mut self.guard {
            Some(g) => { g.session = Some(grant); Ok(()) }
            None => Err("site session needs request interception".into()),
        }
    }

    /// Revoke the bound site session (no-op when none is bound); from then on every request but about:blank is refused.
    #[allow(dead_code)] // BIL-09: see bind_site_session
    pub fn revoke_site_session(&mut self) {
        if let Some(s) = self.guard.as_ref().and_then(|g| g.session.as_ref()) { s.revoke(); }
    }

    /// Drain the interception failures recorded since the last call.
    pub fn take_event_errors(&mut self) -> Vec<String> {
        std::mem::take(&mut self.event_errors)
    }

    fn note_event_error(&mut self, msg: String) {
        if self.event_errors.len() < MAX_EVENT_ERRORS {
            self.event_errors.push(msg);
        }
    }

    /// Judge the page's current address (`location.href`) against the URL policy. A
    /// blocked page is sent to `about:blank` and its reason returned; the caller must
    /// then refuse the action. `Ok(None)` = allowed (or the connection is unguarded).
    pub async fn check_page(&mut self) -> Result<Option<String>, String> {
        let Some(guard) = &self.guard else { return Ok(None) };
        let policy = guard.policy.clone();
        let cache = guard.cache.clone();
        let session = guard.session.clone();
        let url = self.current_url().await?;
        let cache_ref: &ResolveCache = &cache;
        let reason = match session.as_ref().and_then(|s| s.egress_block(&url, now_ms())) {
            Some(r) => Some(format!("page address blocked: {r}")),
            None => landed_verdict(Some(&url), &policy, &move |h| cache_ref.resolve(h)).await,
        };
        if reason.is_some() {
            // Best effort: the refusal stands even if the neutral page cannot be loaded.
            let _ = self.send("Page.navigate", json!({ "url": "about:blank" })).await;
        }
        Ok(reason)
    }

    /// Answer a `Fetch.requestPaused` event (no-op for any other frame). Written
    /// fire-and-forget on the same socket: the reply's own response frame is skipped by
    /// the id-matching loops, so the event loop never waits on it. A reply that cannot
    /// be formed or written is recorded (`take_event_errors`), never swallowed.
    async fn handle_event(&mut self, v: &Value) {
        if v.get("method").and_then(Value::as_str) != Some("Fetch.requestPaused") {
            return;
        }
        let Some(guard) = &self.guard else { return };
        let policy = guard.policy.clone();
        let cache = guard.cache.clone();
        let cache_ref: &ResolveCache = &cache;
        let session = guard.session.clone();
        let Some(cmd) = fetch_paused_decision_bound(v, &policy, session.as_ref(), now_ms(), &move |h| cache_ref.resolve(h)).await else {
            self.note_event_error("paused request without an id could not be answered".into());
            return;
        };
        self.id += 1;
        let payload = json!({ "id": self.id, "method": cmd.method, "params": cmd.params });
        if let Err(e) = self.ws.send(Message::Text(payload.to_string().into())).await {
            self.note_event_error(format!("{} could not be sent: {e}", cmd.method));
        }
    }

    /// Connect to a `ws://` / `wss://` DevTools page target and enable the domains
    /// we drive. Enabling `Page`/`Runtime` twice is harmless, so failures here are
    /// tolerated — the per-action methods surface any real protocol error.
    pub async fn connect(ws_url: &str) -> Result<Self, String> {
        // Bound the handshake — a half-open / unresponsive endpoint must not hang the
        // command forever (connect_async has no built-in timeout).
        let (ws, _resp) = match tokio::time::timeout(CDP_TIMEOUT, connect_async(ws_url)).await {
            Ok(Ok(pair)) => pair,
            Ok(Err(e)) => return Err(format!("CDP connect failed: {e}")),
            Err(_) => return Err("CDP connect timed out".into()),
        };
        let mut conn = CdpConnection { ws, id: 0, guard: None, event_errors: Vec::new() };
        let _ = conn.send("Page.enable", json!({})).await;
        let _ = conn.send("Runtime.enable", json!({})).await;
        Ok(conn)
    }

    /// Send one CDP command and return its `result`, skipping interleaved events /
    /// other-id responses until the matching id arrives (or the timeout elapses).
    /// A CDP `error` object becomes an `Err` — a protocol/transport failure the
    /// caller treats as invalidating the session.
    pub(crate) async fn send(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.id += 1;
        let id = self.id;
        let payload = json!({ "id": id, "method": method, "params": params });
        self.ws
            .send(Message::Text(payload.to_string().into()))
            .await
            .map_err(|e| format!("CDP send failed: {e}"))?;

        let deadline = tokio::time::Instant::now() + CDP_TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(format!("CDP method {method} timed out"));
            }
            let frame = match tokio::time::timeout(remaining, self.ws.next()).await {
                Ok(Some(Ok(m))) => m,
                Ok(Some(Err(e))) => return Err(format!("CDP stream error: {e}")),
                Ok(None) => return Err("CDP stream closed".into()),
                Err(_) => return Err(format!("CDP method {method} timed out")),
            };
            let text = match frame {
                Message::Text(t) => t,
                Message::Close(_) => return Err("CDP connection closed".into()),
                // Ping/Pong/Binary/Frame carry no protocol response — keep reading.
                _ => continue,
            };
            let v: Value = match serde_json::from_str(&text) {
                Ok(v) => v,
                Err(_) => continue, // non-JSON line — ignore
            };
            if v.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(err) = v.get("error") {
                    let msg = err.get("message").and_then(Value::as_str).unwrap_or("CDP error");
                    return Err(format!("CDP {method} error: {msg}"));
                }
                return Ok(v.get("result").cloned().unwrap_or(Value::Null));
            }
            // an event or a different id — answer paused requests, keep reading until our response arrives.
            self.handle_event(&v).await;
        }
    }

    /// Navigate to `url` and return the resulting `location.href`. Waits
    /// (best-effort) for `Page.loadEventFired` so the read reflects the new page.
    /// NOTE: the driver itself does NOT restrict the scheme — the non-http(s)
    /// hard-deny is a GOVERNANCE concern enforced in `browser_dispatch` before the
    /// token is spent (this raw method is also what the headless smoke test drives
    /// against a `data:` URL, deliberately below the gate).
    pub async fn navigate(&mut self, url: &str) -> Result<String, String> {
        let res = self.send("Page.navigate", json!({ "url": url })).await?;
        if let Some(err) = res.get("errorText").and_then(Value::as_str) {
            if !err.is_empty() {
                return Err(format!("navigation failed: {err}"));
            }
        }
        self.wait_for_load().await;
        self.current_url().await
    }

    /// Read events until `Page.loadEventFired` or `LOAD_TIMEOUT`. Non-fatal: a page
    /// that already fired (or never fires) load simply falls through to the URL read.
    async fn wait_for_load(&mut self) {
        let deadline = tokio::time::Instant::now() + LOAD_TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return;
            }
            match tokio::time::timeout(remaining, self.ws.next()).await {
                Ok(Some(Ok(Message::Text(t)))) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        if v.get("method").and_then(Value::as_str) == Some("Page.loadEventFired") {
                            return;
                        }
                        self.handle_event(&v).await;
                    }
                }
                Ok(Some(Ok(_))) => continue, // non-text frame — keep waiting
                _ => return,                 // stream end / error / timeout — give up (non-fatal)
            }
        }
    }

    /// The page's current URL (`location.href`).
    pub async fn current_url(&mut self) -> Result<String, String> {
        self.eval_string("location.href").await
    }

    /// The page's serialized DOM (`document.documentElement.outerHTML`). Simpler
    /// than DOM.getDocument + DOM.getOuterHTML and returns the same text.
    pub async fn dom(&mut self) -> Result<String, String> {
        self.eval_string("document.documentElement.outerHTML").await
    }

    /// A full-page PNG screenshot as a `data:image/png;base64,…` URI.
    pub async fn screenshot(&mut self) -> Result<String, String> {
        let res = self.send("Page.captureScreenshot", json!({ "format": "png" })).await?;
        let data = res
            .get("data")
            .and_then(Value::as_str)
            .ok_or("screenshot returned no data")?;
        Ok(format!("data:image/png;base64,{data}"))
    }

    /// Evaluate arbitrary JS in the page and return its by-value result, UNCAPPED. A
    /// thrown exception becomes an `Err`. Internal: used by the URL/DOM reads (which
    /// intentionally return the full document) and by the capped public `eval`.
    async fn evaluate_raw(&mut self, js: &str) -> Result<Value, String> {
        let res = self
            .send(
                "Runtime.evaluate",
                json!({ "expression": js, "returnByValue": true, "awaitPromise": true }),
            )
            .await?;
        if let Some(exc) = res.get("exceptionDetails") {
            let txt = exc
                .get("exception")
                .and_then(|e| e.get("description"))
                .and_then(Value::as_str)
                .or_else(|| exc.get("text").and_then(Value::as_str))
                .unwrap_or("evaluation threw");
            return Err(format!("eval exception: {txt}"));
        }
        Ok(res
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    /// Governed `browser.eval`: evaluate arbitrary JS and return its by-value result,
    /// CAPPED (P3-4). A hostile `document.body.innerHTML` (or any string that grows
    /// unboundedly) is truncated + marked so it can't flood the IPC channel back to
    /// the webview. This cap is applied ONLY to the eval op — the DOM read is a
    /// deliberate full-document read and stays uncapped (see `evaluate_raw`).
    pub async fn eval(&mut self, js: &str) -> Result<Value, String> {
        Ok(cap_eval_value(self.evaluate_raw(js).await?))
    }

    /// `evaluate_raw` a snippet whose result is a string; a non-string result is
    /// stringified (defensive — the callers here always evaluate string
    /// expressions). Uncapped on purpose (DOM/URL reads).
    async fn eval_string(&mut self, js: &str) -> Result<String, String> {
        match self.evaluate_raw(js).await? {
            Value::String(s) => Ok(s),
            other => Ok(other.to_string()),
        }
    }

    /// Click / type / scroll / select the element matching `selector`. The selector
    /// and value are embedded as JSON string LITERALS (`serde_json::to_string`),
    /// which are valid JS string literals — so a hostile selector/value cannot break
    /// out of the snippet (no injection seam). The RAW value is used HERE and never
    /// enters the governance/audit layer. Returns `{ok:true}` or, when the selector
    /// misses, `{ok:false, error:"selector not found"}` — a page-level outcome the
    /// caller reports as a normal result (the connection stays alive).
    pub async fn interact(&mut self, kind: &str, selector: &str, value: Option<&str>) -> Result<Value, String> {
        let sel = serde_json::to_string(selector).map_err(|e| e.to_string())?;
        let val = serde_json::to_string(value.unwrap_or("")).map_err(|e| e.to_string())?;
        let js = match kind {
            "click" => format!(
                "(function(){{var el=document.querySelector({sel});if(!el)return{{ok:false,error:'selector not found'}};el.click();return{{ok:true}};}})()"
            ),
            "type" => format!(
                "(function(){{var el=document.querySelector({sel});if(!el)return{{ok:false,error:'selector not found'}};if(el.focus)el.focus();el.value={val};el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));return{{ok:true}};}})()"
            ),
            "scroll" => format!(
                "(function(){{var el=document.querySelector({sel});if(!el)return{{ok:false,error:'selector not found'}};el.scrollIntoView({{block:'center'}});return{{ok:true}};}})()"
            ),
            "select" => format!(
                "(function(){{var el=document.querySelector({sel});if(!el)return{{ok:false,error:'selector not found'}};el.value={val};el.dispatchEvent(new Event('change',{{bubbles:true}}));return{{ok:true}};}})()"
            ),
            other => return Err(format!("unknown interact kind: {other}")),
        };
        self.eval(&js).await
    }
}

// ── Braavo browser (plan 5.1): own profile + URL policy ─────────────────────

/// Banking, payment and government hosts denied until the user edits
/// `~/.braavo/browser.json` (the same file and defaults as the daemon's agent browser).
pub const DEFAULT_DENY: &[&str] = &[
    "*.gov", "*.gov.tr", "*.gov.uk", "*.mil", "*.bank",
    "turkiye.gov.tr", "paypal.com", "stripe.com", "iyzico.com", "papara.com", "wise.com", "revolut.com",
];

#[derive(Debug, Clone, PartialEq)]
pub struct BrowserPolicy {
    pub allow: Vec<String>,
    pub deny: Vec<String>,
}

impl Default for BrowserPolicy {
    fn default() -> Self {
        BrowserPolicy { allow: vec![], deny: DEFAULT_DENY.iter().map(|s| s.to_string()).collect() }
    }
}

/// Parse `browser.json`; a missing or broken file (or a missing `deny`) keeps the defaults.
pub fn parse_policy(text: Option<&str>) -> BrowserPolicy {
    let Some(v) = text.and_then(|t| serde_json::from_str::<Value>(t).ok()) else { return BrowserPolicy::default() };
    let list = |key: &str| -> Option<Vec<String>> {
        v.get(key)?.as_array().map(|a| {
            a.iter().filter_map(|x| x.as_str()).map(|x| x.trim().to_ascii_lowercase()).filter(|x| !x.is_empty()).take(500).collect()
        })
    };
    BrowserPolicy { allow: list("allow").unwrap_or_default(), deny: list("deny").unwrap_or_else(|| BrowserPolicy::default().deny) }
}

/// "example.com" = the domain and its subdomains; "*.gov" = suffix; "*" = anything.
pub fn host_matches(host: &str, pattern: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    let p = pattern.trim_end_matches('.').to_ascii_lowercase();
    if p == "*" {
        return true;
    }
    if let Some(suffix) = p.strip_prefix('*') {
        return h.ends_with(suffix);
    }
    h == p || h.ends_with(&format!(".{p}"))
}

/// True when `ip` is an IPv4 address the Braavo browser must never reach: loopback,
/// RFC 1918 private, link-local (cloud metadata), unspecified, multicast, broadcast,
/// 0.0.0.0/8, CGNAT 100.64.0.0/10, 192.0.0.0/24, benchmarking 198.18.0.0/15 and the
/// reserved 240.0.0.0/4 block.
fn ipv4_is_blocked(ip: std::net::Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_broadcast() // redundant with a >= 240 below; kept for readability
        || a == 0
        || (a == 100 && (64..=127).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 240
}

/// The single pure IP-class check shared by literal hosts, resolved addresses and
/// redirect targets. IPv6 forms that hide an IPv4 address (mapped `::ffff:`,
/// compatible `::`, translated `::ffff:0:0/96`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`)
/// are judged by the embedded IPv4 address; local-use NAT64 `64:ff9b:1::/48` and
/// site-local `fec0::/10` are blocked outright.
pub fn ip_is_blocked(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => ipv4_is_blocked(v4),
        std::net::IpAddr::V6(v6) => {
            let s = v6.segments();
            let embedded = |hi: u16, lo: u16| std::net::Ipv4Addr::new((hi >> 8) as u8, hi as u8, (lo >> 8) as u8, lo as u8);
            v6.is_loopback()
                || v6.is_unspecified()
                || (s[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
                || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (s[0] & 0xff00) == 0xff00 // multicast
                || (s[0] & 0xffc0) == 0xfec0 // deprecated site-local fec0::/10
                || (s[0] == 0x64 && s[1] == 0xff9b && s[2] == 1) // local-use NAT64 64:ff9b:1::/48
                || (s[..4].iter().all(|x| *x == 0) && s[4] == 0xffff && s[5] == 0 && ipv4_is_blocked(embedded(s[6], s[7]))) // IPv4-translated ::ffff:0:a.b.c.d
                || v6.to_ipv4_mapped().is_some_and(ipv4_is_blocked)
                || (s[..6].iter().all(|x| *x == 0) && ipv4_is_blocked(embedded(s[6], s[7])))
                || (s[0] == 0x64 && s[1] == 0xff9b && s[2..6].iter().all(|x| *x == 0) && ipv4_is_blocked(embedded(s[6], s[7])))
                || (s[0] == 0x2002 && ipv4_is_blocked(embedded(s[1], s[2])))
        }
    }
}

/// Domain names that are local by construction (no DNS answer can make them public).
fn is_private_domain(domain: &str) -> bool {
    let h = domain.trim_end_matches('.').to_ascii_lowercase();
    h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h.ends_with(".internal") || !h.contains('.')
}

/// What the static (no-DNS) half of the policy learned about a URL.
#[derive(Debug, PartialEq)]
enum StaticVerdict {
    /// Literal public IP, already allowed by every list.
    Allowed,
    /// A domain that passed the static lists; its resolved addresses must still be checked.
    NeedsResolution(String),
}

/// Parse with the WHATWG parser (so `127.1`, `0x7f.1`, `0177.0.0.1`, `2130706433`,
/// `0x7f000001` all become their canonical IPv4) and judge the host from the parsed
/// `Host`, never from string pieces.
fn static_verdict(raw: &str, policy: &BrowserPolicy) -> Result<StaticVerdict, String> {
    let blocked_private = || "local and private addresses are blocked".to_string();
    let trimmed = raw.trim();
    let rest = trimmed.split_once("://").map(|(_, r)| r).unwrap_or(trimmed);
    if rest.split(['/', '?', '#']).next().unwrap_or("").contains('@') {
        return Err("URLs with credentials are blocked".into());
    }
    let url = url::Url::parse(trimmed).map_err(|_| "URL could not be parsed".to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("only http and https addresses are allowed".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("URLs with credentials are blocked".into());
    }
    let (host_text, domain) = match url.host() {
        None => return Err(blocked_private()),
        Some(url::Host::Ipv4(ip)) => {
            if ip_is_blocked(std::net::IpAddr::V4(ip)) {
                return Err(blocked_private());
            }
            (ip.to_string(), None)
        }
        Some(url::Host::Ipv6(ip)) => {
            if ip_is_blocked(std::net::IpAddr::V6(ip)) {
                return Err(blocked_private());
            }
            (ip.to_string(), None)
        }
        Some(url::Host::Domain(d)) => {
            let d = d.trim_end_matches('.').to_ascii_lowercase();
            if d.is_empty() || is_private_domain(&d) {
                return Err(blocked_private());
            }
            (d.clone(), Some(d))
        }
    };
    if let Some(p) = policy.deny.iter().find(|p| host_matches(&host_text, p)) {
        return Err(format!("blocked by the browser deny list ({p})"));
    }
    if !policy.allow.is_empty() && !policy.allow.iter().any(|p| host_matches(&host_text, p)) {
        return Err("not on the browser allow list".into());
    }
    Ok(match domain {
        Some(d) => StaticVerdict::NeedsResolution(d),
        None => StaticVerdict::Allowed,
    })
}

/// Static policy (WHATWG-parsed host, deny/allow lists, literal-IP classes), then
/// resolve-then-check: EVERY address the resolver returns for a domain must be public;
/// one private answer (mixed lists) blocks, and a resolver failure or an empty answer
/// fails closed. This is a point-in-time check, NOT a DNS-rebinding defence: the browser
/// may use its own resolver (or DoH) and connect to an address that differs from the one
/// checked here. The resolver is injected so tests never touch the network.
pub async fn policy_block_reason_resolved<R, Fut>(url: &str, policy: &BrowserPolicy, resolver: &R) -> Option<String>
where
    R: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<std::net::IpAddr>, String>>,
{
    policy_block_reason_with_timeout(url, policy, resolver, RESOLVE_TIMEOUT).await
}

/// `policy_block_reason_resolved` with an explicit resolution bound (tests use a short one).
async fn policy_block_reason_with_timeout<R, Fut>(url: &str, policy: &BrowserPolicy, resolver: &R, limit: Duration) -> Option<String>
where
    R: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<std::net::IpAddr>, String>>,
{
    match static_verdict(url, policy) {
        Err(reason) => Some(reason),
        Ok(StaticVerdict::Allowed) => None,
        Ok(StaticVerdict::NeedsResolution(domain)) => match tokio::time::timeout(limit, resolver(domain)).await {
            Ok(Ok(addrs)) if !addrs.is_empty() => {
                if addrs.iter().any(|ip| ip_is_blocked(*ip)) {
                    Some("host resolves to a local or private address".into())
                } else {
                    None
                }
            }
            Ok(Ok(_)) => Some("host could not be resolved".into()),
            Ok(Err(_)) | Err(_) => Some("host could not be resolved".into()),
        },
    }
}

/// Production resolver: the system resolver via tokio. Returns every address.
pub async fn system_resolver(host: String) -> Result<Vec<std::net::IpAddr>, String> {
    let addrs = tokio::net::lookup_host((host.as_str(), 443)).await.map_err(|e| format!("resolve failed: {e}"))?;
    Ok(addrs.map(|a| a.ip()).collect())
}

/// Bound on one name resolution so a slow resolver cannot stall the CDP event loop.
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);

/// Boxed future returned by a shared resolver.
type ResolveFuture = std::pin::Pin<Box<dyn std::future::Future<Output = Result<Vec<std::net::IpAddr>, String>> + Send>>;
/// A name resolver shareable across the interceptor and page checks.
pub type SharedResolver = std::sync::Arc<dyn Fn(String) -> ResolveFuture + Send + Sync>;

/// The production resolver as a `SharedResolver`.
pub fn system_shared_resolver() -> SharedResolver {
    std::sync::Arc::new(|host| Box::pin(system_resolver(host)))
}

/// How long a resolution result (allow OR block) is reused per host, so the many
/// sub-requests of one page do not each pay a lookup.
pub const RESOLVE_CACHE_TTL: Duration = Duration::from_secs(30);
/// Bound on remembered hosts (cleared wholesale when full).
const RESOLVE_CACHE_MAX: usize = 1024;

/// One remembered resolution: when it was made and what it answered.
type CachedResolution = (std::time::Instant, Result<Vec<std::net::IpAddr>, String>);

/// Per-host resolution cache with a short TTL. Caches failures too.
pub struct ResolveCache {
    inner: SharedResolver,
    ttl: Duration,
    entries: std::sync::Mutex<std::collections::HashMap<String, CachedResolution>>,
}

impl ResolveCache {
    pub fn new(inner: SharedResolver, ttl: Duration) -> Self {
        ResolveCache { inner, ttl, entries: std::sync::Mutex::new(std::collections::HashMap::new()) }
    }

    /// Resolve `host`, reusing a result younger than the TTL. The lock is never held
    /// across the lookup.
    pub async fn resolve(&self, host: String) -> Result<Vec<std::net::IpAddr>, String> {
        let key = host.trim_end_matches('.').to_ascii_lowercase();
        if let Ok(map) = self.entries.lock() {
            if let Some((at, result)) = map.get(&key) {
                if at.elapsed() < self.ttl {
                    return result.clone();
                }
            }
        }
        let result = (self.inner)(host).await;
        if let Ok(mut map) = self.entries.lock() {
            if map.len() >= RESOLVE_CACHE_MAX {
                map.clear();
            }
            map.insert(key, (std::time::Instant::now(), result.clone()));
        }
        result
    }
}

/// Verdict for a navigate request, BEFORE the token is spent: non-http(s) is a hard
/// deny, then the static policy and resolve-then-check. `Some(reason)` = refuse.
pub async fn navigate_precheck<R, Fut>(url: Option<&str>, policy: &BrowserPolicy, resolver: &R) -> Option<String>
where
    R: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<std::net::IpAddr>, String>>,
{
    if !is_safe_http_url(url) {
        return Some("non-http(s) navigation blocked".into());
    }
    policy_block_reason_resolved(url.unwrap_or(""), policy, resolver).await
}

/// Verdict for the address a page is ON (after a navigate, or before a read/action):
/// `about:blank` (the neutral page) is fine, anything else must be http(s) and pass the
/// policy with resolution. `Some(reason)` = refuse and move the page away.
pub async fn landed_verdict<R, Fut>(url: Option<&str>, policy: &BrowserPolicy, resolver: &R) -> Option<String>
where
    R: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<std::net::IpAddr>, String>>,
{
    let Some(u) = url else { return Some("page address unavailable".into()) };
    if u.trim() == "about:blank" {
        return None;
    }
    if !is_safe_http_url(Some(u)) {
        return Some("page is off http(s)".into());
    }
    policy_block_reason_resolved(u, policy, resolver).await.map(|r| format!("page address blocked: {r}"))
}

/// What the host does with a page before a read or action.
#[derive(Debug, PartialEq)]
pub enum PageGate {
    /// The page address is allowed: run the action.
    Proceed,
    /// The page sits on a blocked address (already parked on about:blank): refuse, keep the session.
    Refuse(String),
    /// The address could not be judged: refuse and drop the session (fail-closed).
    Drop(String),
}

/// Decide whether a read/action may run on the connection's current page.
pub async fn gate_page(conn: &mut CdpConnection) -> PageGate {
    match conn.check_page().await {
        Ok(None) => PageGate::Proceed,
        Ok(Some(reason)) => PageGate::Refuse(reason),
        Err(e) => PageGate::Drop(e),
    }
}

/// The `browser_connect` decision sequence: open a GUARDED connection (request
/// interception on, or the connect fails), then judge the page it is already on; a
/// blocked page is parked on about:blank and its reason returned for the audit trail.
/// A failed page check fails the connect.
pub async fn connect_checked(ws_url: &str, policy: BrowserPolicy, resolver: SharedResolver) -> Result<(CdpConnection, Option<String>), String> {
    let mut conn = CdpConnection::connect_guarded_with(ws_url, policy, resolver).await?;
    let parked = conn.check_page().await?;
    Ok((conn, parked))
}

/// The CDP answer to one `Fetch.requestPaused` event.
#[derive(Debug, Clone, PartialEq)]
pub struct FetchCommand {
    pub method: &'static str,
    pub params: Value,
}

/// Pure decision for a `Fetch.requestPaused` event JSON: allowed → `Fetch.continueRequest`,
/// blocked / malformed → `Fetch.failRequest` (`BlockedByClient`). A malformed event with no
/// usable request id yields `None` (nothing can be answered).
#[allow(dead_code)] // kept for the unbound path; handle_event uses fetch_paused_decision_bound
pub async fn fetch_paused_decision<R, Fut>(event: &Value, policy: &BrowserPolicy, resolver: &R) -> Option<FetchCommand>
where
    R: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<std::net::IpAddr>, String>>,
{
    fetch_paused_decision_bound(event, policy, None, 0, resolver).await
}

/// `fetch_paused_decision` plus the BIL-09 site-session egress limit: with a bound grant a
/// request outside the consented origins is failed before any name resolution.
pub async fn fetch_paused_decision_bound<R, Fut>(event: &Value, policy: &BrowserPolicy, session: Option<&crate::site_session::SiteSessionGrant>, now_ms: u64, resolver: &R) -> Option<FetchCommand>
where
    R: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<std::net::IpAddr>, String>>,
{
    let params = event.get("params")?;
    let request_id = params.get("requestId").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let url = params.get("request").and_then(|r| r.get("url")).and_then(Value::as_str);
    let blocked = match url {
        Some(u) if session.is_some_and(|g| g.egress_block(u, now_ms).is_some()) => true,
        Some(u) => policy_block_reason_resolved(u, policy, resolver).await.is_some(),
        None => true,
    };
    Some(if blocked {
        FetchCommand { method: "Fetch.failRequest", params: json!({ "requestId": request_id, "errorReason": "BlockedByClient" }) }
    } else {
        FetchCommand { method: "Fetch.continueRequest", params: json!({ "requestId": request_id }) }
    })
}

/// A Chromium-family browser to run with the Braavo profile (Chrome, Chromium, Edge, Brave).
pub fn chromium_candidates() -> Vec<std::path::PathBuf> {
    let mut out = vec![];
    #[cfg(target_os = "macos")]
    for app in ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"] {
        out.push(std::path::PathBuf::from(format!("/Applications/{app}.app/Contents/MacOS/{app}")));
    }
    #[cfg(target_os = "windows")]
    for base in [std::env::var("ProgramFiles").ok(), std::env::var("ProgramFiles(x86)").ok(), std::env::var("LOCALAPPDATA").ok()].into_iter().flatten() {
        out.push(std::path::PathBuf::from(&base).join("Google\\Chrome\\Application\\chrome.exe"));
        out.push(std::path::PathBuf::from(&base).join("Microsoft\\Edge\\Application\\msedge.exe"));
    }
    #[cfg(target_os = "linux")]
    for bin in ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"] {
        out.push(std::path::PathBuf::from(bin));
    }
    out
}

/// Arguments for a separate, login-scoped profile with a loopback DevTools port the
/// browser picks itself (written to `DevToolsActivePort` in the profile).
pub fn launch_args(profile: &std::path::Path) -> Vec<String> {
    vec![
        format!("--user-data-dir={}", profile.display()),
        "--remote-debugging-address=127.0.0.1".into(),
        "--remote-debugging-port=0".into(),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "about:blank".into(),
    ]
}

/// Poll `DevToolsActivePort` (first line = port) until the browser has written it.
pub async fn wait_devtools_port(profile: &std::path::Path, timeout: Duration) -> Result<u16, String> {
    let file = profile.join("DevToolsActivePort");
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Ok(text) = std::fs::read_to_string(&file) {
            if let Some(port) = text.lines().next().and_then(|l| l.trim().parse::<u16>().ok()).filter(|p| *p > 0) {
                return Ok(port);
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return Err("the browser did not open its DevTools port".into());
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

#[cfg(test)]
mod tests {
    const MAX_TEST_TTL: u64 = 3_600_000;

    #[test]
    fn braavo_browser_policy_blocks_private_deny_and_off_allow_list() {
        let def = BrowserPolicy::default();
        assert_eq!(policy_block_reason("https://example.com/pricing", &def), None);
        for url in ["http://localhost:3000", "http://127.0.0.1/", "http://169.254.169.254/latest", "http://10.0.0.1", "http://[::1]:8080/", "http://router.local", "http://intranet/",
            "http://[::ffff:7f00:1]/", "http://[::7f00:1]/", "http://[64:ff9b::a9fe:a9fe]/", "http://[2002:c0a8:101::1]/", "http://[ff02::1]/",
            "http://[::ffff:0:a00:1]/", "http://[::ffff:0:127.0.0.1]/", "http://[64:ff9b:1::1]/", "http://[64:ff9b:1:ffff::8.8.8.8]/", "http://[fec0::1]/", "http://[feff::1]/"] {
            assert!(policy_block_reason(url, &def).unwrap().contains("private"), "{url}");
        }
        assert!(policy_block_reason("https://user:pw@example.com", &def).unwrap().contains("credentials"));
        assert_eq!(policy_block_reason("http://[2606:4700::1111]/", &def), None);
        assert_eq!(policy_block_reason("http://[64:ff9b::808:808]/", &def), None);
        // translated / local-use forms carrying a PUBLIC address: only the /48 and site-local are blanket-blocked
        assert_eq!(policy_block_reason("http://[::ffff:0:808:808]/", &def), None);
        assert_eq!(policy_block_reason("http://[64:fe9b:1::1]/", &def), None);
        assert!(policy_block_reason("https://www.paypal.com/signin", &def).unwrap().contains("deny list (paypal.com)"));
        assert!(policy_block_reason("https://www.turkiye.gov.tr", &def).unwrap().contains("deny list"));
        let allow = parse_policy(Some(r#"{"allow":["Rival.example"],"deny":[]}"#));
        assert_eq!(policy_block_reason("https://docs.rival.example/x", &allow), None);
        assert!(policy_block_reason("https://other.example", &allow).unwrap().contains("allow list"));
        assert_eq!(parse_policy(Some("{broken")), BrowserPolicy::default());
        assert_eq!(parse_policy(Some(r#"{"allow":["a.com"]}"#)).deny, BrowserPolicy::default().deny);
    }

    #[test]
    fn braavo_browser_blocks_whatwg_ip_forms_and_new_ranges() {
        let def = BrowserPolicy::default();
        for url in ["http://127.1/", "http://0x7f.1/", "http://0177.0.0.1/", "http://2130706433/", "http://0x7f000001/",
            "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://0/", "http://0.0.0.0/", "http://169.254.169.254/",
            "http://100.64.0.1/", "http://198.18.0.1/", "http://198.19.255.254/", "http://192.0.0.8/", "http://240.0.0.1/",
            "http://255.255.255.255/", "http://localhost./", "http://LOCALHOST/", "http://0.1.2.3/", "http://[::]/"] {
            assert!(policy_block_reason(url, &def).is_some(), "{url} must be blocked");
        }
        for url in ["https://example.com/", "http://8.8.8.8/", "http://198.20.0.1/", "http://192.0.1.1/"] {
            assert_eq!(policy_block_reason(url, &def), None, "{url} must pass the static check");
        }
        assert!(policy_block_reason("http://@example.com/", &def).unwrap().contains("credentials"));
        assert!(policy_block_reason("ftp://example.com/", &def).is_some());
    }

    fn run<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap().block_on(f)
    }

    fn fake(answer: Result<Vec<std::net::IpAddr>, String>) -> impl Fn(String) -> std::future::Ready<Result<Vec<std::net::IpAddr>, String>> {
        move |_| std::future::ready(answer.clone())
    }

    fn ip(s: &str) -> std::net::IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn braavo_browser_blocks_names_that_resolve_to_private_addresses() {
        let def = BrowserPolicy::default();
        let url = "https://public-looking.example/";
        assert_eq!(run(policy_block_reason_resolved(url, &def, &fake(Ok(vec![ip("93.184.216.34")])))), None);
        assert!(run(policy_block_reason_resolved(url, &def, &fake(Ok(vec![ip("10.0.0.5")])))).unwrap().contains("private"));
        assert!(run(policy_block_reason_resolved(url, &def, &fake(Ok(vec![ip("93.184.216.34"), ip("10.0.0.5")])))).is_some());
        assert!(run(policy_block_reason_resolved(url, &def, &fake(Ok(vec![ip("93.184.216.34"), ip("::ffff:127.0.0.1")])))).is_some());
        assert!(run(policy_block_reason_resolved(url, &def, &fake(Err("nxdomain".into())))).is_some());
        assert!(run(policy_block_reason_resolved(url, &def, &fake(Ok(vec![])))).is_some());
        // literal IPs never reach the resolver; a static block short-circuits too
        assert!(run(policy_block_reason_resolved("http://0x7f.1/", &def, &fake(Ok(vec![ip("8.8.8.8")])))).is_some());
        assert_eq!(run(policy_block_reason_resolved("http://8.8.8.8/", &def, &fake(Err("unused".into())))), None);
    }

    #[test]
    fn braavo_browser_fetch_paused_decides_continue_or_fail() {
        let def = BrowserPolicy::default();
        let ev = |url: &str| json!({ "method": "Fetch.requestPaused", "params": { "requestId": "r1", "request": { "url": url }, "resourceType": "Document" } });
        let public = fake(Ok(vec![ip("93.184.216.34")]));
        let fail = run(fetch_paused_decision(&ev("http://169.254.169.254/latest"), &def, &public)).unwrap();
        assert_eq!(fail.method, "Fetch.failRequest");
        assert_eq!(fail.params, json!({ "requestId": "r1", "errorReason": "BlockedByClient" }));
        let ok = run(fetch_paused_decision(&ev("https://example.com/next"), &def, &public)).unwrap();
        assert_eq!(ok.method, "Fetch.continueRequest");
        assert_eq!(ok.params, json!({ "requestId": "r1" }));
        // a public-looking name that resolves private is failed
        let private = fake(Ok(vec![ip("10.0.0.5")]));
        assert_eq!(run(fetch_paused_decision(&ev("https://example.com/"), &def, &private)).unwrap().method, "Fetch.failRequest");
        // malformed: missing url -> fail; missing request id -> nothing to answer
        let no_url = json!({ "method": "Fetch.requestPaused", "params": { "requestId": "r2" } });
        assert_eq!(run(fetch_paused_decision(&no_url, &def, &public)).unwrap().method, "Fetch.failRequest");
        assert!(run(fetch_paused_decision(&json!({ "params": {} }), &def, &public)).is_none());
        assert!(run(fetch_paused_decision(&json!("garbage"), &def, &public)).is_none());
    }

    // ── fake DevTools endpoint (127.0.0.1, in-process) ────────────────────────

    type Script = Box<dyn Fn(&Value) -> (Vec<Value>, bool) + Send>;
    type FakeLog = std::sync::Arc<std::sync::Mutex<Vec<Value>>>;

    fn reply_ok(req: &Value) -> Value {
        json!({ "id": req["id"], "result": {} })
    }

    /// Accepts ONE websocket client; logs every request, answers via `script`
    /// (frames to send back, then whether to close the socket).
    async fn fake_cdp(script: Script) -> (String, FakeLog, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/devtools/page/x", listener.local_addr().unwrap());
        let log: FakeLog = Default::default();
        let log2 = log.clone();
        let handle = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            while let Some(Ok(msg)) = ws.next().await {
                let Message::Text(t) = msg else { continue };
                let req: Value = serde_json::from_str(&t).unwrap();
                log2.lock().unwrap().push(req.clone());
                let (frames, close) = script(&req);
                for f in frames {
                    let _ = ws.send(Message::Text(f.to_string().into())).await;
                }
                if close {
                    let _ = ws.close(None).await;
                    break;
                }
            }
        });
        (url, log, handle)
    }

    fn methods(log: &FakeLog) -> Vec<String> {
        log.lock().unwrap().iter().filter_map(|r| r["method"].as_str().map(str::to_string)).collect()
    }

    fn shared(answer: Result<Vec<std::net::IpAddr>, String>) -> SharedResolver {
        std::sync::Arc::new(move |_| {
            let a = answer.clone();
            Box::pin(async move { a })
        })
    }

    fn paused(id: &str, url: &str) -> Value {
        json!({ "method": "Fetch.requestPaused", "params": { "requestId": id, "request": { "url": url }, "resourceType": "Fetch" } })
    }

    /// Run a socket test with an overall bound: a broken production path (for example a
    /// missing `Fetch.enable`, so the fake server never closes) fails the test instead of hanging CI.
    fn rt_bounded<F: std::future::Future<Output = ()>>(f: F) {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async { tokio::time::timeout(Duration::from_secs(30), f).await.expect("test timed out (a bounded wait expired)") });
    }

    /// Join the fake server, bounded.
    async fn join_server(srv: tokio::task::JoinHandle<()>) {
        let _ = tokio::time::timeout(Duration::from_secs(5), srv).await.expect("fake server did not finish");
    }

    /// Paused-clock runtime: sleeps advance instantly, so a lookup that never answers is judged by the
    /// production timeout constant itself.
    fn paused_rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().unwrap()
    }

    #[test]
    fn braavo_browser_connect_guarded_fails_when_fetch_enable_fails() {
        rt_bounded(async {
            let (url, _log, _srv) = fake_cdp(Box::new(|req| {
                if req["method"] == "Fetch.enable" {
                    (vec![json!({ "id": req["id"], "error": { "message": "nope" } })], false)
                } else {
                    (vec![reply_ok(req)], false)
                }
            }))
            .await;
            let err = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.err().expect("must fail closed");
            assert!(err.contains("request interception unavailable"), "{err}");
        });
    }

    #[test]
    fn braavo_browser_connect_guarded_intercepts_every_resource_type() {
        rt_bounded(async {
            let (url, log, srv) = fake_cdp(Box::new(|req| (vec![reply_ok(req)], false))).await;
            let conn = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.unwrap();
            drop(conn);
            join_server(srv).await;
            let log = log.lock().unwrap();
            let enable = log.iter().find(|r| r["method"] == "Fetch.enable").expect("Fetch.enable must be sent on connect");
            let patterns = enable["params"]["patterns"].as_array().unwrap();
            assert_eq!(patterns.len(), 1, "{patterns:?}");
            assert_eq!(patterns[0]["urlPattern"], "*");
            assert_eq!(patterns[0]["requestStage"], "Request");
            assert!(patterns[0].get("resourceType").is_none(), "no resource-type filter: {patterns:?}");
        });
    }

    #[test]
    fn braavo_browser_paused_requests_are_failed_or_continued_on_the_socket() {
        rt_bounded(async {
            let (url, log, srv) = fake_cdp(Box::new(|req| {
                if req["method"] == "Fetch.enable" {
                    (vec![paused("bad", "http://169.254.169.254/latest"), paused("good", "https://example.com/a.js"), reply_ok(req)], false)
                } else {
                    (vec![reply_ok(req)], false)
                }
            }))
            .await;
            let conn = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("93.184.216.34")]))).await.unwrap();
            drop(conn);
            join_server(srv).await;
            let log = log.lock().unwrap();
            let fail = log.iter().find(|r| r["method"] == "Fetch.failRequest").expect("private address must be failed");
            assert_eq!(fail["params"], json!({ "requestId": "bad", "errorReason": "BlockedByClient" }));
            let cont = log.iter().find(|r| r["method"] == "Fetch.continueRequest").expect("public address must continue");
            assert_eq!(cont["params"], json!({ "requestId": "good" }));
        });
    }

    #[test]
    fn braavo_browser_unanswerable_paused_event_is_recorded() {
        rt_bounded(async {
            let (url, _log, _srv) = fake_cdp(Box::new(|req| {
                if req["method"] == "Fetch.enable" {
                    (vec![json!({ "method": "Fetch.requestPaused", "params": {} }), reply_ok(req)], false)
                } else {
                    (vec![reply_ok(req)], false)
                }
            }))
            .await;
            let mut conn = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.unwrap();
            let errs = conn.take_event_errors();
            assert_eq!(errs.len(), 1, "{errs:?}");
            assert!(errs[0].contains("could not be answered"), "{errs:?}");
            assert!(conn.take_event_errors().is_empty(), "drained");
        });
    }

    #[test]
    fn bil09_bound_session_fails_requests_outside_the_consented_origins() {
        use crate::site_session::SiteSessionGrant;
        let def = BrowserPolicy::default();
        let g = SiteSessionGrant::new("https://app.example.com", &["https://cdn.example.net"], 1_000, 60_000).unwrap();
        let ev = |url: &str| json!({ "method": "Fetch.requestPaused", "params": { "requestId": "r1", "request": { "url": url } } });
        // a resolver that must never be asked for a refused origin
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c2 = calls.clone();
        let unused = move |_h: String| { c2.fetch_add(1, std::sync::atomic::Ordering::SeqCst); async { Ok::<Vec<std::net::IpAddr>, String>(vec![ip("93.184.216.34")]) } };
        let out = run(fetch_paused_decision_bound(&ev("https://other.example.org/"), &def, Some(&g), 2_000, &unused)).unwrap();
        assert_eq!(out.method, "Fetch.failRequest");
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0, "a refused origin must not reach name resolution (the policy alone would pass it)");
        let public = fake(Ok(vec![ip("93.184.216.34")]));
        for ok_url in ["https://app.example.com/x", "https://cdn.example.net/a.js"] {
            assert_eq!(run(fetch_paused_decision_bound(&ev(ok_url), &def, Some(&g), 2_000, &public)).unwrap().method, "Fetch.continueRequest");
        }
        // the existing URL policy still applies inside the consented origin
        let private = fake(Ok(vec![ip("10.0.0.5")]));
        assert_eq!(run(fetch_paused_decision_bound(&ev("https://app.example.com/"), &def, Some(&g), 2_000, &private)).unwrap().method, "Fetch.failRequest");
        // expired grant refuses even the consented origin
        assert_eq!(run(fetch_paused_decision_bound(&ev("https://app.example.com/"), &def, Some(&g), 61_000, &public)).unwrap().method, "Fetch.failRequest");
        // no grant bound: unchanged behaviour
        assert_eq!(run(fetch_paused_decision_bound(&ev("https://other.example.org/"), &def, None, 0, &public)).unwrap().method, "Fetch.continueRequest");
    }

    #[test]
    fn bil09_binding_needs_a_guarded_connection_and_revocation_blocks_page_checks() {
        use crate::site_session::SiteSessionGrant;
        rt_bounded(async {
            let href = std::sync::Arc::new(std::sync::Mutex::new("https://other.example.org/".to_string()));
            let h2 = href.clone();
            let (url, log, srv) = fake_cdp(Box::new(move |req| {
                if req["method"] == "Runtime.evaluate" {
                    let v = h2.lock().unwrap().clone();
                    (vec![json!({ "id": req["id"], "result": { "result": { "type": "string", "value": v } } })], false)
                } else {
                    (vec![reply_ok(req)], false)
                }
            }))
            .await;
            let grant = || SiteSessionGrant::new("https://app.example.com", &[], now_ms(), MAX_TEST_TTL).unwrap();
            let (url2, _log2, srv2) = fake_cdp(Box::new(|req| (vec![reply_ok(req)], false))).await;
            let mut unguarded = CdpConnection::connect(&url2).await.unwrap();
            assert!(unguarded.bind_site_session(grant()).is_err(), "unguarded connection cannot hold a site session");
            drop(unguarded);
            join_server(srv2).await;
            let mut conn = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.unwrap();
            conn.bind_site_session(grant()).unwrap();
            // a page on another origin is refused and parked on about:blank
            let reason = conn.check_page().await.unwrap().expect("page outside the site must be refused");
            assert!(reason.contains("outside the consented site session"), "{reason}");
            *href.lock().unwrap() = "https://app.example.com/home".to_string();
            assert_eq!(conn.check_page().await.unwrap(), None);
            conn.revoke_site_session();
            assert!(conn.check_page().await.unwrap().is_some(), "revoked session refuses the consented page too");
            drop(conn);
            let _ = log;
            join_server(srv).await;
        });
    }

    #[test]
    fn braavo_browser_reply_send_failure_is_recorded_not_swallowed() {
        rt_bounded(async {
            // the server closes right after answering Fetch.enable
            let (url, _log, srv) = fake_cdp(Box::new(|req| (vec![reply_ok(req)], req["method"] == "Fetch.enable"))).await;
            let mut conn = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.unwrap();
            join_server(srv).await;
            // observe the close so the client socket is definitely closed
            while let Ok(Some(Ok(_))) = tokio::time::timeout(Duration::from_secs(2), conn.ws.next()).await {}
            conn.handle_event(&paused("late", "https://example.com/")).await;
            let errs = conn.take_event_errors();
            assert_eq!(errs.len(), 1, "{errs:?}");
            assert!(errs[0].contains("Fetch.continueRequest could not be sent"), "{errs:?}");
        });
    }

    #[test]
    fn braavo_browser_check_page_blocks_and_parks_a_private_page() {
        rt_bounded(async {
            let href = std::sync::Arc::new(std::sync::Mutex::new("http://169.254.169.254/latest".to_string()));
            let h2 = href.clone();
            let (url, log, srv) = fake_cdp(Box::new(move |req| {
                if req["method"] == "Runtime.evaluate" {
                    let v = h2.lock().unwrap().clone();
                    (vec![json!({ "id": req["id"], "result": { "result": { "type": "string", "value": v } } })], false)
                } else {
                    (vec![reply_ok(req)], false)
                }
            }))
            .await;
            let mut conn = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.unwrap();
            let reason = conn.check_page().await.unwrap().expect("metadata page must be refused");
            assert!(reason.contains("page address blocked"), "{reason}");
            *href.lock().unwrap() = "https://example.com/".into();
            assert_eq!(conn.check_page().await.unwrap(), None);
            drop(conn);
            join_server(srv).await;
            let nav: Vec<Value> = log.lock().unwrap().iter().filter(|r| r["method"] == "Page.navigate").cloned().collect();
            assert_eq!(nav.len(), 1, "only the blocked page is parked: {nav:?}");
            assert_eq!(nav[0]["params"]["url"], "about:blank");
            assert!(methods(&log).contains(&"Fetch.enable".to_string()));
        });
    }

    #[test]
    fn braavo_browser_resolve_cache_reuses_results_within_the_ttl() {
        rt_bounded(async {
            let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let c2 = calls.clone();
            let inner: SharedResolver = std::sync::Arc::new(move |_| {
                c2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Box::pin(async { Ok(vec!["10.0.0.9".parse().unwrap()]) })
            });
            let cache = ResolveCache::new(inner.clone(), Duration::from_secs(30));
            assert!(cache.resolve("a.example".into()).await.is_ok());
            assert!(cache.resolve("A.example.".into()).await.is_ok(), "key is normalised");
            assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1, "block decisions are cached too");
            assert!(cache.resolve("b.example".into()).await.is_ok());
            assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
            let stale = ResolveCache::new(inner, Duration::ZERO);
            stale.resolve("a.example".into()).await.unwrap();
            stale.resolve("a.example".into()).await.unwrap();
            assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 4, "expired entries are re-resolved");
        });
    }

    #[test]
    fn braavo_browser_navigate_precheck_denies_scheme_policy_and_private_resolution() {
        let def = BrowserPolicy::default();
        let public = fake(Ok(vec![ip("93.184.216.34")]));
        assert_eq!(run(navigate_precheck(Some("https://example.com/"), &def, &public)), None);
        assert_eq!(run(navigate_precheck(Some("file:///etc/passwd"), &def, &public)).unwrap(), "non-http(s) navigation blocked");
        assert_eq!(run(navigate_precheck(None, &def, &public)).unwrap(), "non-http(s) navigation blocked");
        assert!(run(navigate_precheck(Some("http://10.0.0.1/"), &def, &public)).unwrap().contains("private"));
        assert!(run(navigate_precheck(Some("https://www.paypal.com/"), &def, &public)).unwrap().contains("deny list"));
        assert!(run(navigate_precheck(Some("https://example.com/"), &def, &fake(Ok(vec![ip("10.0.0.5")])))).unwrap().contains("resolves to a local"));
        assert!(run(navigate_precheck(Some("https://example.com/"), &def, &fake(Err("down".into())))).unwrap().contains("could not be resolved"));
    }

    #[test]
    fn braavo_browser_landed_verdict_judges_the_page_address() {
        let def = BrowserPolicy::default();
        let public = fake(Ok(vec![ip("93.184.216.34")]));
        assert_eq!(run(landed_verdict(Some("https://example.com/x"), &def, &public)), None);
        assert_eq!(run(landed_verdict(Some("about:blank"), &def, &public)), None, "the neutral page is allowed");
        assert_eq!(run(landed_verdict(Some("file:///etc/passwd"), &def, &public)).unwrap(), "page is off http(s)");
        assert_eq!(run(landed_verdict(Some("chrome://settings"), &def, &public)).unwrap(), "page is off http(s)");
        assert_eq!(run(landed_verdict(None, &def, &public)).unwrap(), "page address unavailable");
        let blocked = run(landed_verdict(Some("http://169.254.169.254/"), &def, &public)).unwrap();
        assert!(blocked.starts_with("page address blocked:") && blocked.contains("private"), "{blocked}");
        assert!(run(landed_verdict(Some("https://example.com/"), &def, &fake(Ok(vec![ip("192.168.1.1")])))).unwrap().contains("page address blocked"));
    }

    #[test]
    fn braavo_browser_blocks_unique_local_ipv6_and_keeps_the_boundaries() {
        for blocked in ["fd00::1", "fc00::1", "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "fc12:3456::9"] {
            assert!(ip_is_blocked(ip(blocked)), "{blocked} is unique-local (fc00::/7)");
        }
        for open in ["fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "fe00::1", "2606:4700::1111"] {
            assert!(!ip_is_blocked(ip(open)), "{open} is outside every blocked class");
        }
        let def = BrowserPolicy::default();
        assert!(policy_block_reason("http://[fd00::1]/", &def).is_some());
    }

    #[test]
    fn braavo_browser_blocks_link_local_ipv6_and_keeps_the_boundaries() {
        for blocked in ["fe80::1", "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "fe80::a9fe:a9fe"] {
            assert!(ip_is_blocked(ip(blocked)), "{blocked} is link-local (fe80::/10)");
        }
        assert!(!ip_is_blocked(ip("fe7f:ffff::1")), "just below fe80::/10");
        let def = BrowserPolicy::default();
        assert!(policy_block_reason("http://[fe80::1]/", &def).is_some());
    }

    #[test]
    fn braavo_browser_blocks_ipv4_multicast() {
        for blocked in ["224.0.0.0", "224.0.0.1", "239.255.255.250", "239.255.255.255"] {
            assert!(ipv4_is_blocked(blocked.parse().unwrap()), "{blocked} is multicast (224.0.0.0/4)");
        }
        assert!(!ipv4_is_blocked("223.255.255.255".parse().unwrap()), "just below multicast");
    }

    #[test]
    fn braavo_browser_resolution_timeout_is_a_refusal_not_an_allow() {
        rt_bounded(async {
            let def = BrowserPolicy::default();
            // A resolver that never answers, with a public answer it would give "later".
            let hang = |_h: String| async {
                tokio::time::sleep(Duration::from_secs(3600)).await;
                Ok::<_, String>(vec![ip("93.184.216.34")])
            };
            let reason = policy_block_reason_with_timeout("https://example.com/", &def, &hang, Duration::from_millis(40)).await;
            assert_eq!(reason.as_deref(), Some("host could not be resolved"), "a timed-out lookup must refuse");
            // The production entry points are judged by the paused-clock test below.
            assert!(RESOLVE_TIMEOUT <= Duration::from_secs(10), "resolution bound stays short");
        });
    }

    #[test]
    fn braavo_browser_resolve_cache_ttl_is_short_and_wired_into_connect_guarded() {
        assert!(RESOLVE_CACHE_TTL <= Duration::from_secs(30), "rebinding window is bounded by the TTL");
        rt_bounded(async {
            let (url, _log, srv) = fake_cdp(Box::new(|req| (vec![reply_ok(req)], false))).await;
            let conn = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.unwrap();
            let ttl = conn.guard.as_ref().expect("guarded connection has a guard").cache.ttl;
            assert!(ttl <= Duration::from_secs(30), "the cache connect_guarded builds uses a short TTL, got {ttl:?}");
            assert!(ttl > Duration::ZERO, "cache stays enabled");
            drop(conn);
            join_server(srv).await;
        });
    }

    #[test]
    fn braavo_browser_connect_checked_enables_interception_and_parks_a_blocked_page() {
        rt_bounded(async {
            let (url, log, srv) = fake_cdp(Box::new(|req| {
                if req["method"] == "Runtime.evaluate" {
                    (vec![json!({ "id": req["id"], "result": { "result": { "type": "string", "value": "http://10.1.2.3/admin" } } })], false)
                } else {
                    (vec![reply_ok(req)], false)
                }
            }))
            .await;
            let (conn, parked) = connect_checked(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.unwrap();
            assert!(parked.expect("blocked page reported").contains("page address blocked"));
            assert!(conn.guard.is_some());
            drop(conn);
            join_server(srv).await;
            let m = methods(&log);
            assert!(m.contains(&"Fetch.enable".to_string()), "interception must be on: {m:?}");
            let nav: Vec<Value> = log.lock().unwrap().iter().filter(|r| r["method"] == "Page.navigate").cloned().collect();
            assert_eq!(nav.len(), 1, "{nav:?}");
            assert_eq!(nav[0]["params"]["url"], "about:blank");
        });
    }

    #[test]
    fn braavo_browser_connect_checked_fails_the_connect_when_interception_or_page_check_fails() {
        rt_bounded(async {
            let (url, _l, _s) = fake_cdp(Box::new(|req| {
                if req["method"] == "Fetch.enable" {
                    (vec![json!({ "id": req["id"], "error": { "message": "nope" } })], false)
                } else {
                    (vec![reply_ok(req)], false)
                }
            }))
            .await;
            assert!(connect_checked(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.is_err());
            // Interception ok, but the page address cannot be read: the connect fails (no fail-open).
            let (url, _l, _s) = fake_cdp(Box::new(|req| {
                if req["method"] == "Runtime.evaluate" {
                    (vec![json!({ "id": req["id"], "error": { "message": "no context" } })], false)
                } else {
                    (vec![reply_ok(req)], false)
                }
            }))
            .await;
            assert!(connect_checked(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.is_err());
        });
    }

    #[test]
    fn braavo_browser_gate_page_proceeds_refuses_or_drops() {
        rt_bounded(async {
            let href = std::sync::Arc::new(std::sync::Mutex::new("https://example.com/".to_string()));
            let fail = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let (h2, f2) = (href.clone(), fail.clone());
            let (url, _log, srv) = fake_cdp(Box::new(move |req| {
                if req["method"] == "Runtime.evaluate" {
                    if f2.load(std::sync::atomic::Ordering::SeqCst) {
                        return (vec![json!({ "id": req["id"], "error": { "message": "boom" } })], false);
                    }
                    let v = h2.lock().unwrap().clone();
                    (vec![json!({ "id": req["id"], "result": { "result": { "type": "string", "value": v } } })], false)
                } else {
                    (vec![reply_ok(req)], false)
                }
            }))
            .await;
            let mut conn = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("8.8.8.8")]))).await.unwrap();
            assert_eq!(gate_page(&mut conn).await, PageGate::Proceed);
            *href.lock().unwrap() = "http://192.168.0.1/".into();
            assert!(matches!(gate_page(&mut conn).await, PageGate::Refuse(r) if r.contains("page address blocked")));
            fail.store(true, std::sync::atomic::Ordering::SeqCst);
            assert!(matches!(gate_page(&mut conn).await, PageGate::Drop(_)), "an unjudgeable page must not proceed");
            drop(conn);
            join_server(srv).await;
        });
    }

    #[test]
    fn braavo_browser_production_entry_points_bound_a_hanging_lookup_by_resolve_timeout() {
        paused_rt().block_on(async {
            let def = BrowserPolicy::default();
            // never answers (and would say "public" if it ever did)
            let hang = |_h: String| async {
                tokio::time::sleep(Duration::from_secs(3600)).await;
                Ok::<_, String>(vec![ip("93.184.216.34")])
            };
            let t0 = tokio::time::Instant::now();
            let pre = navigate_precheck(Some("https://example.com/"), &def, &hang).await;
            assert_eq!(pre.as_deref(), Some("host could not be resolved"), "the precheck must refuse, not wait for the lookup");
            let waited = t0.elapsed();
            assert!(waited >= RESOLVE_TIMEOUT && waited < RESOLVE_TIMEOUT + Duration::from_secs(1), "precheck waited {waited:?}, expected RESOLVE_TIMEOUT");
            let t1 = tokio::time::Instant::now();
            let landed = landed_verdict(Some("https://example.com/"), &def, &hang).await;
            assert!(landed.unwrap().contains("could not be resolved"));
            let waited = t1.elapsed();
            assert!(waited >= RESOLVE_TIMEOUT && waited < RESOLVE_TIMEOUT + Duration::from_secs(1), "landed check waited {waited:?}, expected RESOLVE_TIMEOUT");
        });
    }

    #[test]
    fn braavo_browser_landed_verdict_accepts_only_the_exact_about_blank() {
        let def = BrowserPolicy::default();
        let public = fake(Ok(vec![ip("93.184.216.34")]));
        assert_eq!(run(landed_verdict(Some("about:blank"), &def, &public)), None);
        for u in ["about:settings", "about:srcdoc", "about:", "about:blank#x", "about:blank?x", "about:blank/x", "about:blankx", "ABOUT:SETTINGS"] {
            assert_eq!(run(landed_verdict(Some(u), &def, &public)).as_deref(), Some("page is off http(s)"), "{u} must be refused");
        }
    }

    #[test]
    fn braavo_browser_navigate_answers_requests_paused_while_waiting_for_load() {
        rt_bounded(async {
            let (url, log, srv) = fake_cdp(Box::new(|req| match req["method"].as_str() {
                // the page issues a private request, then reports load
                Some("Page.navigate") => (vec![reply_ok(req), paused("late", "http://169.254.169.254/latest"), json!({ "method": "Page.loadEventFired", "params": {} })], false),
                Some("Runtime.evaluate") => (vec![json!({ "id": req["id"], "result": { "result": { "type": "string", "value": "https://example.com/" } } })], false),
                _ => (vec![reply_ok(req)], false),
            }))
            .await;
            let mut conn = CdpConnection::connect_guarded_with(&url, BrowserPolicy::default(), shared(Ok(vec![ip("93.184.216.34")]))).await.unwrap();
            assert_eq!(conn.navigate("https://example.com/").await.unwrap(), "https://example.com/");
            drop(conn);
            join_server(srv).await;
            let log = log.lock().unwrap();
            let fail = log.iter().find(|r| r["method"] == "Fetch.failRequest").expect("a private request paused during load must be failed");
            assert_eq!(fail["params"], json!({ "requestId": "late", "errorReason": "BlockedByClient" }));
        });
    }

    #[test]
    fn braavo_browser_landed_verdict_refuses_a_missing_or_non_string_address() {
        let def = BrowserPolicy::default();
        let public = fake(Ok(vec![ip("93.184.216.34")]));
        // browser_dispatch passes `value.as_str()`: a non-string navigate result is refused.
        let non_string = json!(null);
        assert_eq!(run(landed_verdict(non_string.as_str(), &def, &public)).unwrap(), "page address unavailable");
    }

    #[test]
    fn braavo_browser_uses_its_own_profile_and_a_loopback_devtools_port() {
        let args = launch_args(std::path::Path::new("/tmp/braavo-profile"));
        assert!(args.contains(&"--user-data-dir=/tmp/braavo-profile".to_string()));
        assert!(args.contains(&"--remote-debugging-address=127.0.0.1".to_string()));
        assert!(args.contains(&"--remote-debugging-port=0".to_string()));
    }

    #[test]
    fn braavo_browser_reads_the_devtools_port_file() {
        let dir = std::env::temp_dir().join(format!("braavo-devtools-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("DevToolsActivePort"), "54321\n/devtools/browser/abc\n").unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        assert_eq!(rt.block_on(wait_devtools_port(&dir, Duration::from_millis(300))), Ok(54321));
        std::fs::remove_file(dir.join("DevToolsActivePort")).unwrap();
        assert!(rt.block_on(wait_devtools_port(&dir, Duration::from_millis(200))).is_err());
    }
    use super::*;

    /// Static half of the policy only (no name resolution), for the pure-table tests.
    fn policy_block_reason(url: &str, policy: &BrowserPolicy) -> Option<String> {
        static_verdict(url, policy).err()
    }

    // ── is_safe_http_url: byte-parity with governance.ts isSafeHttpUrl ──

    #[test]
    fn is_safe_http_url_allows_only_http_and_https() {
        // http/https (any case, with surrounding whitespace) → true.
        assert!(is_safe_http_url(Some("http://example.com")));
        assert!(is_safe_http_url(Some("https://example.com/path?q=1")));
        assert!(is_safe_http_url(Some("HTTP://EXAMPLE.COM")));
        assert!(is_safe_http_url(Some("  https://x  ")));
    }

    #[test]
    fn is_safe_http_url_denies_every_other_scheme() {
        // The exact set governance.ts calls out — each a pivot off the web.
        assert!(!is_safe_http_url(Some("file:///etc/passwd")));
        assert!(!is_safe_http_url(Some("javascript:alert(1)")));
        assert!(!is_safe_http_url(Some("data:text/html,<h1>x</h1>")));
        assert!(!is_safe_http_url(Some("chrome://settings")));
        assert!(!is_safe_http_url(Some("chrome-extension://abcdef/page.html")));
        assert!(!is_safe_http_url(Some("about:blank")));
    }

    #[test]
    fn is_safe_http_url_fails_closed_on_empty_and_malformed() {
        assert!(!is_safe_http_url(None));
        assert!(!is_safe_http_url(Some("")));
        assert!(!is_safe_http_url(Some("   ")));
        assert!(!is_safe_http_url(Some("example.com"))); // scheme-less → not absolute
        assert!(!is_safe_http_url(Some("not a url")));
        assert!(!is_safe_http_url(Some("ht tp://x"))); // space inside "scheme" → invalid
        assert!(!is_safe_http_url(Some("httpsx://x"))); // scheme is "httpsx", not https
    }

    #[test]
    fn is_safe_http_url_strips_tab_newline_cr_like_whatwg() {
        // P3-1: `new URL()` removes ALL ASCII tab/LF/CR from the string before parse,
        // so these are http/https in the TS dev path too — the Rust prod path must
        // agree (byte-parity). Only what WHATWG removes is removed → still safe.
        assert!(is_safe_http_url(Some("ht\ttp://x")));
        assert!(is_safe_http_url(Some("htt\np://x")));
        assert!(is_safe_http_url(Some("http://ex\tample.com/a\nb")));
        assert!(is_safe_http_url(Some("\thttps://ok.example")));
        // Stripping tab/LF/CR must NOT rescue a dangerous scheme.
        assert!(!is_safe_http_url(Some("java\tscript:alert(1)")));
        assert!(!is_safe_http_url(Some("fi\r\nle:///etc/passwd")));
    }

    // ── loopback-only CDP host (P2-2 SSRF / loopback-escape guard) ──

    #[test]
    fn is_loopback_ws_host_accepts_only_loopback() {
        assert!(is_loopback_ws_host("ws://127.0.0.1:9222/devtools/page/ABC"));
        assert!(is_loopback_ws_host("ws://localhost:9222/x"));
        assert!(is_loopback_ws_host("wss://[::1]:9222/x"));
        assert!(is_loopback_ws_host("WS://127.0.0.1:9222/x")); // scheme case-insensitive
        // Non-loopback hosts are refused — the SSRF / LAN-pivot cases.
        assert!(!is_loopback_ws_host("ws://10.0.0.5:9222"));
        assert!(!is_loopback_ws_host("ws://169.254.169.254/")); // cloud metadata
        assert!(!is_loopback_ws_host("ws://evil.example/x"));
        // A userinfo spoof (`127.0.0.1@evil`) has host evil — must be refused.
        assert!(!is_loopback_ws_host("ws://127.0.0.1@evil.example/x"));
        // Non-ws(s) / malformed → fail-closed.
        assert!(!is_loopback_ws_host("http://127.0.0.1/"));
        assert!(!is_loopback_ws_host("127.0.0.1:9222"));
    }

    #[test]
    fn ws_host_extracts_host_stripping_userinfo_port_and_brackets() {
        assert_eq!(ws_host("ws://127.0.0.1:9222/x").as_deref(), Some("127.0.0.1"));
        assert_eq!(ws_host("wss://[::1]:9222/x").as_deref(), Some("::1"));
        assert_eq!(ws_host("ws://user:pass@localhost:9222/x").as_deref(), Some("localhost"));
        assert_eq!(ws_host("ws://EXAMPLE.com/x").as_deref(), Some("example.com"));
        assert_eq!(ws_host("http://127.0.0.1/x"), None);
    }

    // ── eval result cap (P3-4) ──

    #[test]
    fn cap_eval_value_truncates_only_over_long_strings() {
        // A small string is untouched.
        assert_eq!(cap_eval_value(json!("hi")), json!("hi"));
        // A non-string (number/object) passes through whatever its size.
        assert_eq!(cap_eval_value(json!(2)), json!(2));
        assert_eq!(cap_eval_value(json!({"a":1})), json!({"a":1}));
        // An over-long string is truncated + marked, and stays within the cap (+marker).
        let huge = "x".repeat(MAX_EVAL_RESULT_BYTES + 100);
        let capped = cap_eval_value(json!(huge));
        let s = capped.as_str().unwrap();
        assert!(s.ends_with("…[truncated]"), "over-long result is marked truncated");
        assert!(s.len() <= MAX_EVAL_RESULT_BYTES + "…[truncated]".len());
        assert!(s.len() < huge.len(), "the result was actually shortened");
    }

    // ── pick_page_ws_url: picks a page target, falls back, tolerates framing ──

    #[test]
    fn pick_page_ws_url_prefers_a_page_target() {
        let body = r#"[
            {"type":"background_page","webSocketDebuggerUrl":"ws://127.0.0.1:9/bg"},
            {"type":"page","id":"P","webSocketDebuggerUrl":"ws://127.0.0.1:9/devtools/page/P"}
        ]"#;
        assert_eq!(
            pick_page_ws_url(body).as_deref(),
            Some("ws://127.0.0.1:9/devtools/page/P")
        );
    }

    #[test]
    fn pick_page_ws_url_falls_back_and_tolerates_http_framing() {
        // No page target, but a ws url exists → fall back to it. And the array is
        // wrapped in HTTP headers + a trailing chunk marker, which the slice ignores.
        let body = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n[{\"type\":\"other\",\"webSocketDebuggerUrl\":\"ws://127.0.0.1:9/x\"}]\r\n0\r\n\r\n";
        assert_eq!(pick_page_ws_url(body).as_deref(), Some("ws://127.0.0.1:9/x"));
    }

    #[test]
    fn pick_page_ws_url_none_when_no_ws_url() {
        assert!(pick_page_ws_url("[]").is_none());
        assert!(pick_page_ws_url("[{\"type\":\"page\"}]").is_none());
        assert!(pick_page_ws_url("not json").is_none());
    }

    // ── HTTP helpers: Content-Length parse (Chrome sends it without a space) ──

    #[test]
    fn parse_content_length_is_case_insensitive_and_space_tolerant() {
        assert_eq!(parse_content_length("Content-Length:2108\r\n"), Some(2108));
        assert_eq!(parse_content_length("content-length: 42\r\n"), Some(42));
        assert_eq!(parse_content_length("HTTP/1.1 200 OK\r\nCONTENT-LENGTH:7\r\n"), Some(7));
        assert_eq!(parse_content_length("Content-Type: application/json\r\n"), None);
    }

    #[test]
    fn find_subslice_locates_the_header_terminator() {
        assert_eq!(find_subslice(b"ab\r\n\r\ncd", b"\r\n\r\n"), Some(2));
        assert_eq!(find_subslice(b"no terminator", b"\r\n\r\n"), None);
        assert_eq!(find_subslice(b"", b"\r\n\r\n"), None);
    }

    // ── real headless-CDP smoke: launch Chrome, drive a page, assert ──────────
    //
    // Drives the RAW CdpConnection directly (below the governance gate) — the exact
    // analogue of pty.rs's `pty_smoke_echo_*` driving `open_pty_child`. The gate's
    // non-http(s) hard-deny is verified separately (is_safe_http_url + the classify
    // test in lib.rs), so this test may navigate a `data:` URL to exercise the CDP
    // mechanics with NO network. Skips cleanly when Chrome is absent (CI-linux).

    #[test]
    fn cdp_headless_smoke_navigate_eval_dom() {
        use std::fs;
        use std::path::Path;
        use std::time::{Instant, SystemTime, UNIX_EPOCH};

        const CHROME: &str = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
        if !Path::new(CHROME).is_file() {
            return; // no Chrome on this machine (e.g. CI-linux) → SKIP, don't fail
        }

        // Unique temp user-data-dir (Chrome writes DevToolsActivePort there).
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let udd = std::env::temp_dir().join(format!("braavo-cdp-{n}-{}", std::process::id()));
        fs::create_dir_all(&udd).unwrap();

        let mut child = std::process::Command::new(CHROME)
            .args([
                "--headless=new",
                "--remote-debugging-port=0", // let Chrome pick a free port
                "--remote-allow-origins=*",  // permit the WS upgrade from a non-browser client
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-gpu",
                &format!("--user-data-dir={}", udd.display()),
                "about:blank",
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("launch headless chrome");

        // Read the chosen port from DevToolsActivePort (first line), polling briefly.
        let port = {
            let file = udd.join("DevToolsActivePort");
            let deadline = Instant::now() + Duration::from_secs(15);
            let mut found = None;
            while Instant::now() < deadline {
                if let Ok(text) = fs::read_to_string(&file) {
                    if let Some(p) = text.lines().next().and_then(|l| l.trim().parse::<u16>().ok()) {
                        if p != 0 {
                            found = Some(p);
                            break;
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            found
        };

        // Single-thread tokio runtime (net + time) to drive the async CDP client.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let outcome: Result<(String, String, Value, String), String> = rt.block_on(async {
            let port = port.ok_or("Chrome never wrote a DevToolsActivePort")?;
            let ws = discover_ws_endpoint(port).await?;
            let mut conn = CdpConnection::connect(&ws).await?;
            let final_url = conn.navigate("data:text/html,<h1 id=x>hi</h1>").await?;
            let loc = conn.current_url().await?;
            let two = conn.eval("1+1").await?;
            let dom = conn.dom().await?;
            Ok((final_url, loc, two, dom))
        });

        // Always tear down Chrome + temp dir BEFORE asserting (a failed assert must
        // not leak a headless browser). These are our OWN processes/files — no git.
        let _ = child.kill();
        let _ = child.wait();
        let _ = fs::remove_dir_all(&udd);

        let (final_url, loc, two, dom) = outcome.expect("CDP smoke should drive headless Chrome");
        assert!(final_url.starts_with("data:text/html"), "navigate returns the final url: {final_url}");
        assert!(loc.starts_with("data:text/html"), "location.href reflects the navigation: {loc}");
        assert_eq!(two, json!(2), "eval(1+1) returns 2 by-value");
        assert!(dom.contains("hi"), "dom read sees the page body: {dom}");
    }
}

#[cfg(test)]
mod profile_tests {
    use super::*;

    #[test]
    fn chromium_old_endpoint_is_not_valid_with_a_fresh_epoch() {
        let api = crate::api_proxy::ApiState::default();
        api.retire_controls();
        let fresh = api.browser.stop_epoch().unwrap();
        assert!(api.browser.check_target(fresh, "ws://127.0.0.1:1234/devtools/page/OLD").is_err());
    }

    #[test]
    fn chromium_profile_is_private_and_never_adopts_a_previous_directory() {
        let root = tempfile::tempdir().unwrap();
        let legacy = root.path().join("browser-profile");
        std::fs::create_dir(&legacy).unwrap();
        let marker = legacy.join("DevToolsActivePort");
        std::fs::write(&marker, "legacy").unwrap();
        let api = crate::api_proxy::ApiState::default();
        let state = &api.browser;
        let attempt = || {
            let mut seen = None;
            let result = state.launch_profile(root.path(), state.stop_epoch().unwrap(), |path| {
                seen = Some(path.to_owned());
                Err("no browser".into())
            });
            assert!(result.is_err());
            seen.unwrap()
        };
        let epoch = state.stop_epoch().unwrap();
        let a = attempt();
        assert_eq!(a, attempt());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(a.metadata().unwrap().permissions().mode() & 0o077, 0);
        }
        api.retire_controls();
        assert!(!a.exists());
        assert!(state.launch_profile(root.path(), epoch, |_| panic!("stale launch")).is_err());
        let b = attempt();
        assert_ne!(a, b);
        assert_eq!(std::fs::read_to_string(marker).unwrap(), "legacy");
    }

    #[test]
    fn chromium_account_change_separates_profile_tab_and_cookies() {
        let exe = std::path::Path::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
        if !exe.is_file() { return; }
        let root = tempfile::tempdir().unwrap();
        let api = crate::api_proxy::ApiState::default();
        let state = &api.browser;
        let open = || state.launch_profile(root.path(), state.stop_epoch().unwrap(), |profile| {
            std::process::Command::new(exe)
                .args(["--headless=new", "--disable-background-networking", "--disable-sync", "--disable-gpu",
                    "--use-mock-keychain", "--password-store=basic", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"])
                .args(launch_args(profile))
                .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
                .spawn().map_err(|e| e.to_string())
        }).unwrap();
        async fn connect(profile: &std::path::Path) -> CdpConnection {
            let port = wait_devtools_port(profile, std::time::Duration::from_secs(15)).await.unwrap();
            let ws = discover_ws_endpoint(port).await.unwrap();
            CdpConnection::connect(&ws).await.unwrap()
        }
        async fn cookies(c: &mut CdpConnection) -> Vec<Value> {
            let result = c.send("Network.getCookies", json!({"urls":["https://fixture.invalid/"]})).await.unwrap();
            result["cookies"].as_array().unwrap().clone()
        }
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let (first, reused, epoch) = open();
            assert!(!reused);
            let port = wait_devtools_port(&first, std::time::Duration::from_secs(15)).await.unwrap();
            let ws = discover_ws_endpoint(port).await.unwrap();
            assert!(state.issue_target(epoch, port.wrapping_add(1), &ws).is_err());
            state.issue_target(epoch, port, &ws).unwrap();
            state.check_target(epoch, &ws).unwrap();
            assert_eq!(state.current_target(port).unwrap(), ws);
            assert!(state.current_target(port.wrapping_add(1)).is_err());
            assert!(state.check_target(epoch, &format!("{ws}X")).is_err());
            let mut a = connect(&first).await;
            a.send("Network.setCookie", json!({"url":"https://fixture.invalid/", "name":"fixture", "value":"owner-a"})).await.unwrap();
            a.eval("window.name = 'owner-a'").await.unwrap();
            assert_eq!(cookies(&mut a).await[0]["value"], "owner-a");
            drop(a);
            assert_eq!(open(), (first.clone(), true, state.stop_epoch().unwrap()));
            state.request_disconnect().unwrap();
            assert_eq!(open(), (first.clone(), true, state.stop_epoch().unwrap()));
            let mut same = connect(&first).await;
            assert_eq!(cookies(&mut same).await[0]["value"], "owner-a");
            assert_eq!(same.eval("window.name").await.unwrap(), "owner-a");
            drop(same);
            let old = state.stop_epoch().unwrap();
            let mut ticket = state.begin_connect(old).unwrap();
            drop(state.0.lock().unwrap().process.take());
            let restarted = open();
            assert_eq!(restarted.0, first);
            assert!(!restarted.1);
            assert!(state.issue_target(old, port, &ws).is_err(), "stale process response");
            assert!(ticket.try_recv().is_err_and(|e| e == tokio::sync::oneshot::error::TryRecvError::Closed));
            api.retire_controls();
            let (second, reused, _) = open();
            assert!(state.current_target(port).is_err());
            assert!(state.issue_target(epoch, port, &ws).is_err());
            assert!(state.check_target(state.stop_epoch().unwrap(), &ws).is_err());
            let mut b = connect(&second).await;
            assert!(cookies(&mut b).await.is_empty(), "new owner inherited a cookie");
            assert_ne!(b.eval("window.name").await.unwrap(), "owner-a");
            assert!(!reused);
            assert_ne!(first, second);
        });
    }
}
