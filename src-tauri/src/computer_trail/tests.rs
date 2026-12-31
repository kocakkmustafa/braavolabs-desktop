use super::*;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

const NOTES: &str = "com.example.notes";

fn opened(trail: &Trail) -> Arc<AtomicUsize> {
    let told = Arc::new(AtomicUsize::new(0));
    let count = told.clone();
    trail.open(Arc::new(move || { count.fetch_add(1, SeqCst); }));
    told
}
fn act<'a>(op: &'a str, value: Option<&'a str>) -> Act<'a> {
    Act { op, app: NOTES, by: By::Pane, background: false, at: (None, None), value, revision: None }
}
fn shot(png: &str, revision: u64) -> Result<ComputerOut, String> {
    Ok(ComputerOut { ok: true, png: Some(png.into()), revision: Some(revision), points_width: Some(200.0), points_height: Some(100.0), ..Default::default() })
}
fn rows(trail: &Trail) -> Vec<Row> {
    trail.inner().view().steps
}

#[test]
fn nothing_is_recorded_before_the_page_asks() {
    let trail = Trail::default();
    trail.begin(act("click", None)).end(End::Done);
    trail.mark("taken");
    trail.keep_pictures(true);
    assert_eq!(*trail.inner().view().steps, []);
    assert!(!trail.inner().pictures);
    let told = opened(&trail);
    trail.begin(act("click", None)).end(End::Done);
    assert_eq!(rows(&trail).len(), 1);
    assert_eq!(told.load(SeqCst), 2, "once when it began, once when it ended");
}

#[test]
fn the_trail_holds_the_actions_in_their_order_with_how_each_ended() {
    let trail = Trail::default();
    opened(&trail);
    trail.begin(act("screenshot", None)).captured(&shot("one", 41));
    trail.begin(Act { at: (Some(50), Some(25)), revision: Some("41"), value: Some("41"), ..act("click", None) }).end(End::Sent);
    trail.mark("taken");
    trail.mark("returned");
    trail.begin(Act { by: By::Program { name: "Tool".into() }, background: true, ..act("type", Some("gizli söz")) }).end(End::Unknown);
    let running = trail.begin(Act { by: By::Run, ..act("scroll", Some("0,120")) });
    let all = rows(&trail);
    assert_eq!(all.iter().map(|r| (r.op.as_str(), r.end)).collect::<Vec<_>>(), [
        ("screenshot", End::Done), ("click", End::Sent), ("taken", End::Done), ("returned", End::Done), ("type", End::Unknown), ("scroll", End::Running),
    ]);
    assert_eq!((all[1].point, all[1].app.as_deref()), (Some((50, 25)), Some(NOTES)));
    assert_eq!((all[4].chars, all[4].background, all[4].by.clone()), (Some(9), true, Some(By::Program { name: "Tool".into() })));
    assert!(all.windows(2).all(|two| two[0].id < two[1].id && two[0].at <= two[1].at));
    drop(running);
    assert_eq!(rows(&trail)[5].end, End::Unknown, "a step nobody ended is not called done");
    trail.begin(act("screenshot", None)).captured(&Err::<ComputerOut, _>("no window"));
    assert_eq!(rows(&trail)[6].end, End::NotDone);
}

#[test]
fn a_typed_text_is_never_in_it() {
    let trail = Trail::default();
    opened(&trail);
    for (op, value) in [("type", "hunter2"), ("key", "h"), ("key", "shift+h"), ("key", "alt+h"), ("key", "ctrl+alt+h"), ("key", "space"), ("key", "shift+space"), ("key", "alt+space"), ("key", "ctrl+alt+space"), ("key", "hunter2")] {
        trail.begin(act(op, Some(value))).end(End::Sent);
    }
    assert!(rows(&trail).iter().all(|r| r.keys.is_none()));
    let page = serde_json::to_string(&trail.inner().view()).unwrap();
    assert!(!page.contains("hunter2") && page.contains("\"chars\":7"), "{page}");
    for (value, shown) in [("cmd+s", "cmd+s"), ("shift+ctrl+z", "ctrl+shift+z"), ("return", "return"), ("shift+tab", "shift+tab"), ("cmd+space", "cmd+space"), ("ctrl+space", "ctrl+space")] {
        trail.begin(act("key", Some(value))).end(End::Sent);
        assert_eq!(rows(&trail).last().unwrap().keys.as_deref(), Some(shown));
    }
}

