//! BIL-03 b: native half of a permitted site read (`src/site-read-host.ts`). OFF.
//!
//! A read returns the text or the address of ONE pinned document: the top document of the
//! connected page, on the exact HTTPS origin the permission names. Child frames are never read.
//! Order of `read_page`: local revocation and expiry, server check, both again, the audit line,
//! the page, then revocation, expiry and Stop once more, the result line, the value. Any doubt
//! refuses. A revocation is a file on disk, so it also holds after a restart and in a second
//! running copy of the app. Audit lines never hold page content or the page's path.
//!
//! OFF: `ENABLED` is false in every build that does not ask for it, and the server answers 404
//! while its own switches are off. The webview is not trusted with an answer: the check runs in
//! this process with the person's own session (`site_read/server.rs`).
use std::{collections::BTreeSet, fs, io::{ErrorKind, Write}, path::PathBuf, sync::Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};

use crate::{api_proxy, browser::{self, CdpConnection, PageGate}, computer_executor::key::Owner, BrowserHostState, Governance};

pub(crate) mod server;
pub(crate) mod session;
use server::{Asks, Grant, Live, Server, Use};

/// The switch of every command here: only a build made with `BRAAVO_SITE_READ=1` has it on.
pub(crate) const ENABLED: bool = matches!(option_env!("BRAAVO_SITE_READ"), Some(v) if matches!(v.as_bytes(), b"1"));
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
    /// None only for `site_read_document`, which answers it.
    #[serde(default)]
    document_id: Option<String>,
    /// None for "once": there is nothing saved that `/check` could compare.
    #[serde(default)]
    grant: Option<Grant>,
}

