//! BIL-09: a browser of its own for one permitted site. OFF with the rest of `site_read.rs`.
//!
//! It rests on a saved permission ("task" or "always"): the server is asked before the person sees
//! the dialog, again after it, and every [`EVERY`] while the browser is open. No clear yes ends it.
//! So do a revocation here, Stop, sign-out, the time, a clock set back and a closed browser. The
//! ordinary Braavo browser waits meanwhile and comes back afterwards; both are never driven at once.
//!
//! The person consents in a native dialog that names every site, the minutes and whether their
//! sign-in goes along. Without that choice the browser starts empty. With it, the cookies that the
//! ordinary browser would send to the first site are copied over: never logged, never handed to the
//! webview, and deleted with the profile.
//!
//! What may leave the browser: `site_proxy.rs`. What the bound page may do: `site_session.rs`.
use std::{path::Path, pin::pin, process::Child, time::Duration};

use futures_util::future::{select, Either};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};
use tempfile::TempDir;

use super::{admit, ledger, revocations, server::{Asks, Live, Use}, summary, ServerCheck, Session, Target};
use crate::{browser::{self, BrowserPolicy, SharedResolver}, site_proxy::{self, Dial, Proxy}, site_session::{SiteSessionGrant, MAX_EXTRA_ORIGINS, MAX_GRANT_MS}, BrowserHostState, BrowserProcess, BrowserSession, Governance};

/// How often the server is asked again.
const EVERY: Duration = Duration::from_secs(15);
const TICK: Duration = Duration::from_secs(1);
/// Cookies of one site that are taken along. More than a browser keeps for one site is a mistake.
const MAX_COOKIES: usize = 400;

/// The open site session, inside `BrowserSession`.
pub(crate) struct Site {
    id: u64,
    decision_id: String,
    signed_in: bool,
    grant: SiteSessionGrant,
    proxy: Proxy,
    ordinary: (Option<BrowserProcess>, Option<TempDir>),
}

/// What is left of a closed one. Dropped outside the lock: the browser is stopped and its profile,
/// which may hold the copied sign-in, is deleted.
pub(crate) struct Gone(Option<BrowserProcess>, Option<TempDir>);

impl Drop for Gone {
    fn drop(&mut self) {
        drop(self.0.take());
        let Some(profile) = self.1.take().map(TempDir::keep) else { return };
        // Helper processes of the browser may still write for a moment.
        if std::fs::remove_dir_all(&profile).is_err() && profile.exists() {
            std::thread::spawn(move || {
                for _ in 0..50 {
                    std::thread::sleep(Duration::from_millis(100));
                    if std::fs::remove_dir_all(&profile).is_ok() || !profile.exists() {
                        return;
                    }
                }
            });
        }
    }
}

/// Ends the site session, when there is one, and puts the ordinary browser back.
pub(crate) fn close(s: &mut BrowserSession) -> Option<Gone> {
    let site = s.site.take()?;
    site.proxy.end();
    BrowserHostState::disconnect(s);
    let (process, profile) = site.ordinary;
    Some(Gone(std::mem::replace(&mut s.process, process), std::mem::replace(&mut s.profile, profile)))
}

fn close_if(browser: &BrowserHostState, which: impl FnOnce(&Site) -> bool) -> bool {
    let mut s = browser.0.lock().unwrap_or_else(|e| e.into_inner());
    let gone = if s.site.as_ref().is_some_and(which) { close(&mut s) } else { None };
    drop(s);
    gone.is_some()
}

/// A permission was revoked here, or the app ends.
pub(crate) fn end_all(browser: &BrowserHostState) {
    let mut s = browser.0.lock().unwrap_or_else(|e| e.into_inner());
    s.site_ends += 1;
    let gone = close(&mut s);
    drop(s);
    drop(gone);
}

/// Start of the folder name of a site browser's profile. The ordinary one has another.
const PROFILE: &str = "site-";

