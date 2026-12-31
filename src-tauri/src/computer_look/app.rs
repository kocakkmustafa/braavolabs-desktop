//! The look in the running app: the question, the capture, the line in the log, and the commands.

use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use tauri::{AppHandle, Manager, State, WebviewWindow};

use super::{kept, Look, Memory};
use crate::api_proxy::{self, NativeSession};
use crate::computer_executor::{self as executor, key::Owner, LookAsk};
use crate::{computer_dispatch as dispatch, native_presentation, ComputerState, ExecutorPort, MAIN_WINDOW_LABEL};

/// The one yes to an agent's looks, see [`Memory`].
#[derive(Clone, Default)]
pub struct LookState(Arc<Mutex<Memory<NativeSession>>>);

impl LookState {
    fn with<T>(&self, work: impl FnOnce(&mut Memory<NativeSession>) -> T) -> T {
        work(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }
    pub fn end(&self) {
        self.with(|m| m.end());
    }
}

/// What the person reads before an agent sees anything. `None`: it would not fit in full.
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub fn question(ask: &LookAsk, minutes: u64) -> Option<String> {
    let (_, provider) = ask.picture.as_ref()?;
    let step: String = crate::sanitize_field(&ask.step).chars().filter(|c| !crate::unseen(*c)).collect();
    let text = |key| native_presentation::message("en", key).to_string();
    let mut lines = vec![text("look_start"), format!("App: {}", ask.app)];
    lines.push(ask.window.as_ref().map_or_else(|| text("look_any_window"), |w| format!("Window: {w}")));
    lines.extend([format!("Step: {step}"), format!("Provider: {provider}"), format!("Pictures: {}", super::MAX), format!("Minutes: {minutes}"), text("look_limits")]);
    let all = lines.join("\n");
    (all.chars().count() <= crate::DIALOG_MAX_CHARS).then_some(all)
}

/// One line of this computer's log. Never a picture, its hash or a title.
fn log(app: &AppHandle, outcome: &str, note: &str) {
    if let Ok(mut gate) = app.state::<crate::Governance>().0.lock() {
        crate::audit_append(app, &mut gate, "computer.look", "-", outcome, note, dispatch::wall_ms());
    }
}

fn about(ask: &LookAsk) -> String {
    let what = ask.picture.as_ref().map_or_else(|| "open".into(), |(n, provider)| format!("picture {n} · {provider}"));
    format!("{} · {} · {what}", ask.run_id, ask.app)
}

/// The same bytes that were sent, for the report on this computer. `sure`: the server said it has them.
/// Without its answer the agent may have seen them, so they are kept too.
pub fn keep(port: &ExecutorPort, ask: &LookAsk, look: &Look, sure: bool) {
    let saved = || {
        let ((number, _), dir) = (ask.picture.as_ref()?, crate::config_dir(&port.app).ok()?);
        let (owner, session) = api_proxy::native_session(&port.app.state(), &dir, crate::make_backend(&dir).as_ref())?;
        kept::sweep(&dir, SystemTime::now());
        (session == port.session).then(|| kept::save(&dir, &owner, &ask.run_id, &ask.attempt, *number, &look.png))?.ok()
    };
    let note = if saved().is_some() { "kept for the report" } else { "not kept for the report" };
    log(&port.app, if sure { "sent" } else { "maybe sent" }, &format!("{} · {note}", about(ask)));
}

#[cfg(target_os = "macos")]
pub use mac::{may_follow, sight, still};

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::computer_executor::Port;
    use crate::computer_external::while_wanted;
    use crate::computer_look::{host, on, Sight, Who, Why, MAX, TIME};
    use crate::computer_trail;
    use crate::trial::{self, TrialState};
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
    use std::time::{Duration, Instant};
    use tauri::Emitter;

    type Wanted<'a> = &'a (dyn Fn() -> bool + Send + Sync);

    /// Everything a yes to this look is for, and how long the trial still runs. `None`: this app is not
    /// one that may be seen now. The one place that decides it.
    fn looker(port: &ExecutorPort, ask: &LookAsk) -> Option<(Who<NativeSession>, Duration)> {
        let (pid, left) = port.app.state::<TrialState>().seen_process(&ask.app)?;
        let who = Who {
            run_id: ask.run_id.clone(), attempt: ask.attempt.clone(), step: ask.step.clone(), app: ask.app.clone(), window: ask.window.clone(),
            provider: ask.picture.as_ref()?.1.clone(), pid, control_id: port.control.clone()?, session: port.session.clone(),
        };
        Some((who, left))
    }