/// The words the page's schema knows (src/computer-trail.ts).
#[test]
fn a_step_reaches_the_page_in_the_words_it_knows() {
    use serde_json::json;
    let words = [End::Running, End::Done, End::Sent, End::NotDone, End::Unknown].map(|end| json!(end));
    assert_eq!(words, ["running", "done", "sent", "notDone", "unknown"]);
    assert_eq!([json!(By::Pane), json!(By::Run), json!(By::Program { name: "Tool".into() })], [json!({ "kind": "pane" }), json!({ "kind": "run" }), json!({ "kind": "program", "name": "Tool" })]);
    let trail = Trail::default();
    opened(&trail);
    trail.keep_pictures(true);
    trail.begin(act("screenshot", None)).captured(&shot("one", 41));
    trail.begin(Act { at: (Some(5), Some(6)), revision: Some("41"), ..act("click", None) }).end(End::Sent);
    trail.mark("stopped");
    let mut page = json!(trail.inner().view());
    for step in page["steps"].as_array_mut().unwrap() { assert!(step.as_object_mut().unwrap().remove("at").unwrap().is_u64()); }
    assert_eq!(page, json!({ "pictures": true, "steps": [
        { "id": 1, "op": "screenshot", "app": NOTES, "by": { "kind": "pane" }, "background": false, "end": "done", "picture": 1, "size": [200.0, 100.0], "gone": false },
        { "id": 2, "op": "click", "app": NOTES, "by": { "kind": "pane" }, "background": false, "point": [5, 6], "end": "sent", "picture": 1, "size": [200.0, 100.0], "gone": false },
        { "id": 3, "op": "stopped", "background": false, "end": "done", "gone": false },
    ] }));
}

#[test]
fn pictures_stay_only_when_the_person_asks_and_deleting_removes_them() {
    let trail = Trail::default();
    opened(&trail);
    trail.begin(act("screenshot", None)).captured(&shot("before", 1));
    assert_eq!((rows(&trail)[0].picture, rows(&trail)[0].gone), (None, false));
    trail.keep_pictures(true);
    trail.begin(act("screenshot", None)).captured(&shot("kept", 2));
    let click = |revision| trail.begin(Act { at: (Some(1), Some(2)), revision: Some(revision), ..act("click", None) }).end(End::Sent);
    click("2");
    click("1");
    let all = rows(&trail);
    let id = all[1].id;
    assert_eq!((all[1].picture, all[2].picture, all[2].size), (Some(id), Some(id), Some((200.0, 100.0))));
    assert_eq!(all[3].picture, None, "the picture it was chosen on was not kept");
    assert_eq!(trail.picture(id).as_deref(), Some("kept"));
    let held = Arc::downgrade(trail.inner().steps[1].png.as_ref().unwrap());
    assert!(held.upgrade().is_some());

    trail.keep_pictures(false);
    assert!(held.upgrade().is_none(), "the bytes are gone, not only out of sight");
    assert_eq!((trail.picture(id), rows(&trail).len(), rows(&trail)[1].gone, rows(&trail)[2].picture), (None, 4, true, None));

    trail.keep_pictures(true);
    trail.begin(act("screenshot", None)).captured(&shot("again", 3));
    let id = rows(&trail)[4].id;
    let late = trail.begin(act("screenshot", None));
    trail.clear();
    late.captured(&shot("late", 4));
    assert_eq!((trail.picture(id), rows(&trail).len(), trail.inner().pictures), (None, 0, false), "a capture that was under way does not bring anything back");
    let late = trail.begin(act("click", None));
    trail.clear();
    trail.begin(act("scroll", None)).end(End::Sent);
    late.end(End::NotDone);
    assert_eq!(rows(&trail).iter().map(|r| (r.op.as_str(), r.end)).collect::<Vec<_>>(), [("scroll", End::Sent)], "nor does it end a step that came after");
    trail.clear();
    trail.begin(act("screenshot", None)).captured(&shot("next", 5));
    assert_eq!(rows(&trail)[0].picture, None, "after deleting, pictures are asked for anew");
}

