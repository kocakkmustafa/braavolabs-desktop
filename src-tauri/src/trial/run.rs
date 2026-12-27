//! BIL-04: the one trial that may run, its setting, and the way from the user's yes to the launch.

use super::host::{self, End, Launch, TrialApp};
use super::pulse::Pulse;
use super::{RunView, TrialView};
use crate::{computer, computer_dispatch, native_presentation, ComputerState, Governance};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewWindow};

/// The switch of this build. A page cannot set it.
const SWITCH: Option<&str> = option_env!("BRAAVO_BIL04_TRIAL");
pub const TRIAL_MAX: Duration = Duration::from_secs(10 * 60);
const BUSY: &str = "a trial app is already running";

pub fn on() -> bool {
    SWITCH == Some("1")
}

struct Run {
    name: String,
    bundle_id: String,
    network: bool,
    started: Instant,
    /// 0 until the app is started.
    pid: i32,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
struct Slot {
    run: Option<Run>,
    ended: Option<&'static str>,
    /// Braavolabs is quitting: nothing starts any more.
    closing: bool,
}

/// One run at a time. The slot is taken before the launch and free only when the process is gone.
#[derive(Clone, Default)]
pub struct TrialState(Arc<Mutex<Slot>>);

impl TrialState {
    fn slot(&self) -> MutexGuard<'_, Slot> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn view(&self, network: bool) -> TrialView {
        let slot = self.slot();
        TrialView { available: true, network, run: slot.run.as_ref().map(Run::view), ended: slot.ended }
    }

    /// The app that may be driven now, beside the user's own list. Control goes by bundle id, so not
    /// while another copy with the same id is open: that one is the user's.
    pub fn driven(&self) -> Option<String> {
        let (id, pid) = self.slot().run.as_ref().filter(|r| r.live()).map(|r| (r.bundle_id.clone(), r.pid))?;
        alone(&computer::host::pids_of(&id), pid).then_some(id)
    }

    /// The app that runs.
    pub fn bundle_id(&self) -> Option<String> {
        self.slot().run.as_ref().filter(|r| r.pid != 0).map(|r| r.bundle_id.clone())
    }

    /// The process of the trial with this bundle id: another copy of the app is not it.
    pub fn pid_of(&self, bundle_id: &str) -> Option<i32> {
        self.slot().run.as_ref().filter(|r| r.live() && r.bundle_id == bundle_id).map(|r| r.pid)
    }

    /// The process an agent may look at now, and how long its trial still runs: only a trial that cannot
    /// reach the network, and not while another copy of the app is open.
    pub fn seen_process(&self, bundle_id: &str) -> Option<(i32, Duration)> {
        let (pid, left) = self.slot().run.as_ref().filter(|r| r.live() && r.bundle_id == bundle_id && !r.network)
            .map(|r| (r.pid, TRIAL_MAX.saturating_sub(r.started.elapsed())))?;
        let open = computer::host::pids_of(bundle_id);
        (!left.is_zero() && open.contains(&pid) && alone(&open, pid)).then_some((pid, left))
    }

    /// The open process of an app that was ever tried: the trial itself, or the user's own copy.
    fn open_process(&self, bundle_id: &str) -> Option<i32> {
        self.pid_of(bundle_id).or_else(|| computer::host::pids_of(bundle_id).first().copied())
    }