    /// Another picture may be taken without a question.
    pub fn may_follow(port: &ExecutorPort, ask: &LookAsk) -> bool {
        on() && looker(port, ask).is_some_and(|(who, _)| port.app.state::<LookState>().with(|m| m.open(&who, Instant::now(), dispatch::wall_ms())))
    }

    /// The yes to this very picture still holds.
    pub fn still(port: &ExecutorPort, ask: &LookAsk) -> bool {
        port.live() && looker(port, ask).is_some_and(|(who, _)| port.app.state::<LookState>().with(|m| m.holds(&who, Instant::now(), dispatch::wall_ms())))
    }

    pub async fn sight(port: &ExecutorPort, ask: &LookAsk, follow: bool, wanted: Wanted<'_>) -> Sight {
        let trail = port.app.state::<ComputerState>().trail().begin(computer_trail::Act {
            op: if ask.picture.is_none() { "open" } else { "look" }, app: &ask.app, by: computer_trail::By::Run,
            background: false, at: (None, None), value: None, revision: None,
        });
        let sight = if !on() {
            Sight::NotShown
        } else if ask.picture.is_none() {
            open(port, ask, wanted).await
        } else {
            look(port, ask, follow, wanted).await
        };
        // The trail does not get the picture: it lies with the report of its run, see [`keep`].
        trail.end(if matches!(sight, Sight::Picture(_) | Sight::Opened) { computer_trail::End::Done } else { computer_trail::End::NotDone });
        // How it ended here. A picture that then leaves gets a line of its own, see [`keep`].
        match &sight {
            Sight::Picture(l) => log(&port.app, "taken", &format!("{} · {} x {} · {} hidden", about(ask), l.width, l.height, l.hidden)),
            Sight::NoPicture(why) => log(&port.app, sight.word(), &format!("{} · {}", about(ask), why.note())),
            other => log(&port.app, other.word(), &about(ask)),
        }
        sight
    }

    async fn look(port: &ExecutorPort, ask: &LookAsk, follow: bool, wanted: Wanted<'_>) -> Sight {
        let (state, now, wall) = (port.app.state::<LookState>(), Instant::now, dispatch::wall_ms);
        let Some((who, trial_left)) = looker(port, ask) else { return Sight::NotShown };
        if state.with(|m| m.refused(&who)) {
            return Sight::Declined;
        }
        if !state.with(|m| m.open(&who, now(), wall())) {
            if follow {
                return Sight::NoPicture(Why::Ended);
            }
            let session_left = port.app.state::<ComputerState>().0.lock().ok().and_then(|s| s.session.as_ref().map(|s| s.view().remaining_secs)).unwrap_or(0);
            // In whole minutes, and it holds no longer than was said.
            let minutes = TIME.min(trial_left).as_secs().min(session_left) / 60;
            let until = dispatch::Deadline::after(now(), wall(), minutes * 60_000);
            let Some(window) = port.app.get_webview_window(MAIN_WINDOW_LABEL).filter(|_| minutes > 0) else { return Sight::NoPicture(Why::Ended) };
            let Some(question) = question(ask, minutes) else { return Sight::NoPicture(Why::TooLong) };
            let same = || wanted() && looker(port, ask).is_some_and(|(w, _)| w == who);
            let asked = Instant::now();
            match crate::asked_while(&port.app, &window, crate::native_confirm_while(&port.app, &window, &question), same).await {
                Some(true) => {
                    state.with(|m| m.allow(who.clone(), until.left_ms(now(), wall()), now(), wall()));
                    // A Stop that came between the answer and here has already ended the yes before this one.
                    if !wanted() {
                        state.end();
                        return Sight::NoPicture(Why::Ended);
                    }
                    log(&port.app, "allowed", &format!("{} · at most {MAX} · {minutes} min", about(ask)));
                }
                // Nobody answered. That is no yes, and it is no "no" either.
                Some(false) if asked.elapsed() >= crate::APPROVAL_DIALOG_TIMEOUT => return Sight::NoPicture(Why::NoAnswer),
                Some(false) => {
                    state.with(|m| m.refuse(&who));
                    return Sight::Declined;
                }
                None => return Sight::NoPicture(Why::Ended),
            }
        }
        let Some(used) = state.with(|m| m.take(&who, now(), wall())) else { return Sight::NoPicture(Why::Ended) };
        let _ = port.app.emit_to(MAIN_WINDOW_LABEL, "computer-look", serde_json::json!({ "app": ask.app, "used": used, "of": MAX }));
        let may = || wanted() && still(port, ask);
        tokio::task::block_in_place(|| host::picture(who.pid, ask.window.as_deref(), &may)).map_or_else(Sight::NoPicture, Sight::Picture)
    }