/// Deletes profiles that a crash left behind; they can hold a copied sign-in. No site session lasts
/// longer than [`MAX_GRANT_MS`], so one twice as old belongs to nobody, not even to a second running
/// copy of the app. An age that cannot be told is no reason to delete.
fn sweep(root: &Path, now: std::time::SystemTime) {
    let Ok(all) = std::fs::read_dir(root.join("browser-profile")) else { return };
    for entry in all.flatten().filter(|e| e.file_name().to_string_lossy().starts_with(PROFILE)) {
        // Not followed: a link here is not ours.
        let Ok(meta) = entry.metadata() else { continue };
        let born = meta.created().or_else(|_| meta.modified());
        let old = born.ok().and_then(|at| now.duration_since(at).ok()).is_some_and(|age| age > Duration::from_millis(2 * MAX_GRANT_MS));
        if meta.is_dir() && old {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Why this site session is over, if it is.
fn over(browser: &BrowserHostState, id: u64) -> Option<&'static str> {
    let Ok(mut s) = browser.0.lock() else { return Some("failed") };
    let Some(site) = s.site.as_ref().filter(|site| site.id == id) else { return Some("ended") };
    if !site.grant.active(browser::now_ms()) {
        return Some("expired");
    }
    let running = s.process.as_mut().is_some_and(|p| matches!(p.0.try_wait(), Ok(None)));
    // A lost connection cannot be made again: the page would come back without its limits.
    (!running || (s.conn.is_none() && !s.dispatch_active())).then_some("closed")
}

/// What the person is asked for, from the webview.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Wish {
    target: Target,
    minutes: u64,
    /// More sites that the page needs, for example the one that serves its images.
    #[serde(default)]
    extra: Vec<String>,
    /// Take the person's sign-in for the first site along.
    #[serde(default)]
    sign_in: bool,
}

type Spawn<'a> = dyn Fn(&Path, &[String]) -> Result<Child, String> + Sync + 'a;

struct Host<'a> {
    browser: &'a BrowserHostState,
    root: &'a Path,
    policy: BrowserPolicy,
    resolver: SharedResolver,
    dial: Dial,
    spawn: &'a Spawn<'a>,
    revoked: &'a (dyn Fn(&str) -> bool + Sync),
    /// (outcome, summary). Without the first line in the ledger nothing is opened.
    audit: &'a (dyn Fn(&str, &str) -> Result<(), String> + Sync),
}

/// The dialog text. Every site is JSON-quoted like all effective values.
fn dialog(grant: &SiteSessionGrant, minutes: u64, sign_in: bool) -> String {
    let text = |key| crate::native_presentation::message("en", key).to_owned();
    let mut lines = vec![text("site_session"), format!("Site: {}", json!(grant.origin()))];
    lines.extend(grant.extra_origins().iter().map(|o| format!("Also allowed: {}", json!(o))));
    lines.push(format!("Minutes: {minutes}"));
    if sign_in {
        lines.push(text("site_signin"));
    }
    lines.join("\n")
}

/// Milliseconds that are left, when everything still holds.
async fn allowed<C: ServerCheck>(host: &Host<'_>, check: &C, wish: &Wish, epoch: u64, line: &str) -> Result<u64, String> {
    let target = &wish.target;
    let refuse = |why: &str| {
        let _ = (host.audit)(why, line);
        Err("site session refused".to_string())
    };
    if (host.revoked)(&target.decision_id) {
        return refuse("revoked-local");
    }
    if !check.allowed(target, Use::Look).await {
        return refuse("server-denied");
    }
    if (host.revoked)(&target.decision_id) {
        return refuse("revoked-local");
    }
    if host.browser.stop_epoch() != Ok(epoch) {
        return refuse("stopped");
    }
    match target.expires_at.saturating_sub(browser::now_ms()) {
        0 => refuse("expired"),
        left => Ok(left.min(wish.minutes * 60_000)),
    }
}