    /// Ends the run and waits a moment for its process to go. `false`: it was told to, and is still there.
    pub fn stop_and_wait(&self) -> bool {
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            match self.slot().run.as_ref() {
                Some(r) => r.stop.store(true, SeqCst),
                None => return true,
            }
            if Instant::now() > until { return false; }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// At quit: also a start that is on its way finds the door closed.
    pub fn close(&self) {
        self.slot().closing = true;
        self.stop_and_wait();
    }

    /// Take the slot, launch, and give the slot back when the process is gone, whatever ended it.
    pub(super) fn launch(&self, app: &TrialApp, how: Launch, wanted: impl Fn() -> bool + Send + 'static, over: impl FnOnce(End) + Send + 'static) -> Result<RunView, String> {
        let stop = Arc::new(AtomicBool::new(false));
        {
            let mut slot = self.slot();
            if slot.closing { return Err("Braavolabs is closing".into()); }
            if slot.run.is_some() { return Err(BUSY.into()); }
            slot.run = Some(Run { name: app.name().into(), bundle_id: app.bundle_id().into(), network: how.network, started: Instant::now(), pid: 0, stop: stop.clone() });
            slot.ended = None;
        }
        let (at_start, at_end) = (self.clone(), self.clone());
        let started = host::launch(app, how, stop, wanted, move |pid| {
            if let Some(r) = at_start.slot().run.as_mut() { r.pid = pid; }
        }, move |end| {
            let mut slot = at_end.slot();
            slot.run = None;
            slot.ended = Some(end.word());
            drop(slot);
            over(end);
        });
        if let Err(e) = started {
            self.slot().run = None;
            return Err(e);
        }
        // It may be over already: then this says so, not that it runs.
        self.slot().run.as_ref().map(Run::view).ok_or_else(|| "the app closed right after its start".into())
    }
}

impl Run {
    /// Its process may still be seen or acted on: not once it was told to end.
    fn live(&self) -> bool {
        self.pid != 0 && !self.stop.load(SeqCst)
    }
    fn view(&self) -> RunView {
        RunView { name: self.name.clone(), bundle_id: self.bundle_id.clone(), network: self.network, remaining_secs: TRIAL_MAX.saturating_sub(self.started.elapsed()).as_secs() }
    }
}

fn alone(open: &[i32], trial: i32) -> bool {
    open.iter().all(|pid| *pid == trial)
}

fn setting(dir: &Path) -> PathBuf {
    dir.join("app-trial.json")
}

/// Only an exact `true` turns it on.
pub fn network_on(dir: &Path) -> bool {
    std::fs::read_to_string(setting(dir)).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()).is_some_and(|v| v["network"] == true)
}

/// One writer at a time, so that a network change cannot lose an app that was tried.
static SETTING: Mutex<()> = Mutex::new(());

/// No file is an empty setting; a file that cannot be read is an error, never "nothing was tried".
fn stored(dir: &Path) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    const ODD: &str = "the settings of app trials cannot be read (app-trial.json)";
    match std::fs::read_to_string(setting(dir)) {
        Ok(text) => serde_json::from_str(&text).map_err(|_| ODD.into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Default::default()),
        Err(_) => Err(ODD.into()),
    }
}

/// The new file takes the place of the old one at once: a crash leaves one of the two, never half a file.
fn change(dir: &Path, edit: impl FnOnce(&mut serde_json::Map<String, serde_json::Value>) -> Result<(), String>) -> Result<(), String> {
    let _one = SETTING.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = stored(dir)?;
    edit(&mut all)?;
    let new = dir.join("app-trial.json.new");
    crate::write_owner_only(&new, &serde_json::Value::from(all).to_string())?;
    std::fs::rename(&new, setting(dir)).map_err(|e| e.to_string())
}

fn store_network(dir: &Path, on: bool) -> Result<(), String> {
    change(dir, |all| { all.insert("network".into(), on.into()); Ok(()) })
}

fn listed(all: &serde_json::Map<String, serde_json::Value>) -> Result<Vec<String>, String> {
    all.get("tried").map_or(Ok(vec![]), |v| serde_json::from_value(v.clone()).map_err(|_| "the list of tried apps cannot be read".into()))
}

/// Every app that was ever tried here. It stays the agent's work, so Braavolabs never opens it itself.
fn tried(dir: &Path) -> Result<Vec<String>, String> {
    listed(&stored(dir)?)
}