    /// The person chooses the app and starts it, as without an agent. It must be the one that was asked for.
    async fn open(port: &ExecutorPort, ask: &LookAsk, wanted: Wanted<'_>) -> Sight {
        if port.app.state::<TrialState>().seen_process(&ask.app).is_some() {
            return Sight::Opened;
        }
        let (Some(window), Some(control)) = (port.app.get_webview_window(MAIN_WINDOW_LABEL), &port.control) else { return Sight::NotShown };
        let mut out = Sight::NotShown;
        // Once this is set the app does not start, and one that has started ends.
        let off = Arc::new(AtomicBool::new(false));
        let start = async {
            out = match trial::start_for(&port.app, &window, control, &ask.app, off.clone()).await {
                Ok(Some(_)) => Sight::Opened,
                Ok(None) => Sight::Declined,
                Err(_) => Sight::NotShown,
            };
            true
        };
        if while_wanted(start, wanted).await.is_none() {
            off.store(true, SeqCst);
            return Sight::NotShown;
        }
        out
    }
}

const OFF: &str = "looks are off in this build";

/// BIL-02: let an agent see the app that runs as a trial here, or have it opened. `follow`: the user did
/// not press start for this one. Returns how it ended, never a picture.
#[tauri::command]
pub async fn computer_executor_see(app: AppHandle, window: WebviewWindow, state: State<'_, ComputerState>, executor: State<'_, executor::ExecutorState>, control_id: String, step: executor::Chosen, follow: bool) -> Result<&'static str, String> {
    let since = executor.now(); // before anything slow: a Stop from here on counts
    if !super::on() { return Err(OFF.into()); }
    let (_, backend, owner, port) = crate::executor_start(&app, &window, &state, control_id)?;
    crate::outside_step(&app, None, &step)?; // no program from outside starts a look
    let want = executor::Wanted { chosen: step, since };
    executor.see(dispatch::PINNED, backend.as_ref(), owner, port, want, follow).await.map_err(String::from)
}

/// The signed-in account, for the pictures of its reports on this computer.
fn account(app: &AppHandle, window: &WebviewWindow) -> Result<(std::path::PathBuf, Owner), String> {
    if window.label() != MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    if !super::on() { return Err(OFF.into()); }
    let dir = crate::config_dir(app)?;
    let (owner, _) = api_proxy::native_session(&app.state(), &dir, crate::make_backend(&dir).as_ref()).ok_or("not signed in")?;
    Ok((dir, owner))
}

/// Which pictures of a run are on this computer. Never the pictures.
#[tauri::command]
pub async fn computer_look_pictures(app: AppHandle, window: WebviewWindow, run_id: String) -> Result<Vec<kept::Entry>, String> {
    let (dir, owner) = account(&app, &window)?;
    kept::sweep(&dir, SystemTime::now());
    Ok(kept::list(&dir, &owner, &run_id))
}

/// One picture, because the user opened it.
#[tauri::command]
pub async fn computer_look_picture(app: AppHandle, window: WebviewWindow, run_id: String, id: String) -> Result<Option<String>, String> {
    use base64::Engine;
    let (dir, owner) = account(&app, &window)?;
    kept::sweep(&dir, SystemTime::now());
    Ok(kept::read(&dir, &owner, &run_id, &id).map(|png| base64::engine::general_purpose::STANDARD.encode(png)))
}

/// `false`: something is still there.
#[tauri::command]
pub async fn computer_look_delete(app: AppHandle, window: WebviewWindow, run_id: String) -> Result<bool, String> {
    let (dir, owner) = account(&app, &window)?;
    Ok(kept::delete(&dir, &owner, &run_id))
}