#[test]
fn everything_goes_an_hour_after_the_last_step_on_either_clock() {
    let trail = Trail::default();
    let told = opened(&trail);
    trail.keep_pictures(true);
    trail.begin(act("screenshot", None)).captured(&shot("one", 1));
    let (now, wall, before) = (Instant::now(), wall_ms(), told.load(SeqCst));
    assert!(trail.look(now + KEEP - Duration::from_secs(5), wall));
    assert_eq!((rows(&trail).len(), told.load(SeqCst)), (1, before));
    assert!(!trail.look(now, wall + KEEP.as_millis() as u64 + 5_000), "also when the computer slept");
    assert_eq!((rows(&trail).len(), told.load(SeqCst)), (0, before + 1));
    let left = trail.inner();
    assert!(!left.pictures && !left.watched);
    drop(left);
    // It is not handed out either when nobody has looked at the time yet.
    trail.keep_pictures(true);
    trail.begin(act("screenshot", None)).captured(&shot("two", 2));
    let id = rows(&trail)[0].id;
    let over = || trail.inner().ends = Some(Deadline { at: Instant::now(), wall_ms: u64::MAX });
    over();
    let before = told.load(SeqCst);
    assert_eq!(trail.picture(id), None);
    assert!(rows(&trail).is_empty());
    assert_eq!(told.load(SeqCst), before + 1, "the page still lists what is gone");
    trail.begin(act("screenshot", None)).captured(&shot("two and a half", 2));
    over();
    assert!(trail.open(Arc::new(|| ())).steps.is_empty(), "nor when the page asks for the list");
    opened(&trail);
    // A step after the hour does not give the old ones another one.
    trail.keep_pictures(true);
    trail.begin(act("screenshot", None)).captured(&shot("three", 3));
    let late = trail.begin(act("click", None));
    over();
    trail.mark("stopped");
    assert_eq!(rows(&trail).iter().map(|r| r.op.clone()).collect::<Vec<_>>(), ["stopped"]);
    assert!(!trail.inner().pictures);
    late.end(End::Done);
    assert_eq!(rows(&trail).len(), 1);
}

#[test]
fn it_goes_by_itself_when_the_time_is_over() {
    assert!(KEEP + LOOK < Duration::from_secs(3600), "at the latest one hour");
    let trail = Trail::default();
    let told = opened(&trail);
    trail.inner().every = Some(Duration::from_millis(10));
    trail.keep_pictures(true);
    trail.begin(act("screenshot", None)).captured(&shot("one", 1));
    let held = Arc::downgrade(trail.inner().steps[0].png.as_ref().unwrap());
    let before = told.load(SeqCst);
    trail.inner().ends = Some(Deadline { at: Instant::now(), wall_ms: u64::MAX });
    let until = Instant::now() + Duration::from_secs(10);
    while told.load(SeqCst) == before && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
    assert!(held.upgrade().is_none(), "nobody asked, and the picture is gone");
    assert_eq!(told.load(SeqCst), before + 1);
}

#[test]
fn the_oldest_pictures_and_steps_make_room() {
    let trail = Trail::default();
    opened(&trail);
    trail.keep_pictures(true);
    let large = "x".repeat(MAX_BYTES / 2);
    for n in 0..3 { trail.begin(act("screenshot", None)).captured(&shot(&large, n)); }
    assert_eq!(rows(&trail).iter().map(|r| (r.picture.is_some(), r.gone)).collect::<Vec<_>>(), [(false, true), (true, false), (true, false)]);
    // A click says so too when the picture it was chosen on made room.
    trail.begin(Act { revision: Some("0"), ..act("click", None) }).end(End::Sent);
    trail.begin(Act { revision: Some("2"), ..act("click", None) }).end(End::Sent);
    assert_eq!(rows(&trail)[3..].iter().map(|r| (r.picture.is_some(), r.gone)).collect::<Vec<_>>(), [(false, true), (true, false)]);
    for _ in 0..MAX_STEPS { trail.mark("taken"); }
    assert_eq!(rows(&trail).len(), MAX_STEPS);
}