fn hash_ok(hash: &str) -> bool {
    hash.strip_prefix("v1:").is_some_and(|h| h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

impl Target {
    fn valid(&self) -> bool {
        let ids = [
            &self.decision_id, &self.tenant_id, &self.user_id, &self.company_id, &self.agent_id, &self.run_id,
            &self.authorization_revision, &self.policy_revision,
        ];
        ids.into_iter().chain(&self.document_id).all(|s| id_ok(s))
            && self.grant.as_ref().map_or(true, Grant::valid)
            && (1..=i32::MAX as u32).contains(&self.plan_version)
            && matches!(self.role.as_str(), "OWNER" | "ADMIN" | "MEMBER")
            && hash_ok(&self.action_hash)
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
    if Some(&before) != target.document_id.as_ref() {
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
    if top_document(conn, &target.origin).await?.map(|d| d.1) != target.document_id {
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
    async fn allowed(&self, target: &Target, how: Use) -> bool;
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
    if target.document_id.is_none() {
        return Err(REFUSED.into());
    }
    use_page(deps, target, Use::Read).await?.ok_or_else(|| REFUSED.into())
}

/// The id of the page's top document, `None` when the page is not on the permitted origin. It says
/// which site is open, so it needs the same permission and the same ledger lines as a read.
async fn look<C: ServerCheck>(deps: &Deps<'_, C>, target: &Target) -> Result<Option<String>, String> {
    if target.document_id.is_some() {
        return Err(REFUSED.into());
    }
    use_page(deps, target, Use::Look).await
}

async fn use_page<C: ServerCheck>(deps: &Deps<'_, C>, target: &Target, how: Use) -> Result<Option<String>, String> {
    if !target.valid() {
        return Err(REFUSED.into());
    }
    let what = (how == Use::Read).then_some(target.what);
    let line = summary(&target.decision_id, what, Some(&target.origin));
    let note = |outcome: &str| (deps.audit)(outcome, &line);
    let refuse = |outcome: &str| -> Result<Option<String>, String> {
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
    if !deps.check.allowed(target, how).await {
        return refuse("server-denied");
    }
    if let Some(why) = ended() {
        return refuse(why);
    }
    // No ledger line, no read.
    let (first, last, step) = match how {
        Use::Read => ("started", "read", Step::Read(target)),
        Use::Look => ("look", "looked", Step::Document(&target.origin)),
    };
    note(first).map_err(|_| REFUSED)?;
    let (answer, errors) = on_page(deps.browser, step).await;
    if errors > 0 {
        let _ = note("interception-error");
    }
    if let Some(why) = ended() {
        return refuse(why);
    }
    let value = match answer {
        Ok(Some(value)) => Some(value),
        // Another page is open: an answer about it, and not one word more.
        Ok(None) if how == Use::Look => None,
        _ => return refuse("failed"),
    };
    note(last).map_err(|_| REFUSED)?;
    Ok(value)
}

// ── the signed-in session ────────────────────────────────────────────────────

/// The session that was signed in when the command began. Every request goes through the API gate
/// and is refused once this session has ended.
pub(crate) struct Session {
    app: AppHandle,
    pub(crate) owner: Owner,
    session: api_proxy::NativeSession,
}

impl Session {
    pub(crate) fn open(app: &AppHandle) -> Result<Session, String> {
        let dir = crate::config_dir(app)?;
        let backend = crate::make_backend(&dir);
        let (owner, session) = api_proxy::native_session(&app.state(), &dir, backend.as_ref()).ok_or("not signed in")?;
        Ok(Session { app: app.clone(), owner, session })
    }
}

impl Server for Session {
    fn tenant_id(&self) -> &str {
        &self.owner.tenant_id
    }
    fn user_id(&self) -> &str {
        &self.owner.user_id
    }
    async fn post_while(&self, route: &str, body: &Value, limit: std::time::Duration, wanted: server::Wanted<'_>) -> Option<(u16, Value)> {
        let dir = crate::config_dir(&self.app).ok()?;
        let backend = crate::make_backend(&dir);
        api_proxy::native_call(&self.app.state(), &dir, backend.as_ref(), &self.app.state(), &self.session, "POST", route, Some(body), limit, wanted).await
    }
    async fn ask_phone(&self, question: Value) -> Result<Value, bool> {
        let dir = crate::config_dir(&self.app).map_err(|_| true)?;
        let backend = crate::make_backend(&dir);
        api_proxy::site_ask_phone(&self.app.state(), &dir, backend.as_ref(), &self.session, question).await
    }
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

/// Ask the person for a permission, here or on the paired phone. `{ asked: null }`: nobody was asked.
#[tauri::command]
pub async fn site_read_ask(app: AppHandle, window: tauri::WebviewWindow, asks: State<'_, Asks>, question: server::Question) -> Result<Value, String> {
    admit(&window)?;
    asks.ask(&Session::open(&app)?, question, crate::now_ms()).await.map_err(String::from)
}

/// The answer to a question asked with `site_read_ask`.
#[tauri::command]
pub async fn site_read_claim(app: AppHandle, window: tauri::WebviewWindow, asks: State<'_, Asks>, decision_id: String) -> Result<Value, String> {
    admit(&window)?;
    asks.claim(&Session::open(&app)?, &decision_id).await.map_err(String::from)
}

/// The person decides here about a question asked here. The dialog is native and names the site and
/// how long it lasts; an approval is signed with this computer's key. False: refused, or no answer to a
/// question that does not wait. "later": nothing was decided and it still waits. "over": too late.
#[tauri::command]
pub async fn site_read_decide(app: AppHandle, window: tauri::WebviewWindow, gov: State<'_, Governance>, browser: State<'_, BrowserHostState>, asks: State<'_, Asks>, executor: State<'_, crate::computer_executor::ExecutorState>, decision_id: String) -> Result<Value, String> {
    admit(&window)?;
    let epoch = browser.stop_epoch()?;
    let session = Session::open(&app)?;
    let open = asks.open(&session, &decision_id, crate::now_ms()).ok_or("not asked here")?;
    let still = || browser.stop_epoch() == Ok(epoch);
    let word = asks.put(&session, &decision_id, &crate::now_ms, |open, changed| {
        let (app, window, going) = (&app, &window, still());
        // Stopped before it came back changed: no new dialog.
        async move { if going { crate::native_site_answer(app, window, &dialog(&open, changed)).await } else { None } }
    }).await?;
    // Stop, or a site browser that closed meanwhile: not taken, and not told as a refusal either.
    let stopped = || {
        let _ = ledger(&app, &gov, "site.permission", "stopped", &summary(&decision_id, None, Some(&open.origin)));
        Err("stopped while the question was open".into())
    };
    if word != server::Word::No && !still() {
        return stopped();
    }
    let unanswered = |outcome: &str, word: &str| {
        let _ = ledger(&app, &gov, "site.permission", outcome, &summary(&decision_id, None, Some(&open.origin)));
        Ok(json!(word))
    };
    let signed = match word {
        server::Word::Later => return unanswered("still-waiting", "later"),
        server::Word::Over => return unanswered("over", "over"),
        server::Word::Yes(open) => Some(open),
        server::Word::No => None,
    };
    let yes = signed.is_some();
    let client = if let Some(open) = signed {
        let dir = crate::config_dir(&app)?;
        let backend = crate::make_backend(&dir);
        let (owner, port) = crate::executor_port(&app, &dir, backend.as_ref(), None)?;
        if owner != session.owner {
            return Err("the account changed".into());
        }
        let me = executor.identity(backend.as_ref(), &owner, &*port).await?;
        Some(me.decision_client(&decision_id, &open.action_hash, crate::now_ms()).ok_or("signing failed")?)
    } else {
        None
    };
    // Signing took time: Stop still wins. A sign-in that has to be renewed takes time as well.
    if yes && !still() {
        return stopped();
    }
    let done = server::decide(&session, &decision_id, client, &still).await;
    let outcome = match (done, yes) {
        (true, true) => "allowed",
        (true, false) => "refused",
        (false, _) => "decision-not-taken",
    };
    let _ = ledger(&app, &gov, "site.permission", outcome, &summary(&decision_id, None, Some(&open.origin)));
    if lost(done, yes, asks.waits(&decision_id)) {
        return Err("the server did not take the decision".into());
    }
    Ok(json!(yes))
}

/// The person has to hear that their answer did not arrive. A no to a question that waits counts too: it is still open.
fn lost(done: bool, yes: bool, waits: bool) -> bool {
    !done && (yes || waits)
}

/// The dialog text. The site is JSON-quoted like every effective value.
fn dialog(open: &server::Open, changed: bool) -> String {
    let first = if changed { format!("{}\n", crate::native_presentation::message("en", "site_changed")) } else { String::new() };
    format!("{first}{}\nSite: {}\n{}", crate::native_presentation::message("en", "site_permission"), json!(open.origin), crate::native_presentation::message("en", open.lasts))
}

/// Id of the page's top document when it is on the permitted origin, else null.
#[tauri::command]
pub async fn site_read_document(app: AppHandle, window: tauri::WebviewWindow, gov: State<'_, Governance>, browser: State<'_, BrowserHostState>, asks: State<'_, Asks>, target: Target) -> Result<Option<String>, String> {
    admit(&window)?;
    let audit = |outcome: &str, summary: &str| ledger(&app, &gov, "site.read", outcome, summary);
    let session = Session::open(&app)?;
    let check = Live { server: &session, asks: &asks, now: &crate::now_ms };
    look(&Deps { browser: &browser, revocations: &revocations(&app)?, check, audit: &audit, now: &crate::now_ms }, &target).await
}

#[tauri::command]
pub async fn site_read_page(app: AppHandle, window: tauri::WebviewWindow, gov: State<'_, Governance>, browser: State<'_, BrowserHostState>, asks: State<'_, Asks>, target: Target) -> Result<String, String> {
    admit(&window)?;
    let audit = |outcome: &str, summary: &str| ledger(&app, &gov, "site.read", outcome, summary);
    let session = Session::open(&app)?;
    let check = Live { server: &session, asks: &asks, now: &crate::now_ms };
    read_page(&Deps { browser: &browser, revocations: &revocations(&app)?, check, audit: &audit, now: &crate::now_ms }, &target).await
}

/// Saves a revocation. The ledger line is best effort: it must never hold a revocation back.
#[tauri::command]
pub async fn site_read_revoke(app: AppHandle, window: tauri::WebviewWindow, gov: State<'_, Governance>, asks: State<'_, Asks>, browser: State<'_, BrowserHostState>, actor: Actor) -> Result<(), String> {
    admit(&window)?;
    asks.end(&actor.decision_id);
    let saved = revocations(&app).and_then(|all| all.add(&actor));
    // After it is saved: a browser that is just being opened looks there. One end ends every
    // permission of the person on the server, so whatever is open ends here too.
    session::end_all(&browser);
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
pub(crate) mod tests;
