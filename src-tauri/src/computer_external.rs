//! BIL-11: how a program outside this app (an SDK, a relay or an MCP client on this Mac) asks for
//! computer control. OFF: nothing listens until the computer pane asks for it, behind its flag.
//!
//! A program asks over a Unix socket in a folder only this user can open. The token it sends says who
//! it is: the user made it in the pane and named the program there, and only its SHA-256 is stored.
//! The caller can never name its own source. The request then goes to the main window, whose intake
//! (src/computer-external.ts) runs it through the same gate, native dialog and host checks as a pane
//! action. An answer goes back on the same connection. When the caller hangs up, or its access is
//! removed, the request is over: `serves` is false from then on and the host spends nothing for it.
//! Protocol: docs/external-computer-control.md.

#[cfg(target_os = "macos")]
pub use host::{sources_file, ExternalState};

#[cfg(not(target_os = "macos"))]
#[derive(Clone, Default)]
pub struct ExternalState {}

#[cfg(not(target_os = "macos"))]
impl ExternalState {
    pub fn open(&self, _: &crate::computer::ExternalSource) -> Option<String> {
        None
    }
    pub fn begin(&self, _: &str) -> bool {
        false
    }
    pub fn close(&self) {}
}

#[cfg(target_os = "macos")]
mod host;

// ── commands ────────────────────────────────────────────────────────────────

fn main_only(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == crate::MAIN_WINDOW_LABEL {
        Ok(())
    } else {
        Err("Main window required".into())
    }
}

#[cfg(not(target_os = "macos"))]
mod commands {
    use super::{main_only, ExternalState};
    use serde_json::Value;
    use tauri::{State, WebviewWindow};
    fn no<T>() -> Result<T, String> {
        Err(crate::computer_platform::unsupported_message(crate::computer_platform::current_os()))
    }
    #[tauri::command]
    pub fn computer_external_sources(window: WebviewWindow) -> Result<Value, String> {
        main_only(&window)?;
        no()
    }
    #[tauri::command]
    pub fn computer_external_add(window: WebviewWindow, kind: String, label: String) -> Result<Value, String> {
        main_only(&window)?;
        let _ = (kind, label);
        no()
    }
    #[tauri::command]
    pub fn computer_external_remove(window: WebviewWindow, id: String) -> Result<(), String> {
        main_only(&window)?;
        let _ = id;
        no()
    }
    #[tauri::command]
    pub async fn computer_external_listen(window: WebviewWindow, _state: State<'_, ExternalState>, on: bool) -> Result<(), String> {
        main_only(&window)?;
        if on {
            no()
        } else {
            Ok(())
        }
    }
    #[tauri::command]
    pub fn computer_external_reply(window: WebviewWindow, call_id: String, outcome: Value) -> Result<bool, String> {
        main_only(&window)?;
        let _ = (call_id, outcome);
        Ok(false)
    }
}

#[cfg(target_os = "macos")]
mod commands {
    use super::{main_only, sources_file, ExternalState};
    use serde_json::Value;
    use std::path::PathBuf;
    use std::sync::Arc;
    use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

    fn home(app: &AppHandle) -> Result<PathBuf, String> {
        app.path().home_dir().map_err(|_| "no home folder".to_string())
    }
    /// The programs the user let ask. Never a token.
    #[tauri::command]
    pub fn computer_external_sources(app: AppHandle, window: WebviewWindow, state: State<'_, ExternalState>) -> Result<Vec<super::host::SourceView>, String> {
        main_only(&window)?;
        state.list(&sources_file(&home(&app)?))
    }
    #[tauri::command]
    pub fn computer_external_add(app: AppHandle, window: WebviewWindow, state: State<'_, ExternalState>, kind: String, label: String) -> Result<super::host::Added, String> {
        main_only(&window)?;
        let home = home(&app)?;
        state.add(&sources_file(&home), &home, &kind, &label)
    }
    #[tauri::command]
    pub fn computer_external_remove(app: AppHandle, window: WebviewWindow, state: State<'_, ExternalState>, id: String) -> Result<(), String> {
        main_only(&window)?;
        state.remove(&sources_file(&home(&app)?), &id)
    }
    /// Async only because the listener needs the runtime around it.
    #[tauri::command]
    pub async fn computer_external_listen(app: AppHandle, window: WebviewWindow, state: State<'_, ExternalState>, on: bool) -> Result<(), String> {
        main_only(&window)?;
        if !on {
            state.close();
            return Ok(());
        }
        let home = home(&app)?;
        let target = app.clone();
        state.listen(sources_file(&home), &home, Arc::new(move |event, payload| target.emit_to(crate::MAIN_WINDOW_LABEL, event, payload).is_ok()))
    }
    /// False: the caller is gone.
    #[tauri::command]
    pub fn computer_external_reply(app: AppHandle, window: WebviewWindow, state: State<'_, ExternalState>, gov: State<'_, crate::Governance>, call_id: String, outcome: Value) -> Result<bool, String> {
        main_only(&window)?;
        // What was refused before the gate has no other line. Only a code from the fixed list's alphabet is written.
        let refused = (outcome["ok"] != true).then(|| outcome["code"].as_str().filter(|c| c.len() <= 20 && c.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')).unwrap_or("unknown").to_string());
        let who = state.answer(&call_id, outcome);
        if let (Some(who), Some(code), Ok(mut gate)) = (&who, refused, gov.0.lock()) {
            crate::audit_append(&app, &mut gate, "computer.external", "-", "refused", &format!("{} {code}", who.tag()), crate::computer_dispatch::wall_ms());
        }
        Ok(who.is_some())
    }
}
pub use commands::*;
