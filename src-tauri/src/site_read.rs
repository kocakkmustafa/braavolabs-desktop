//! BIL-03 b: native half of a permitted site read (`src/site-read-host.ts`). OFF.
//!
//! A read returns the text or the address of ONE pinned document: the top document of the
//! connected page, on the exact HTTPS origin the permission names. Child frames are never read.
//! Order of `read_page`: local revocation and expiry, server check, both again, the audit line,
//! the page, then revocation, expiry and Stop once more, the result line, the value. Any doubt
//! refuses. A revocation is a file on disk, so it also holds after a restart and in a second
//! running copy of the app. Audit lines never hold page content or the page's path.
//!
//! OFF twice: `ENABLED` is false, and the only server check in this build (`NoServerCheck`)
//! refuses. The webview is not trusted with the answer, so the check must run in this process
//! (platform `POST /api/v1/site-permissions/v1/check`) before the switch may change.
use std::{collections::BTreeSet, fs, io::{ErrorKind, Write}, path::PathBuf, sync::Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};

use crate::{browser::{self, CdpConnection, PageGate}, BrowserHostState, Governance};

/// The switch of every command here. Must stay false while the server check is `NoServerCheck`.
const ENABLED: bool = false;
const OFF: &str = "site reading is off";
const REFUSED: &str = "site read refused";
/// Longest page text handed out (UTF-16 units). A longer page is refused, never cut silently.
/// Six bytes per escaped unit must stay under the 16 MiB frame limit of the DevTools socket.
const MAX_PAGE: usize = 2 * 1024 * 1024;

// ── what the webview may send ────────────────────────────────────────────────

/// Same grammar as `id` in site-read.ts.
fn id_ok(s: &str) -> bool {
    (1..=200).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-'))
}

/// The HTTPS origin of an address without credentials.
fn origin_of(address: &str) -> Option<String> {
    let url = url::Url::parse(address).ok()?;
    (url.scheme() == "https" && url.username().is_empty() && url.password().is_none()).then(|| url.origin().ascii_serialization())
}

/// Exactly an origin, as site-read.ts accepts it.
fn origin_ok(origin: &str) -> bool {
    origin.len() <= 512 && !origin.contains('*') && origin_of(origin).as_deref() == Some(origin)
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum What {
    Dom,
    Url,
}

/// The claimed permission plus the document it is used on (`Target` in site-read.ts).
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    decision_id: String,
    tenant_id: String,
    user_id: String,
    company_id: String,
    agent_id: String,
    run_id: String,
    plan_version: u32,
    role: String,
    authorization_revision: String,
    policy_revision: String,
    action_hash: String,
    tool_name: String,
    origin: String,
    expires_at: u64,
    what: What,
    document_id: String,
}

impl Target {
    fn valid(&self) -> bool {
        let ids = [
            &self.decision_id, &self.tenant_id, &self.user_id, &self.company_id, &self.agent_id, &self.run_id,
            &self.authorization_revision, &self.policy_revision, &self.document_id,
        ];
        let hash = self.action_hash.strip_prefix("v1:").unwrap_or("");
        ids.into_iter().all(|s| id_ok(s))
            && (1..=i32::MAX as u32).contains(&self.plan_version)
            && matches!(self.role.as_str(), "OWNER" | "ADMIN" | "MEMBER")
            && hash.len() == 64
            && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            && self.tool_name == "browser.read"
            && origin_ok(&self.origin)
    }
}

/// The audit text. The decision id is shortened to a digest: the ledger masks long ids.
fn summary(decision_id: &str, what: Option<What>, origin: Option<&str>) -> String {
    let what = match what {
        Some(What::Dom) => "text of ",
        Some(What::Url) => "address of ",
        None => "",
    };
    format!("{what}{} · permission {}", origin.unwrap_or("site"), &digest(decision_id)[..12])
}

fn digest(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

// ── durable revocations ──────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Actor {
    tenant_id: String,
    user_id: String,
    decision_id: String,
}