#[test]
fn a_session_starts_with_an_empty_trail_and_another_account_finds_none() {
    let state = ComputerState::default();
    let told = opened(state.trail());
    let id = state.start("0").unwrap().id;
    state.trail().keep_pictures(true);
    state.trail().begin(act("click", None)).end(End::Sent);
    state.handoff(&id, true, false).unwrap();
    let control = state.0.lock().unwrap().session.as_ref().unwrap().control_id.clone();
    state.handoff(&control, false, true).unwrap();
    assert_eq!(rows(state.trail()).iter().map(|r| r.op.clone()).collect::<Vec<_>>(), ["click", "taken", "returned"]);
    state.stop();
    state.stop(); // no session is left to stop
    assert_eq!(rows(state.trail()).iter().map(|r| r.op.clone()).collect::<Vec<_>>(), ["click", "taken", "returned", "stopped"], "after a Stop it can still be read");
    state.start("2").unwrap();
    assert!(rows(state.trail()).is_empty() && !state.trail().inner().pictures);

    let api = crate::api_proxy::ApiState::default();
    opened(api.computer.trail());
    api.computer.trail().begin(act("click", None)).end(End::Sent);
    api.retire_controls();
    assert!(rows(api.computer.trail()).is_empty());
    assert!(told.load(SeqCst) > 0);
}

fn ops(state: &ComputerState) -> Vec<String> {
    rows(state.trail()).iter().map(|r| r.op.clone()).collect()
}
/// A session with an open trail, and its control id.
fn running() -> (ComputerState, String) {
    let state = ComputerState::default();
    opened(state.trail());
    let id = state.start("0").unwrap().id;
    (state, id)
}
fn time_is_over(state: &ComputerState) {
    state.0.lock().unwrap().session.as_mut().unwrap().started -= Duration::from_secs(crate::computer::SESSION_MAX_SECS);
}

#[test]
fn a_session_that_a_limit_ends_gets_one_line() {
    // The last action.
    let (state, id) = running();
    for n in 1..=crate::computer::SESSION_MAX_ACTIONS {
        assert!(ops(&state).is_empty(), "before action {n}");
        state.finish_action(&id, false, Ok(ComputerOut::default())).unwrap();
    }
    assert_eq!(ops(&state), ["ended"]);
    state.note_limit();
    assert!(state.stop().is_some());
    assert_eq!(ops(&state), ["ended"], "said once, and not called a Stop of the person");

    // The time. A Stop that comes before anything noticed it finds the session already over.
    let (state, _) = running();
    state.note_limit();
    assert!(ops(&state).is_empty(), "the session still runs");
    time_is_over(&state);
    state.stop();
    assert_eq!(ops(&state), ["ended"]);
}

#[test]
fn the_line_of_a_limit_gives_no_further_time() {
    let ends = |state: &ComputerState| state.trail().inner().ends.map(|e| (e.at, e.wall_ms));
    let (state, _) = running();
    state.trail().begin(act("click", None)).end(End::Sent);
    state.trail().inner().ends = Some(Deadline::after(Instant::now(), wall_ms(), 60_000));
    let before = ends(&state);
    time_is_over(&state);
    state.note_limit();
    assert_eq!((ops(&state), ends(&state)), (vec!["click".to_string(), "ended".into()], before));
    // Where that line is the only one, it goes by itself as well.
    let (state, _) = running();
    time_is_over(&state);
    state.note_limit();
    assert!(ends(&state).is_some());
}

#[test]
fn the_end_of_the_time_is_said_when_nothing_else_happens() {
    let (state, _) = running();
    time_is_over(&state);
    state.note_limit_after(Duration::from_millis(10));
    let until = Instant::now() + Duration::from_secs(10);
    while ops(&state).is_empty() && Instant::now() < until { std::thread::sleep(Duration::from_millis(5)); }
    assert_eq!(ops(&state), ["ended"]);
    // Both places that need it call it: a new session sets the time, and a step that comes too late says it first.
    let code = include_str!("../lib.rs").replace("\r\n", "\n");
    let start = code.split_once("\nfn computer_session_start(").unwrap().1.split_once("\n}\n").unwrap().0;
    assert!(start.contains("state.note_limit_after(std::time::Duration::from_secs(computer::SESSION_MAX_SECS));"));
    let session = code.split_once("    // 1. Session.\n").unwrap().1;
    assert!(session.find("state.note_limit();").unwrap() < session.find("cur.session = None;").unwrap());
}

