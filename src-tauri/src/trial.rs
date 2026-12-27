//! BIL-04: the app trial. The user starts the app the agent is building, isolated and for a limited
//! time, and the agent tests it on the governed `computer_*` path. OFF: a build without
//! `BRAAVO_BIL04_TRIAL=1` starts nothing and stores no setting. Only that protects; the flag of the
//! pane decides what the page shows. macOS only.
//!
//! The page can only ask for a start. The app is chosen in a native file dialog and confirmed in a
//! native question; native then arms a one-use [`crate::computer::EffectPermit`] for exactly that
//! bundle and network setting, and takes it for the one launch. The run belongs to the control
//! session it was started in: Stop, a sign-out or a new session ends it.
//! What is isolated and what is not: docs/macos-app-trial.md.

use serde::Serialize;
use tauri::{AppHandle, State, WebviewWindow};

#[cfg(target_os = "macos")]
pub mod host;
#[cfg(target_os = "macos")]
mod pulse;
#[cfg(target_os = "macos")]
mod run;
#[cfg(target_os = "macos")]
pub use run::TrialState;

const SWITCHED_OFF: &str = "app trials are off in this build";

/// This build can start a trial.
pub fn on() -> bool {
    #[cfg(target_os = "macos")]
    { run::on() }
    #[cfg(not(target_os = "macos"))]
    { false }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    pub name: String,
    pub bundle_id: String,
    pub network: bool,
    pub remaining_secs: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrialView {
    /// This build can start a trial.
    pub available: bool,
    /// The user's setting for the next trial. Off until they turn it on.
    pub network: bool,
    pub run: Option<RunView>,
    /// Why the last run of this app start ended: stopped, time, session, closed or frozen.
    pub ended: Option<&'static str>,
}

#[cfg(not(target_os = "macos"))]
#[derive(Clone, Default)]
pub struct TrialState {}

#[cfg(not(target_os = "macos"))]
impl TrialState {
    pub fn bundle_id(&self) -> Option<String> {
        None
    }
    pub fn driven(&self) -> Option<String> {
        None
    }
    pub fn stop_and_wait(&self) -> bool { true }
    pub fn close(&self) {}
}

/// BIL-04: an agent asks its owner to start this very app. `None`: the owner chose none or said no.
/// `off`: once it is true nobody wants the app any more, before its start or after it.
#[cfg(target_os = "macos")]
pub async fn start_for(app: &AppHandle, window: &WebviewWindow, control_id: &str, bundle_id: &str, off: std::sync::Arc<std::sync::atomic::AtomicBool>) -> Result<Option<RunView>, String> {
    if !run::on() { return Err(SWITCHED_OFF.into()); }
    run::start(app, window, control_id, Some((bundle_id, off)), crate::computer_dispatch::wall_ms()).await
}

/// At app start: private folders that a killed Braavolabs left behind.
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub fn clean_up(config: &std::path::Path) {
    #[cfg(target_os = "macos")]
    if run::on() {
        let base = config.join("app-trials");
        std::thread::spawn(move || host::sweep(&base));
    }
}

/// How an action may bring this app to the front, see [`run::tried_process`].
#[cfg(target_os = "macos")]
pub fn tried_process(app: &AppHandle, bundle_id: &str) -> Result<Option<Option<i32>>, String> {
    use tauri::Manager;
    if !run::on() { return Ok(None); }
    run::tried_process(&app.state::<TrialState>(), &crate::config_dir(app)?, bundle_id)
}

fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != crate::MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    Ok(())
}

#[tauri::command]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub fn app_trial_status(app: AppHandle, window: WebviewWindow, trial: State<'_, TrialState>) -> Result<TrialView, String> {
    main_only(&window)?;
    #[cfg(target_os = "macos")]
    if run::on() { return Ok(trial.view(run::network_on(&crate::config_dir(&app)?))); }
    Ok(TrialView::default())
}

/// Turning the network on is asked natively. Turning it off is not. A trial that runs keeps what it was started with.
#[tauri::command]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub async fn app_trial_network(app: AppHandle, window: WebviewWindow, on: bool, ts: Option<u64>) -> Result<bool, String> {
    main_only(&window)?;
    #[cfg(target_os = "macos")]
    if run::on() { return run::set_network(&app, &window, on, ts.unwrap_or(0)).await; }
    Err(SWITCHED_OFF.into())
}

/// `None`: the user chose no app or said no.
#[tauri::command]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub async fn app_trial_start(app: AppHandle, window: WebviewWindow, control_id: String, ts: Option<u64>) -> Result<Option<RunView>, String> {
    main_only(&window)?;
    #[cfg(target_os = "macos")]
    if run::on() { return run::start(&app, &window, &control_id, None, ts.unwrap_or(0)).await; }
    Err(SWITCHED_OFF.into())
}

/// Returns when the app is gone. `false`: it was told to end, but macOS has not ended it yet.
#[tauri::command]
pub async fn app_trial_stop(window: WebviewWindow, trial: State<'_, TrialState>) -> Result<bool, String> {
    main_only(&window)?;
    let trial = trial.inner().clone();
    tauri::async_runtime::spawn_blocking(move || trial.stop_and_wait()).await.map_err(|e| e.to_string())
}