/// One file per revoked decision, named by the digest of its id and kept for good (the server
/// never reuses a decision id). The id alone decides: tenant and user come from the webview and
/// must not be a way around a revocation.
struct Revocations(PathBuf);

/// Revocations made since the start: they hold here even when the disk refuses the file.
static REVOKED: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

impl Revocations {
    /// Whether the folder exists. A link or anything else in its place is an error.
    fn folder(&self) -> Result<bool, String> {
        match fs::symlink_metadata(&self.0) {
            Ok(m) if m.is_dir() => Ok(true),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            _ => Err("saved revocations cannot be read".into()),
        }
    }

    /// Anything found under the name, or any doubt, counts as revoked.
    fn has(&self, decision_id: &str) -> bool {
        let file = self.0.join(digest(decision_id));
        if REVOKED.lock().map_or(true, |made| made.contains(&file)) {
            return true;
        }
        match self.folder() {
            Ok(true) => !matches!(fs::symlink_metadata(file), Err(e) if e.kind() == ErrorKind::NotFound),
            Ok(false) => false,
            Err(_) => true,
        }
    }

    /// On disk before it returns `Ok`. Safe to repeat, also after a failure.
    fn add(&self, actor: &Actor) -> Result<(), String> {
        if ![&actor.tenant_id, &actor.user_id, &actor.decision_id].into_iter().all(|s| id_ok(s)) {
            return Err("bad revocation".into());
        }
        let unsaved = |_| "the revocation could not be saved".to_string();
        let name = self.0.join(digest(&actor.decision_id));
        REVOKED.lock().map_err(|_| "the revocation could not be saved")?.insert(name.clone());
        if !self.folder()? {
            fs::create_dir_all(&self.0).map_err(unsaved)?;
        }
        let text = serde_json::to_vec(actor).map_err(|e| e.to_string())?;
        let mut file = tempfile::Builder::new().prefix(".new-").tempfile_in(&self.0).map_err(unsaved)?;
        file.write_all(&text).and_then(|()| file.as_file().sync_all()).map_err(unsaved)?;
        match file.persist_noclobber(name) {
            Ok(saved) => saved.sync_all().map_err(unsaved)?,
            Err(e) if e.error.kind() == ErrorKind::AlreadyExists => {}
            Err(e) => return Err(unsaved(e.error)),
        }
        // The name itself must survive a power cut too, also when an earlier try stopped here.
        #[cfg(unix)]
        for dir in [Some(self.0.as_path()), self.0.parent()].into_iter().flatten() {
            fs::File::open(dir).and_then(|d| d.sync_all()).map_err(unsaved)?;
        }
        Ok(())
    }

    /// The revoked decision ids of one user, for the webview's own copy. An entry that cannot be
    /// understood is left out here and still refused by `has`.
    fn list(&self, tenant_id: &str, user_id: &str) -> Result<Vec<String>, String> {
        if !self.folder()? {
            return Ok(vec![]);
        }
        let broken = |_| "saved revocations cannot be read".to_string();
        let mut ids = BTreeSet::new();
        for entry in fs::read_dir(&self.0).map_err(broken)? {
            let entry = entry.map_err(broken)?;
            if !entry.file_type().map_err(broken)?.is_file() {
                continue;
            }
            let Some(a) = fs::read(entry.path()).ok().and_then(|b| serde_json::from_slice::<Actor>(&b).ok()) else { continue };
            if a.tenant_id == tenant_id && a.user_id == user_id && entry.file_name().to_str() == Some(&digest(&a.decision_id)) {
                ids.insert(a.decision_id);
            }
        }
        Ok(ids.into_iter().collect())
    }
}

// ── the pinned document ──────────────────────────────────────────────────────

/// `Ok(None)`: the page is not (or no longer) the wanted document. `Err`: the connection is unusable.
type PageAnswer<T> = Result<Option<T>, String>;