/// From the wish to an open, bound, connected browser. `Ok(None)`: the person said no.
async fn start<C: ServerCheck, F: std::future::Future<Output = bool>>(host: &Host<'_>, check: &C, wish: &Wish, confirm: impl FnOnce(String) -> F) -> Result<Option<u64>, String> {
    let target = &wish.target;
    let extra: Vec<&str> = wish.extra.iter().map(String::as_str).collect();
    // "once" is one read. It has no saved permission that could be asked about again.
    if !target.valid() || target.document_id.is_some() || target.grant.is_none() || extra.len() > MAX_EXTRA_ORIGINS || !(1..=MAX_GRANT_MS / 60_000).contains(&wish.minutes) {
        return Err("bad site session".into());
    }
    let line = summary(&target.decision_id, None, Some(&target.origin));
    let (epoch, ends) = {
        // Nobody is asked for what cannot be done.
        let s = host.browser.0.lock().map_err(|_| "browser state poisoned")?;
        if s.site.is_some() {
            return Err("a site session is open".into());
        }
        if wish.sign_in && s.conn.is_none() {
            return Err("the Braavo browser is not connected".into());
        }
        (s.stop_epoch, s.site_ends)
    };
    let left = allowed(host, check, wish, epoch, &line).await?;
    // Read once here so that the dialog shows the canonical sites, and what cannot be shown is refused.
    let shown = SiteSessionGrant::new(&target.origin, &extra, browser::now_ms(), left)?;
    if !confirm(dialog(&shown, wish.minutes, wish.sign_in)).await {
        let _ = (host.audit)("refused", &line);
        return Ok(None);
    }
    // The dialog may have been open for long.
    let left = allowed(host, check, wish, epoch, &line).await?;
    let cookies = if wish.sign_in { sign_in(host.browser, shown.origin(), &shown.extra_origins()).await? } else { vec![] };
    (host.audit)(if wish.sign_in { "started-signed-in" } else { "started" }, &line).map_err(|_| "site session refused")?;
    // Reading the sign-in took time: the end of the permission does not move with it.
    let now = browser::now_ms();
    let grant = SiteSessionGrant::new(&target.origin, &extra, now, left.min(target.expires_at.saturating_sub(now)))?;
    let proxy = Proxy::start(grant.clone(), host.policy.clone(), host.resolver.clone(), host.dial.clone()).await?;
    let site = Site { id: 0, decision_id: target.decision_id.clone(), signed_in: wish.sign_in, grant: grant.clone(), proxy, ordinary: (None, None) };
    let opened = match open(host, (epoch, ends), site) {
        // Revoked since the last look, in another copy of the app.
        Ok((id, _)) if (host.revoked)(&target.decision_id) => {
            close_if(host.browser, |site| site.id == id);
            Err("site session refused".into())
        }
        Ok((id, profile)) => match connect(host, id, &profile, grant, cookies).await {
            Ok(()) => Ok(id),
            Err(e) => {
                close_if(host.browser, |site| site.id == id);
                Err(e)
            }
        },
        Err(e) => Err(e),
    };
    if opened.is_err() {
        let _ = (host.audit)("failed", &line);
    }
    opened.map(Some)
}

/// Starts the browser and sets the ordinary one aside. Nothing changes when it cannot start.
fn open(host: &Host<'_>, (epoch, ends): (u64, u64), mut site: Site) -> Result<(u64, std::path::PathBuf), String> {
    let mut s = host.browser.0.lock().map_err(|_| "browser state poisoned")?;
    // One end takes every permission of the person, so this one as well, whichever it named.
    if s.stop_epoch != epoch || s.site_ends != ends {
        return Err("browser launch cancelled".into());
    }
    if s.site.is_some() {
        return Err("a site session is open".into());
    }
    if s.dispatch_active() || s.opening.as_ref().is_some_and(|tx| !tx.is_closed()) {
        return Err("browser busy".into());
    }
    let profile = crate::private_profile(host.root, PROFILE)?;
    let process = BrowserProcess((host.spawn)(profile.path(), &site_proxy::browser_args(site.proxy.port()))?);
    BrowserHostState::disconnect(&mut s);
    // Every start and stop has its own number.
    site.id = s.stop_epoch;
    let (id, path) = (site.id, profile.path().to_owned());
    site.ordinary = (s.process.replace(process), s.profile.replace(profile));
    s.site = Some(site);
    Ok((id, path))
}

