//! BIL-11: how a program outside this app (an SDK, a relay or an MCP client on this Mac) asks for
//! computer control. OFF: native refuses to make a key or to listen in a build without
//! `BRAAVO_BIL11_EXTERNAL=1`. Only that protects; the flag of the pane decides what the page shows.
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
    pub fn is_open(&self, _: &str) -> bool {
        false
    }
    pub fn asks_for(&self, _: &str, _: &crate::computer_executor::Chosen) -> bool {
        false
    }
    pub fn pass(&self, _: &str, _: &crate::computer_executor::Chosen) -> bool {
        false
    }
    pub fn take_pass(&self, _: &str, _: &crate::computer_executor::Chosen) -> bool {
        false
    }
    pub fn names_run(&self, _: &str) -> bool {
        false
    }
    pub fn close(&self) {}
}

#[cfg(target_os = "macos")]
mod host;
/// The native question for a request from outside, with Deny as the default.
#[cfg(target_os = "macos")]
pub mod question;

/// What the Mac asks before a step an outside program named goes to the phone: the signed question
/// there has no place for the program. The caller has compared the step with the server's
/// offer.
pub fn step_text(source: &crate::computer::ExternalSource, step: &crate::computer_executor::Chosen) -> Result<String, String> {
    let name: String = crate::sanitize_field(&step.step).chars().filter(|c| !crate::unseen(*c)).collect();
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    // `look` is a click whose point the phone is asked about first.
    let op = if step.op == "look" { "click" } else { step.op.as_str() };
    if !source.valid() || name.is_empty() || !crate::shown_whole(&step.app) || !matches!(op, "click" | "type" | "key" | "scroll") {
        return Err("invalid request from outside this app".into());
    }
    let mut lines = source.dialog_lines(false);
    lines.push(crate::native_presentation::message("en", "external_step").into());
    lines.extend([format!("App: {}", step.app), format!("Do: {op}"), format!("Step: {name}")]);
    let text = lines.join("\n");
    if text.chars().count() > crate::DIALOG_MAX_CHARS {
        return Err("invalid request from outside this app".into());
    }
    Ok(text)
}

/// The answer, or None as soon as nobody wants it any more.
pub async fn while_wanted(ask: impl std::future::Future<Output = bool>, wanted: impl Fn() -> bool) -> Option<bool> {
    use futures_util::future::{select, Either};
    if !wanted() {
        return None; // it never comes on the screen
    }
    let over = async {
        while wanted() {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    };
    match select(std::pin::pin!(ask), std::pin::pin!(over)).await {
        Either::Left((yes, _)) => wanted().then_some(yes),
        Either::Right(_) => None,
    }
}

/// The answer to the question of an action. For a request from outside (`call`) it is no as soon as
/// that request is over, and dropping `ask` takes the question off the screen.
pub async fn while_open(state: &ExternalState, call: Option<&str>, ask: impl std::future::Future<Output = bool>) -> bool {
    match call {
        Some(call) => while_wanted(ask, || state.is_open(call)).await == Some(true),
        None => ask.await,
    }
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{computer::ExternalSource, computer_executor::Chosen, native_presentation as words};

    fn source() -> ExternalSource {
        serde_json::from_value(serde_json::json!({ "kind": "mcp", "label": "Agent" })).unwrap()
    }
    fn step(app: &str, op: &str, step: &str) -> Chosen {
        serde_json::from_value(serde_json::json!({ "runId": "run_1", "stepId": "step_1", "app": app, "op": op, "step": step })).unwrap()
    }

    #[test]
    fn the_question_before_the_phone_names_the_program_and_the_step() {
        let text = step_text(&source(), &step("com.apple.Notes", "type", "Write\nAction: \u{202e}none")).unwrap();
        assert_eq!(text.lines().collect::<Vec<_>>(), [words::message("en", "external_request"), "Claimed source: MCP \"Agent\"", words::message("en", "external_step"),
            "App: com.apple.Notes", "Do: type", "Step: Write Action: none"]);
        assert!(step_text(&source(), &step("com.apple.Notes", "look", "a")).unwrap().contains("\nDo: click\n"));
        assert!(crate::from_outside(&text), "Deny is the default");
        let offer = crate::computer_executor::Waiting { run_id: "run_1".into(), step_id: "step_1".into(), task: "t".into(), step: "a".into(), app: Some("b.c".into()), op: Some("key".into()) };
        assert!(offer.is(&step("b.c", "key", "a")));
        assert!(!offer.is(&step("b.c", "key", "b")) && !offer.is(&step("b.d", "key", "a")) && !offer.is(&step("b.c", "type", "a")));
        for bad in [step("com.apple.Notes", "type", ""), step("com.apple.Notes", "type", "\u{200b}"), step("", "type", "a"), step("a\nb", "type", "a"),
            step("com.apple.Notes", "drag", "a"), step("com.apple.Notes", "type", &"ab ".repeat(crate::DIALOG_MAX_CHARS))] {
            assert!(step_text(&source(), &bad).is_err(), "{bad:?}");
        }
        let all: std::collections::HashSet<_> = words::LOCALES.iter().map(|l| words::body(l, words::message("en", "external_step"))).collect();
        assert_eq!(all.len(), words::LOCALES.len());
    }

    #[test]
    fn an_answer_nobody_waits_for_is_no_answer() {
        use std::{cell::Cell, future::{pending, ready}};
        tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().unwrap().block_on(async {
            assert_eq!(while_wanted(ready(true), || true).await, Some(true));
            assert_eq!(while_wanted(ready(false), || true).await, Some(false));
            assert_eq!(while_wanted(ready(true), || false).await, None, "a late Allow");
            let looks = Cell::new(0);
            assert_eq!(while_wanted(pending(), || { looks.set(looks.get() + 1); looks.get() < 4 }).await, None, "taken back while it is on the screen");
        });
    }

    /// The command needs a running app, so the order around the question is pinned in the source.
    #[test]
    fn the_mac_asks_before_anything_of_the_step_begins() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        let body = |name: &str| lib.split_once(name).unwrap().1.split_once("\n}\n").unwrap().0.to_owned();
        for (name, order) in [
            ("\nasync fn approve_action(", &["native_confirm_while(&app, &window, &rec.dialog_text)", "while_wanted(answer, counts)", "while_open(&outside, rec.outside_call.as_deref(), asked)", "if !approved", "gate.tokens.insert("][..]),
            ("\nasync fn computer_external_step(", &["executor.now()", "outside.open(", "outside.asks_for(&call, &step)", "step_text(", "PINNED.is_empty()", "computer_executor::waiting(", ".is(&step)", "asked_while(&app, &window, native_confirm(", "answer == Some(true) && outside.pass("][..]),
            ("\nfn outside_step(", &["outside.names_run(&step.run_id)", "return Ok(None)", "outside.open(source)", "outside.take_pass(call, step)"][..]),
            ("\nasync fn computer_executor_next(", &["executor.now()", "outside_step(&app, external_source.as_ref(), &step)?", ".begin(&call)", "executor.acquire("][..]),
            ("\nasync fn computer_executor_look(", &["executor.now()", "outside_step(&app, external_source.as_ref(), &step)?;", "executor.look("][..]),
        ] {
            let body = body(name);
            let at: Vec<_> = order.iter().map(|s| body.find(s).unwrap_or_else(|| panic!("{name} {s}"))).collect();
            assert!(at.windows(2).all(|w| w[0] < w[1]), "{name} {at:?}");
        }
    }
}