/// One DevTools call. The browser saying no (for example the frame just went away) is an answer
/// about the page; a dead or silent socket is not.
async fn ask(conn: &mut CdpConnection, method: &str, params: Value) -> PageAnswer<Value> {
    match conn.send(method, params).await {
        Ok(v) => Ok(Some(v)),
        Err(e) if e.starts_with(&format!("CDP {method} error:")) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Frame id and document id of the top document, only when it is on `origin`. The loader id
/// changes with every new document, also when the same address is loaded again.
async fn top_document(conn: &mut CdpConnection, origin: &str) -> PageAnswer<(String, String)> {
    let Some(tree) = ask(conn, "Page.getFrameTree", json!({})).await? else { return Ok(None) };
    let frame = &tree["frameTree"]["frame"];
    let text = |key: &str| frame.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
    // A frame with a parent is a child frame; an unreachable address is the browser's error page.
    if text("parentId").is_some() || text("unreachableUrl").is_some() || text("url").and_then(origin_of).as_deref() != Some(origin) {
        return Ok(None);
    }
    let (Some(frame_id), Some(loader)) = (text("id"), text("loaderId")) else { return Ok(None) };
    let document = format!("{frame_id}:{loader}");
    Ok(id_ok(&document).then(|| (frame_id.to_string(), document)))
}

/// Runs in an isolated world, so page scripts cannot change what it calls; the getters are taken
/// from the prototype because named elements can shadow `document.*`. The copy is made in an inert
/// document: nothing loads or runs there, and frame elements (with their inline `srcdoc`) are
/// removed from it, never from the page.
const READ_JS: &str = r#"((origin, what, max) => {
  const doc = (key) => Object.getOwnPropertyDescriptor(Document.prototype, key).get.call(document);
  if (window !== window.top || self.origin !== origin || location.origin !== origin) return null;
  if (doc("contentType") !== "text/html") return null;
  if (what === "url") return location.href;
  const page = doc("documentElement");
  if (!(page instanceof HTMLHtmlElement)) return null;
  const inert = doc("implementation").createHTMLDocument("");
  const root = Document.prototype.importNode.call(inert, page, true);
  const strip = (node) => {
    for (const e of node.querySelectorAll("iframe,frame,fencedframe,object,embed")) e.remove();
    for (const t of node.querySelectorAll("template")) if (t.content) strip(t.content);
  };
  strip(root);
  const text = root.outerHTML;
  return text.length > max ? null : text.toWellFormed();
})"#;

/// Reads the pinned document. The script world belongs to the document that is current between two
/// equal looks at the frame tree. World numbers can repeat in another renderer process, so a third
/// look after the script refuses an answer that may come from the next document.
async fn read_pinned(conn: &mut CdpConnection, target: &Target) -> PageAnswer<String> {
    let Some((frame, before)) = top_document(conn, &target.origin).await? else { return Ok(None) };
    if before != target.document_id {
        return Ok(None);
    }
    let world = ask(conn, "Page.createIsolatedWorld", json!({ "frameId": frame, "worldName": "braavo-site-read" })).await?;
    let Some(context) = world.and_then(|w| w.get("executionContextId").and_then(Value::as_i64)) else { return Ok(None) };
    if top_document(conn, &target.origin).await?.map(|d| d.1) != Some(before) {
        return Ok(None);
    }
    let what = if target.what == What::Url { "url" } else { "dom" };
    let call = format!("{READ_JS}({}, {}, {MAX_PAGE})", json!(target.origin), json!(what));
    let Some(out) = ask(conn, "Runtime.evaluate", json!({ "expression": call, "contextId": context, "returnByValue": true })).await? else { return Ok(None) };
    if out.get("exceptionDetails").is_some() {
        return Ok(None);
    }
    let Some(value) = out["result"]["value"].as_str() else { return Ok(None) };
    if top_document(conn, &target.origin).await?.map(|d| d.1).as_ref() != Some(&target.document_id) {
        return Ok(None);
    }
    if target.what == What::Url && origin_of(value).as_deref() != Some(&target.origin) {
        return Ok(None);
    }
    Ok(Some(value.to_string()))
}