async fn connect(host: &Host<'_>, id: u64, profile: &Path, grant: SiteSessionGrant, cookies: Vec<Value>) -> Result<(), String> {
    let ws = crate::discover_launch_target(host.browser, id, profile).await?;
    let mut ticket = host.browser.begin_connect(id)?;
    let work = async {
        let (mut conn, _) = browser::connect_checked(&ws, host.policy.clone(), host.resolver.clone()).await?;
        conn.bind_site_session(grant)?;
        if !cookies.is_empty() {
            // The answer of a failure can name a cookie: it is not passed on.
            conn.send("Network.setCookies", json!({ "cookies": cookies })).await.map_err(|_| "the sign-in could not be copied")?;
        }
        Ok::<_, String>(conn)
    };
    let conn = match select(&mut ticket, pin!(work)).await {
        Either::Left(_) => return Err("browser connection cancelled".into()),
        Either::Right((conn, _)) => conn?,
    };
    host.browser.set_connection(conn, ticket)
}

/// The cookies that the ordinary Braavo browser would send to this site, ready to be set again.
async fn sign_in(browser: &BrowserHostState, origin: &str, extra: &[String]) -> Result<Vec<Value>, String> {
    let mut flight = browser.begin_dispatch()?.ok_or("the Braavo browser is not connected")?;
    let mut stop = flight.cancel.clone();
    let asked = {
        let work = flight.conn.send("Network.getCookies", json!({ "urls": [format!("{origin}/")] }));
        match select(pin!(stop.changed()), pin!(work)).await {
            Either::Left(_) => None,
            Either::Right((answer, _)) => answer.ok(),
        }
    };
    if browser.end_dispatch(flight, asked.is_some()) {
        return Err("browser disconnected".into());
    }
    let all = asked.as_ref().and_then(|a| a["cookies"].as_array()).filter(|all| all.len() <= MAX_COOKIES).ok_or("the sign-in could not be read")?;
    // The site's own cookies last: a wide one that is kept to this site must not replace one of the same name.
    let (wide, own): (Vec<&Value>, Vec<&Value>) = all.iter().partition(|c| c["domain"].as_str().is_some_and(|d| d.starts_with('.')));
    Ok(wide.into_iter().chain(own).filter_map(|c| cookie(c, origin, extra)).collect())
}

/// One cookie of `Network.getCookies` as `Network.setCookies` takes it. A cookie of the host alone
/// has no leading dot and must stay one: it is set by address, without a domain. Cookies that belong
/// to this site inside another one (`partitionKey`) are left out. One that would also go to another
/// consented site is kept to the first: the person agreed to a sign-in there only.
fn cookie(c: &Value, origin: &str, extra: &[String]) -> Option<Value> {
    if c.get("partitionKey").is_some_and(|k| !k.is_null()) {
        return None;
    }
    let (name, value, domain) = (c["name"].as_str()?, c["value"].as_str()?, c["domain"].as_str()?);
    let mut out = json!({
        "name": name, "value": value, "path": c["path"].as_str().unwrap_or("/"),
        "secure": c["secure"] == json!(true), "httpOnly": c["httpOnly"] == json!(true), "url": format!("{origin}/"),
    });
    let wide = |host: &str| host.ends_with(domain) || host == &domain[1..];
    if domain.starts_with('.') && !extra.iter().filter_map(|o| o.strip_prefix("https://")).any(wide) {
        out["domain"] = json!(domain);
    }
    if let Some(same_site) = c["sameSite"].as_str() {
        out["sameSite"] = json!(same_site);
    }
    // A cookie of the browser session has no end, or -1.
    if let Some(expires) = c["expires"].as_f64().filter(|at| *at > 0.0 && c["session"] != json!(true)) {
        out["expires"] = json!(expires);
    }
    Some(out)
}