/// Before the start: an app that cannot be remembered is not started.
fn remember(dir: &Path, bundle_id: &str) -> Result<(), String> {
    change(dir, |all| {
        let mut list = listed(all)?;
        if !list.iter().any(|t| t.eq_ignore_ascii_case(bundle_id)) { list.push(bundle_id.into()); }
        all.insert("tried".into(), list.into());
        Ok(())
    })
}

/// How an app may be brought to the front. `None`: it was never tried, so as any other app. `Some`: only
/// this open process, never by its bundle id, because macOS would open a closed app without the sandbox.
/// macOS does not tell the case of a bundle id apart, so neither does this.
pub fn tried_process(trial: &TrialState, dir: &Path, bundle_id: &str) -> Result<Option<Option<i32>>, String> {
    Ok(tried(dir)?.iter().any(|t| t.eq_ignore_ascii_case(bundle_id)).then(|| trial.open_process(bundle_id)))
}

fn locale(app: &AppHandle) -> String {
    app.state::<Governance>().0.lock().map(|g| g.ui_locale.clone()).unwrap_or_else(|_| "en".into())
}

fn audit(app: &AppHandle, outcome: &str, note: &str, ts: u64) {
    if let Ok(mut gate) = app.state::<Governance>().0.lock() {
        crate::audit_append(app, &mut gate, "computer.trial", "-", outcome, note, ts);
    }
}

pub async fn set_network(app: &AppHandle, window: &WebviewWindow, on: bool, ts: u64) -> Result<bool, String> {
    let dir = crate::config_dir(app)?;
    if on && !network_on(&dir) && !crate::native_confirm(app, Some(window), native_presentation::message(&locale(app), "trial_allow_network")).await {
        return Ok(false);
    }
    store_network(&dir, on)?;
    audit(app, "network", if on { "on" } else { "off" }, ts);
    Ok(on)
}

/// What the native question says: the app by its name, id and place, and what it may reach.
fn question(locale: &str, app: &TrialApp, network: bool) -> String {
    let text = |key| native_presentation::message(locale, key);
    format!("{}\n\n{}\n{}\n{}\n\n{}", text("trial_start"), app.name(), app.bundle_id(), app.path().display(), text(if network { "trial_network_on" } else { "trial_network_off" }))
}

/// The session behind a control id that may act now.
fn session_of(state: &ComputerState, control_id: &str) -> Option<String> {
    let slot = state.0.lock().ok()?;
    slot.session.as_ref().filter(|s| !s.manual && s.control_id == control_id && s.exhausted().is_none()).map(|s| s.id.clone())
}

/// Never waits: whoever holds the state at this moment may itself hang, and the watch over the trial goes
/// on. The next look decides then.
fn runs(state: &ComputerState, session: &str) -> bool {
    let slot = match state.0.try_lock() {
        Ok(slot) => slot,
        Err(TryLockError::WouldBlock) => return true,
        Err(TryLockError::Poisoned(_)) => return false,
    };
    slot.session.as_ref().is_some_and(|s| s.id == session && s.exhausted().is_none())
}

/// One launch, right after the user's yes: a permit for exactly this bundle and network setting, in
/// the ledger of the control session, taken at once. A Stop, a takeover or a phone effect that is
/// pending in between refuses it.
pub(super) fn permit(state: &ComputerState, control_id: &str, app: &TrialApp, network: bool, now: Instant) -> Result<(), String> {
    let what = format!("{}\n{}\n{network}", app.path().display(), app.executable());
    let (approval, effect) = (host::random_name()?, host::random_name()?);
    let mut slot = state.0.lock().map_err(|_| "computer state poisoned")?;
    if !slot.session.as_ref().is_some_and(|s| !s.manual && s.control_id == control_id && s.exhausted().is_none()) {
        return Err("computer control changed or expired".into());
    }
    let ttl = Duration::from_secs(5);
    slot.effects.arm(computer::EffectPermit {
        effect_id: effect, action_hash: computer_dispatch::hex(&computer::value_digest(Some(&what))), approval_id: approval, control_id: control_id.into(),
        app: app.bundle_id().into(), op: "launch".into(), x: None, y: None, value_digest: computer::value_digest(Some(&what)), png_sha256: None, place: None, background: false,
        expires: now + ttl, expires_wall_ms: computer_dispatch::wall_ms() + ttl.as_millis() as u64,
    })?;
    slot.effects.take(control_id, app.bundle_id(), "launch", None, None, Some(&what))?;
    Ok(())
}