enum Step<'a> {
    /// The id of the top document on this origin.
    Document(&'a str),
    Read(&'a Target),
}

/// Takes the connection out like `browser_dispatch`, applies the user's address policy, runs the
/// step and puts it back. Stop ends it at once and the answer is dropped. The second value counts
/// page requests the address policy could not answer.
async fn on_page(browser: &BrowserHostState, step: Step<'_>) -> (PageAnswer<String>, usize) {
    use futures_util::future::{select, Either};
    let mut flight = match browser.begin_dispatch() {
        Ok(Some(flight)) => flight,
        Ok(None) => return (Ok(None), 0),
        Err(e) => return (Err(e), 0),
    };
    let mut stop = flight.cancel.clone();
    let conn = &mut flight.conn;
    let work = async {
        match browser::gate_page(conn).await {
            PageGate::Proceed => {}
            PageGate::Refuse(_) => return Ok(None),
            PageGate::Drop(e) => return Err(e),
        }
        match step {
            Step::Document(origin) => Ok(top_document(conn, origin).await?.map(|d| d.1)),
            Step::Read(target) => read_pinned(conn, target).await,
        }
    };
    let answer = match select(Box::pin(async move { stop.changed().await }), Box::pin(work)).await {
        Either::Left(_) => Err("browser disconnected".to_string()),
        Either::Right((answer, _)) => answer,
    };
    let errors = flight.conn.take_event_errors().len();
    if browser.end_dispatch(flight, answer.is_ok()) {
        return (Err("browser disconnected".into()), errors);
    }
    (answer, errors)
}

// ── one read ─────────────────────────────────────────────────────────────────

/// The server's word on this exact permission, asked for every read with the user's own session.
trait ServerCheck {
    async fn allowed(&self, target: &Target) -> bool;
}

/// Nothing is wired in this build, so nothing is allowed.
struct NoServerCheck;
impl ServerCheck for NoServerCheck {
    async fn allowed(&self, _: &Target) -> bool {
        false
    }
}

struct Deps<'a, C> {
    browser: &'a BrowserHostState,
    revocations: &'a Revocations,
    check: C,
    /// (outcome, summary). `Err` when the line is not in the ledger; then nothing is handed out.
    audit: &'a (dyn Fn(&str, &str) -> Result<(), String> + Sync),
    now: &'a (dyn Fn() -> u64 + Sync),
}

async fn read_page<C: ServerCheck>(deps: &Deps<'_, C>, target: &Target) -> Result<String, String> {
    if !target.valid() {
        return Err(REFUSED.into());
    }
    let line = summary(&target.decision_id, Some(target.what), Some(&target.origin));
    let note = |outcome: &str| (deps.audit)(outcome, &line);
    let refuse = |outcome: &str| -> Result<String, String> {
        let _ = note(outcome);
        Err(REFUSED.into())
    };
    // Stop also ends a read that waits for the server, even when the page is connected again.
    let epoch = deps.browser.stop_epoch()?;
    let ended = || {
        if deps.revocations.has(&target.decision_id) {
            return Some("revoked-local");
        }
        let now = (deps.now)();
        // 0 is a clock that cannot be read.
        if now == 0 || target.expires_at <= now {
            return Some("expired");
        }
        (deps.browser.stop_epoch() != Ok(epoch)).then_some("stopped")
    };
    if let Some(why) = ended() {
        return refuse(why);
    }
    if !deps.check.allowed(target).await {
        return refuse("server-denied");
    }
    if let Some(why) = ended() {
        return refuse(why);
    }
    // No ledger line, no read.
    note("started").map_err(|_| REFUSED)?;
    let (answer, errors) = on_page(deps.browser, Step::Read(target)).await;
    if errors > 0 {
        let _ = note("interception-error");
    }
    if let Some(why) = ended() {
        return refuse(why);
    }
    let Ok(Some(value)) = answer else { return refuse("failed") };
    note("read").map_err(|_| REFUSED)?;
    Ok(value)
}