/// Looks after an open site session until it is over, closes it and says why.
async fn watch<C: ServerCheck>(browser: &BrowserHostState, id: u64, target: &Target, check: &C, revoked: &(dyn Fn(&str) -> bool + Sync), (tick, every): (Duration, Duration)) -> &'static str {
    let mut asked = std::time::Instant::now();
    let why = loop {
        if let Some(why) = over(browser, id) {
            break why;
        }
        if revoked(&target.decision_id) {
            break "revoked-local";
        }
        if asked.elapsed() >= every {
            if !check.allowed(target, Use::Look).await {
                break "server-denied";
            }
            asked = std::time::Instant::now();
        }
        tokio::time::sleep(tick).await;
    };
    close_if(browser, |site| site.id == id);
    why
}

/// What the webview may see of it.
fn state(browser: &BrowserHostState) -> Value {
    let Ok(s) = browser.0.lock() else { return Value::Null };
    let Some(site) = s.site.as_ref().filter(|site| site.grant.active(browser::now_ms())) else { return Value::Null };
    json!({
        "decisionId": site.decision_id, "origin": site.grant.origin(), "extra": site.grant.extra_origins(), "signedIn": site.signed_in, "endsAt": site.grant.expires_at_ms(),
        "refused": site.proxy.refused().iter().map(|(host, times)| json!({ "host": host, "times": times })).collect::<Vec<_>>(),
    })
}

// ── commands ─────────────────────────────────────────────────────────────────

/// Opens the browser after the person's native yes. False: the person said no.
#[tauri::command]
pub async fn site_session_start(app: AppHandle, window: tauri::WebviewWindow, gov: State<'_, Governance>, browser: State<'_, BrowserHostState>, asks: State<'_, Asks>, wish: Wish) -> Result<bool, String> {
    admit(&window)?;
    let session = Session::open(&app)?;
    let root = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let saved = revocations(&app)?;
    let audit = |outcome: &str, summary: &str| ledger(&app, &gov, "site.session", outcome, summary);
    let host = Host {
        browser: &browser, root: &root, policy: crate::load_browser_policy(&app), resolver: browser::system_shared_resolver(), dial: site_proxy::dial(),
        spawn: &crate::spawn_browser, revoked: &|id| saved.has(id), audit: &audit,
    };
    let check = Live { server: &session, asks: &asks, now: &crate::now_ms };
    let confirm = |text: String| {
        let (app, window) = (&app, &window);
        async move { crate::native_confirm(app, Some(window), &text).await }
    };
    let Some(id) = start(&host, &check, &wish, confirm).await? else { return Ok(false) };
    let app = app.clone();
    let target = wish.target;
    tauri::async_runtime::spawn(async move {
        let (browser, asks) = (app.state::<BrowserHostState>(), app.state::<Asks>());
        let check = Live { server: &session, asks: &asks, now: &crate::now_ms };
        // A folder that cannot be found any more is a doubt, and doubt ends it.
        let revoked = |id: &str| revocations(&app).map_or(true, |saved| saved.has(id));
        let why = watch(&browser, id, &target, &check, &revoked, (TICK, EVERY)).await;
        let _ = ledger(&app, &app.state::<Governance>(), "site.session", why, &summary(&target.decision_id, None, Some(&target.origin)));
    });
    Ok(true)
}

/// The open site session, or null.
#[tauri::command]
pub async fn site_session_state(app: AppHandle, window: tauri::WebviewWindow, browser: State<'_, BrowserHostState>) -> Result<Value, String> {
    admit(&window)?;
    let now = state(&browser);
    // The screen asks once at its start, and again only while something is open.
    if now.is_null() {
        if let Ok(root) = app.path().app_cache_dir() {
            sweep(&root, std::time::SystemTime::now());
        }
    }
    Ok(now)
}

/// Ends it. The browser and its profile are gone afterwards.
#[tauri::command]
pub async fn site_session_end(window: tauri::WebviewWindow, browser: State<'_, BrowserHostState>) -> Result<(), String> {
    admit(&window)?;
    close_if(&browser, |_| true);
    Ok(())
}

#[cfg(test)]
mod tests;