#[test]
fn done_is_said_only_of_what_was_read_back() {
    for (outcome, read_back, end) in [("applied", true, End::Done), ("applied", false, End::Sent), ("failed", true, End::NotDone), ("denied", false, End::NotDone), ("uncertain", true, End::Unknown), ("else", true, End::Unknown)] {
        assert_eq!(End::of(outcome, read_back), end, "{outcome}");
    }
}

#[test]
fn a_request_becomes_the_step_it_asks_for() {
    use serde_json::{from_value, json};
    let trail = Trail::default();
    opened(&trail);
    trail.begin(act("screenshot", None)).captured(&shot("one", 41));
    let first = rows(&trail)[0].id;
    let pane = |more: serde_json::Value| {
        let mut all = json!({ "app": NOTES, "sessionId": "s" });
        all.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        from_value::<crate::ComputerInput>(all).unwrap()
    };
    let program = json!({ "kind": "mcp", "label": "Tool" });
    trail.begin(pane(json!({ "op": "click", "x": 5, "y": 6, "value": "41", "background": true })).act()).end(End::Done);
    trail.begin(pane(json!({ "op": "type", "value": "abc", "revision": "41", "externalSource": program })).act()).end(End::Sent);
    let effect: crate::EffectInput = from_value(json!({ "approvalId": "a", "actionHash": "h", "controlId": "c", "app": NOTES, "op": "click", "x": 7, "y": 8, "value": "41" })).unwrap();
    trail.begin(effect.act(true)).end(End::Done);
    let all = rows(&trail);
    assert_eq!(all[1..].iter().map(|r| (r.op.as_str(), r.by.clone().unwrap(), r.background, r.point, r.chars)).collect::<Vec<_>>(), [
        ("click", By::Pane, true, Some((5, 6)), None),
        ("type", By::Program { name: "Tool".into() }, false, None, Some(3)),
        ("click", By::Run, true, Some((7, 8)), None),
    ]);
    let inner = trail.inner();
    assert!(inner.steps.iter().skip(1).all(|s| s.chosen_on == Some(first)));
}

/// Who gives an action to native writes it down before, and how it ended after.
#[test]
fn every_way_to_native_leaves_a_step() {
    let lib = include_str!("../lib.rs");
    let code = lib.replace("\r\n", "\n");
    assert_eq!(code.matches("|| native_action(&").count(), 2, "a new way needs its own line in the trail");
    for (from, end) in [("\nasync fn dispatch_checked(", "trace.end("), ("\nasync fn computer_effect_apply(", "trace.end(")] {
        let part = code.split_once(from).unwrap().1;
        let part = part.split_once("\n}\n").unwrap().0;
        let at = |what: &str| part.find(what).unwrap_or_else(|| panic!("{from}: {what}"));
        assert!(at(".trail().begin(") < at("|| native_action(&") && at("|| native_action(&") < at(end), "{from}");
    }
    // Only the main window gets any of it.
    let own = include_str!("../computer_trail.rs").replace("\r\n", "\n");
    let commands: Vec<&str> = own.split("#[tauri::command]\n").skip(1).collect();
    assert_eq!(commands.len(), 3);
    assert!(commands.iter().all(|c| c.split_once("{\n").unwrap().1.starts_with("    main_only(&window)?;\n")));
    assert!(own.contains("    if window.label() == MAIN_WINDOW_LABEL { Ok(()) } else { Err("));
    let stop = code.split_once("\nfn computer_session_stop(").unwrap().1.split_once("\n}\n").unwrap().0;
    assert!(stop.contains("state.stop()"));
    // Only a Mac has the look itself, so here its text is read.
    let look = include_str!("../computer_look/app.rs").replace("\r\n", "\n");
    let sight = look.split_once("pub async fn sight(").unwrap().1.split_once("\n    }\n").unwrap().0;
    let at = |what: &str| sight.find(what).unwrap_or_else(|| panic!("sight: {what}"));
    assert!(at(".trail().begin(") < at("look(port, ask, follow, wanted)") && at("look(port, ask, follow, wanted)") < at("trail.end("));
    assert!(sight.contains("trail.end(if matches!(sight, Sight::Picture(_) | Sight::Opened) { computer_trail::End::Done } else { computer_trail::End::NotDone });"));
    assert!(code.contains("if op == \"screenshot\" { trace.captured(&result); } else {"));
}