// ── commands ─────────────────────────────────────────────────────────────────

fn admit(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != crate::MAIN_WINDOW_LABEL {
        return Err("Main window required".into());
    }
    if !ENABLED {
        return Err(OFF.into());
    }
    Ok(())
}

fn ledger(app: &AppHandle, gov: &Governance, kind: &str, outcome: &str, summary: &str) -> Result<(), String> {
    let mut gate = gov.0.lock().map_err(|_| "gate poisoned")?;
    crate::audit_append_saved(app, &mut gate, kind, "-", outcome, summary, 0, "").1
}

fn revocations(app: &AppHandle) -> Result<Revocations, String> {
    Ok(Revocations(crate::config_dir(app)?.join("site-revocations")))
}

/// Id of the page's top document when it is on `origin`, else null.
#[tauri::command]
pub async fn site_read_document(window: tauri::WebviewWindow, browser: State<'_, BrowserHostState>, origin: String) -> Result<Option<String>, String> {
    admit(&window)?;
    if !origin_ok(&origin) {
        return Err(REFUSED.into());
    }
    on_page(&browser, Step::Document(&origin)).await.0.map_err(|_| REFUSED.into())
}

#[tauri::command]
pub async fn site_read_page(app: AppHandle, window: tauri::WebviewWindow, gov: State<'_, Governance>, browser: State<'_, BrowserHostState>, target: Target) -> Result<String, String> {
    admit(&window)?;
    let audit = |outcome: &str, summary: &str| ledger(&app, &gov, "site.read", outcome, summary);
    read_page(&Deps { browser: &browser, revocations: &revocations(&app)?, check: NoServerCheck, audit: &audit, now: &crate::now_ms }, &target).await
}

/// Saves a revocation. The ledger line is best effort: it must never hold a revocation back.
#[tauri::command]
pub async fn site_read_revoke(app: AppHandle, window: tauri::WebviewWindow, gov: State<'_, Governance>, actor: Actor) -> Result<(), String> {
    admit(&window)?;
    let saved = revocations(&app)?.add(&actor);
    let outcome = if saved.is_ok() { "revoked-local" } else { "revoke-not-saved" };
    let _ = ledger(&app, &gov, "site.read", outcome, &summary(&actor.decision_id, None, None));
    saved
}

#[tauri::command]
pub async fn site_read_revocations(app: AppHandle, window: tauri::WebviewWindow, tenant_id: String, user_id: String) -> Result<Vec<String>, String> {
    admit(&window)?;
    revocations(&app)?.list(&tenant_id, &user_id)
}

/// Outcomes as the webview host saw them (`SiteReadAudit` in site-read-host.ts).
#[derive(Deserialize, Serialize, Clone, Copy, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum Reported {
    Started,
    Read,
    RevokedLocal,
    Expired,
    ServerDenied,
    Failed,
    Revoked,
    RevokeFailed,
    RevokeNotSaved,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Report {
    decision_id: String,
    outcome: Reported,
    origin: Option<String>,
    what: Option<What>,
}

impl Report {
    /// (outcome, summary), or nothing when the entry holds something else than ids and an origin.
    fn line(&self) -> Option<(String, String)> {
        if !id_ok(&self.decision_id) || matches!(&self.origin, Some(o) if !origin_ok(o)) {
            return None;
        }
        let outcome = serde_json::to_value(self.outcome).ok()?.as_str()?.to_string();
        Some((outcome, summary(&self.decision_id, self.what, self.origin.as_deref())))
    }
}

/// The webview host's own lines, under their own kind: they are its word, not ours.
#[tauri::command]
pub async fn site_read_report(app: AppHandle, window: tauri::WebviewWindow, gov: State<'_, Governance>, entry: Report) -> Result<(), String> {
    admit(&window)?;
    let (outcome, summary) = entry.line().ok_or("bad entry")?;
    ledger(&app, &gov, "site.read.report", &outcome, &summary)
}

#[cfg(test)]
mod tests;