/// `asked`: an agent asked for this app by its id, so only it may be chosen, and it runs only until the
/// switch beside it is on.
pub async fn start(app: &AppHandle, window: &WebviewWindow, control_id: &str, asked: Option<(&str, Arc<AtomicBool>)>, ts: u64) -> Result<Option<RunView>, String> {
    let (computer, trial) = (app.state::<ComputerState>().inner().clone(), app.state::<TrialState>().inner().clone());
    let session = session_of(&computer, control_id).ok_or("start a computer-control session first")?;
    if trial.slot().run.is_some() { return Err(BUSY.into()); }
    let dir = crate::config_dir(app)?;
    let home = app.path().home_dir().ok().and_then(|h| std::fs::canonicalize(h).ok()).ok_or("no home folder")?;
    let Some(chosen) = choose(app, window, &home.join(host::FOLDER)).await else { return Ok(None) };
    let within = home.clone();
    let target = tauri::async_runtime::spawn_blocking(move || {
        let target = host::check_app(&chosen, &within).map_err(|r| r.text().to_string())?;
        // Input goes by bundle id: a copy that runs already would get what is meant for the trial.
        if !computer::host::pids_of(target.bundle_id()).is_empty() { return Err("this app is already open; close it first".to_string()); }
        Ok(target)
    }).await.map_err(|e| e.to_string())??;
    if asked.as_ref().is_some_and(|(id, _)| *id != target.bundle_id()) { return Err("this is not the app the agent asked for".into()); }
    let network = network_on(&dir);
    let question = question(&locale(app), &target, network);
    // The question of an agent's step leaves the screen with that step.
    let yes = match &asked {
        Some(_) => crate::native_confirm_while(app, window, &question).await,
        None => crate::native_confirm(app, Some(window), &question).await,
    };
    if !yes {
        audit(app, "denied", target.bundle_id(), ts);
        return Ok(None);
    }
    let (logger, id, control) = (app.clone(), target.bundle_id().to_string(), control_id.to_string());
    let off = asked.map(|(_, off)| off);
    let over = move || off.as_ref().is_some_and(|off| off.load(SeqCst));
    // The line in the log is written there too: nobody may wait for this any more.
    tauri::async_runtime::spawn_blocking(move || {
        let log = logger.clone();
        let started = (move || {
            if over() { return Err("nobody waits for this app any more".to_string()); }
            permit(&computer, &control, &target, network, Instant::now())?;
            remember(&dir, target.bundle_id())?;
            let how = Launch { home, base: dir.join("app-trials"), network, limit: TRIAL_MAX, pulse: Pulse::of_main_thread() };
            trial.launch(&target, how, move || runs(&computer, &session) && !over(), move |end| audit(&logger, "ended", &format!("{id} · {}", end.word()), computer_dispatch::wall_ms()))
        })();
        match &started {
            Ok(r) => audit(&log, "started", &format!("{} · network {}", r.bundle_id, if r.network { "on" } else { "off" }), ts),
            Err(e) => audit(&log, "error", e, ts),
        }
        started.map(Some)
    }).await.map_err(|e| e.to_string())?
}

async fn choose(app: &AppHandle, window: &WebviewWindow, folder: &Path) -> Option<PathBuf> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().set_parent(window).set_directory(folder).add_filter("App", &["app"]).pick_file(move |file| { let _ = tx.send(file); });
    rx.await.ok()??.into_path().ok()
}

#[cfg(test)]
mod tests;
