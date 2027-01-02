//! BIL-02 e: what a person reads before this computer types, presses keys or scrolls. Contract:
//! platform `packages/api/src/modules/run/execution-grant.md`, "Readable review".
//!
//! The place comes from the system, read here in native code: the window the input would go to and
//! the field that has the focus in it. The server puts it next to the exact text into the grant the
//! phone signs, and sends the same review back. Native shows that review here, and the input goes
//! nowhere else: the place is read again right before the first key and between the parts of a text.
//!
//! All of it may be private: never log it, never write it to the audit log or to disk.

use serde::{Deserialize, Serialize};

pub const KIND: &str = "computer.input.v1";

pub const NO_WINDOW: &str = "no window of the app is open on this computer";
pub const NO_FIELD: &str = "the app does not say which field has the focus";
pub const PASSWORD: &str = "a password field has the focus";
pub const TOO_LONG: &str = "the names of the window and the field are too long to show";
pub const UNSHOWN: &str = "what would be done could not be shown on this computer";
/// The window or the field is another one than the person was shown.
pub const MOVED: &str = "the window or the field changed since the approval";
/// Before the reason when a text stopped in the middle.
pub const PART_SENT: &str = "part of the text was sent, the rest was not: ";
pub const NO_KEY: &str = "this keyboard has no key for the approved combination";
/// Nothing is typed into one: it could make other characters of the approved ones.
pub const INPUT_METHOD: &str = "an input method is active, or macOS does not name the keyboard";

/// Why the rest of a text was refused. What went out before it is in the field, so it never says that nothing did.
#[cfg(any(test, not(target_os = "macos")))]
pub fn rest_refused(sent: bool, why: &str) -> String {
    if !sent {
        return why.to_string();
    }
    format!("{PART_SENT}{}", why.trim_end_matches("; nothing was sent"))
}

/// BIL-07: a step in the background is written down before it is done, or it is not done.
pub const NO_LINE: &str = "the step could not be written to the audit log";

/// BIL-07: what macOS or this app does not allow without taking the focus is refused, never done in front instead.
pub const NOT_BEHIND: &str = "this step cannot be done in the background";
/// Not for ever: it is over when the menu is closed.
pub const MENU_OPEN: &str = "a menu of the app is open";
/// Another window is the one at the point of a click or a scroll.
pub const COVERED: &str = "another window covers that point; the action was cancelled";
/// The same sentence for the person (`why`), but the log says which check it was: only `COVERED` alone means
/// that the list of windows names another window there. This one: by the list the point is free, and macOS
/// would give the click to another window all the same.
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
pub const COVERED_HIT: &str = "another window covers that point; the action was cancelled: macOS would give the click to another one";
/// The picture the step was chosen on is not what the window shows, or it is too old.
pub const CHANGED: &str = "preview changed";
// The same sentence for the person (`why`), but the log says which check it was: only `CHANGED` alone means
// that the picture itself is another one.
pub const CHANGED_NONE: &str = "preview changed: there is no preview for this input any more";
pub const CHANGED_YES: &str = "preview changed: the yes was for another picture";
pub const CHANGED_SINCE: &str = "preview changed: too old, or something was done since";
pub const CHANGED_PLACE: &str = "preview changed: the window moved during the check";
/// macOS no longer lets this app read or capture windows.
pub const NO_PERMISSION: &str = "a permission of the system is gone; the action was cancelled";
/// Off macOS no permission stands behind an input: the screen is locked, or something else has the input.
pub const LOCKED: &str = "the screen is locked or in use by another session";
/// Another layout could give another key, or another character.
pub const LAYOUT: &str = "the keyboard layout changed during the check";
/// Why windows can no longer be read or captured.
#[cfg_attr(not(native_computer), allow(dead_code))]
pub fn lost_access() -> &'static str {
    if cfg!(target_os = "macos") { NO_PERMISSION } else { LOCKED }
}
/// The step is done in front, and the app did not get there: another one stayed, or it does not run.
pub const NOT_FRONT: &str = "the app did not come to the front; the action was cancelled";
pub const TOOK_FOCUS: &str = "the app came to the front by itself, so background control stopped for this session";
/// What the executor says when the step was ended here before its input.
pub const STOPPED: &str = "stopped";
/// macOS or the app gave no answer; what comes later is thrown away.
pub const SLOW: &str = "this computer did not answer in time";

/// The focused field as the app names it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Field {
    pub role: String,
    pub label: String,
}

/// The system's own reference to the focused element. Two of them are equal only for one element.
#[cfg(target_os = "macos")]
#[derive(Clone, Debug, PartialEq)]
pub struct Element(pub core_foundation::base::CFType);
// SAFETY: a reference to an accessibility element never changes after it was made, and Core
// Foundation keeps, frees and compares (`CFEqual`) such objects from any thread.
#[cfg(target_os = "macos")]
unsafe impl Send for Element {}
#[cfg(target_os = "macos")]
unsafe impl Sync for Element {}
/// The system's own number of the focused element, as text. Equal only for one element.
#[cfg(not(target_os = "macos"))]
#[derive(Clone, Debug, PartialEq)]
pub struct Element(pub String);

/// What tells this window and field from another with the same names. Only native knows it: it is
/// never sent and never shown.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Spot {
    /// The process of the window.
    pub pid: i32,
    /// The focused element, or the window itself when that has the focus. `None` for a scroll.
    pub element: Option<Element>,
    /// Size of the window: the same point in a resized window is another place.
    pub size: (f64, f64),
}

/// Where the input goes.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Place {
    pub app_name: String,
    pub window_id: u32,
    pub window_title: String,
    pub field: Option<Field>,
    /// BIL-07: the step runs without taking the focus. Said only when it does, and then the phone says it too.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub background: bool,
    #[serde(skip)]
    pub spot: Spot,
}

impl Place {
    /// The server's limits. Only macOS reads a place. Nothing is cut to fit: what cannot be shown whole is not done.
    #[cfg(any(test, native_computer))]
    pub fn fits(self, op: &str) -> Result<Place, &'static str> {
        let within = |text: &str, max: usize| text.encode_utf16().count() <= max;
        match &self.field {
            None if op == "type" => return Err(NO_FIELD),
            Some(_) if op == "scroll" => return Err(NO_FIELD),
            Some(f) if f.role.is_empty() => return Err(NO_FIELD),
            Some(f) if !within(&f.role, 100) || !within(&f.label, 500) => return Err(TOO_LONG),
            _ => {}
        }
        if self.window_id == 0 {
            return Err(NO_WINDOW);
        }
        if !within(&self.app_name, 200) || !within(&self.window_title, 500) {
            return Err(TOO_LONG);
        }
        Ok(self)
    }
    /// Still the same window and field. The title, and a label that is only a placeholder, may change
    /// while a text is being typed; the element itself may not.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))]
    pub fn holds(&self, now: &Place) -> bool {
        self.window_id == now.window_id && self.spot.pid == now.spot.pid && self.spot.element == now.spot.element && self.field.is_some() == now.field.is_some()
    }
    /// Keys go to the element the whole system has in focus, which can be another app's panel above
    /// the app in front. `system` is that element; when nobody names it, nothing is typed or pressed.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))]
    pub fn has_keyboard(&self, system: Option<&Element>) -> bool {
        system.is_some() && self.spot.element.as_ref() == system
    }
}

/// The reason an attempt sent nothing, when the person can do something about it: one of the fixed
/// sentences above, never what was typed.
#[cfg_attr(not(any(test, native_computer)), allow(dead_code))]
pub fn why(native: &str) -> Option<&'static str> {
    let native = native.strip_prefix(PART_SENT).unwrap_or(native);
    [NO_WINDOW, NO_FIELD, PASSWORD, TOO_LONG, MOVED, NO_KEY, INPUT_METHOD, NO_LINE, NOT_BEHIND, MENU_OPEN, COVERED, CHANGED, NO_PERMISSION, LOCKED, LAYOUT, NOT_FRONT, TOOK_FOCUS, STOPPED, SLOW].into_iter().find(|w| *w == native).or(match native {
        "typing into a password field is refused" | "a key in a password field is refused" => Some(PASSWORD),
        "target moved" => Some(MOVED),
        COVERED_HIT => Some(COVERED),
        CHANGED_NONE | CHANGED_YES | CHANGED_SINCE | CHANGED_PLACE | "window resized since capture" | "the target window is not the one in the last screenshot; take a new screenshot" => Some(CHANGED),
        _ if native.starts_with("no visible window of ") => Some(NO_WINDOW),
        _ if native.starts_with("background control stopped") => Some(TOOK_FOCUS),
        _ if native.contains("in background mode") || native.contains("; background mode ") => Some(NOT_BEHIND),
        _ => native.ends_with(" is no longer in front").then_some(MOVED),
    })
}

/// The review as the phone shows it, sent back by the server.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Review {
    pub kind: String,
    pub app: String,
    pub op: String,
    pub value: String,
    pub x: Option<i64>,
    pub y: Option<i64>,
    pub target: Place,
}

impl Review {
    /// It is about the step the user started here and the very place this computer read.
    pub fn is_for(&self, app: &str, op: &str, place: &Place) -> bool {
        self.kind == KIND && self.app == app && self.op == op && self.target == (Place { spot: Spot::default(), ..place.clone() }) && !self.value.is_empty()
    }
}

/// Where the input for `app` would go now. Reads only; brings nothing forward.
#[cfg(native_computer)]
pub fn place(app: &str, op: &str) -> Result<Place, &'static str> {
    use crate::computer::host;
    #[cfg(target_os = "macos")]
    host::limit_accessibility();
    let window = host::target_window(app).map_err(|_| NO_WINDOW)?;
    let app_name = host::running_apps().into_iter().find(|(id, _)| id == app).map(|(_, name)| name).unwrap_or_default();
    // A scroll goes to a window, keys go to a focus: each is named by its own title.
    let (field, element, window_title) = if op == "scroll" {
        (None, None, host::window_title(window.id))
    } else {
        host::focused_field(&window).map(|(field, element, title)| (field, Some(element), title))?
    };
    let spot = Spot { pid: window.owner_pid, element, size: (window.width, window.height) };
    let field = field.map(|(role, label)| Field { role, label });
    Place { app_name, window_id: window.id, window_title, field, background: false, spot }.fits(op)
}
/// The place has the keyboard now. A scroll needs none: it goes to a point.
#[cfg(native_computer)]
pub fn has_keyboard(place: &Place, op: &str) -> bool {
    op == "scroll" || place.has_keyboard(crate::computer::host::system_focus().as_ref())
}
#[cfg(not(native_computer))]
pub fn place(_app: &str, _op: &str) -> Result<Place, &'static str> {
    Err(NO_WINDOW)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn note() -> Place {
        Place { app_name: "Notes".into(), window_id: 3, window_title: "Shopping list".into(), field: Some(Field { role: "text area".into(), label: "Note".into() }), background: false, spot: Spot::default() }
    }
    fn element(n: i32) -> Element {
        #[cfg(target_os = "macos")]
        {
            Element(core_foundation::base::TCFType::as_CFType(&core_foundation::number::CFNumber::from(n)))
        }
        #[cfg(not(target_os = "macos"))]
        {
            Element(n.to_string())
        }
    }
    /// The note as this computer reads it.
    fn seen() -> Place {
        Place { spot: Spot { pid: 7, element: Some(element(11)), size: (800.0, 600.0) }, ..note() }
    }

    #[test]
    fn a_place_that_cannot_be_shown_whole_is_refused() {
        assert_eq!(note().fits("type"), Ok(note()));
        let nowhere = Place { field: None, ..note() };
        assert_eq!(nowhere.clone().fits("type"), Err(NO_FIELD));
        assert_eq!(nowhere.clone().fits("key"), Ok(nowhere.clone()));
        assert_eq!(nowhere.clone().fits("scroll"), Ok(nowhere));
        assert_eq!(note().fits("scroll"), Err(NO_FIELD));
        assert_eq!(Place { window_id: 0, ..note() }.fits("type"), Err(NO_WINDOW));
        let title = |n: usize| Place { window_title: "😀".repeat(n), ..note() }.fits("type").is_ok();
        assert!(title(250) && !title(251), "counted like the server: UTF-16");
        assert_eq!(Place { app_name: "a".repeat(201), ..note() }.fits("type"), Err(TOO_LONG));
        for (role, label, why) in [("", "", NO_FIELD), ("r", &*"l".repeat(501), TOO_LONG), (&*"r".repeat(101), "", TOO_LONG)] {
            assert_eq!(Place { field: Some(Field { role: role.into(), label: label.into() }), ..note() }.fits("type"), Err(why));
        }
    }

    #[test]
    fn a_text_goes_on_only_in_the_same_window_and_field() {
        assert!(note().holds(&Place { window_title: "Shopping list, edited".into(), ..note() }));
        assert!(!note().holds(&Place { window_id: 4, ..note() }));
        assert!(!note().holds(&Place { field: None, ..note() }));
        // Two fields of one window can have the same names, or none.
        assert!(seen().holds(&seen()) && seen() == seen());
        assert!(!seen().holds(&Place { spot: Spot { element: Some(element(12)), ..seen().spot }, ..seen() }));
        assert!(!seen().holds(&Place { spot: Spot { pid: 8, ..seen().spot }, ..seen() }));
        let larger = Place { spot: Spot { size: (900.0, 600.0), ..seen().spot }, ..seen() };
        assert!(seen().holds(&larger) && seen() != larger, "before the first input all is equal");
    }

    #[test]
    fn the_keyboard_must_be_in_the_place_and_not_in_a_panel_above_it() {
        // The same with the focus on the window itself, where the review names no field.
        for place in [seen(), Place { field: None, ..seen() }] {
            assert!(place.has_keyboard(Some(&element(11))));
            assert!(!place.has_keyboard(Some(&element(12))) && !place.has_keyboard(None));
            assert!(!Place { spot: Spot::default(), ..place }.has_keyboard(None), "nobody names the focus");
        }
    }

    #[test]
    fn the_person_is_told_why_nothing_was_sent_in_fixed_words_only() {
        assert_eq!(why(&format!("{PART_SENT}{MOVED}")), Some(MOVED));
        for (native, said) in [(MOVED, Some(MOVED)), (NO_WINDOW, Some(NO_WINDOW)), ("target moved", Some(MOVED)), (NO_KEY, Some(NO_KEY)), (INPUT_METHOD, Some(INPUT_METHOD)), ("com.apple.Notes is no longer in front", Some(MOVED)),
            ("typing into a password field is refused", Some(PASSWORD)), ("a key in a password field is refused", Some(PASSWORD)), ("key event", None), (NO_LINE, Some(NO_LINE)), (MENU_OPEN, Some(MENU_OPEN)), (COVERED, Some(COVERED)),("stopped", Some(STOPPED)), (SLOW, Some(SLOW)), ("a.b has no visible window; background mode never launches or raises an app", Some(NOT_BEHIND)),
            ("this key combination opens a launcher and is refused in background mode", Some(NOT_BEHIND)), ("background control stopped: the app took focus earlier in this session; start a new session", Some(TOOK_FOCUS)), ("", None)] {
            assert_eq!(why(native), said, "{native}");
        }
        assert_eq!((why(CHANGED), why(NOT_FRONT)), (Some(CHANGED), Some(NOT_FRONT)));
        for own in [NO_PERMISSION, LOCKED, LAYOUT] { assert_eq!(why(own), Some(own)); }
        // Asked before the picture is compared, so these come first when the window is another one.
        let window = crate::computer::check_bound_window(Some(1), 2).unwrap_err();
        assert_eq!((why(window), why("window resized since capture")), (Some(CHANGED), Some(CHANGED)));
        assert_eq!(why("no visible window of com.example.app to capture"), Some(NO_WINDOW));
        // The log tells these apart; the person reads one sentence for all of them.
        for one in [CHANGED_NONE, CHANGED_YES, CHANGED_SINCE, CHANGED_PLACE] {
            assert!(one.starts_with(&format!("{CHANGED}: ")) && why(one) == Some(CHANGED), "{one}");
        }
        assert!(COVERED_HIT.starts_with(COVERED) && why(COVERED_HIT) == Some(COVERED));
        assert!(include_str!("lib.rs").contains("if s.outcome == \"failed\" { s.why = native.as_deref().and_then(computer_review::why); }"));
    }

    #[test]
    fn a_review_is_for_one_app_kind_and_place() {
        let review = Review { kind: KIND.into(), app: "a.b".into(), op: "type".into(), value: "x\n".into(), x: None, y: None, target: note() };
        assert!(review.is_for("a.b", "type", &note()) && review.is_for("a.b", "type", &seen()));
        assert!(!review.is_for("a.c", "type", &note()) && !review.is_for("a.b", "key", &note()));
        assert!(!review.is_for("a.b", "type", &Place { window_title: "Bank".into(), ..note() }));
        // The front and the background are two different steps.
        let behind = Place { background: true, ..note() };
        assert!(!review.is_for("a.b", "type", &behind));
        assert!(!Review { target: behind.clone(), ..review.clone() }.is_for("a.b", "type", &note()));
        assert!(Review { target: behind.clone(), ..review.clone() }.is_for("a.b", "type", &behind));
        assert!(serde_json::to_value(note()).unwrap().get("background").is_none() && serde_json::to_value(behind).unwrap()["background"] == true);
        assert!(!Review { kind: "computer.input.v2".into(), ..review.clone() }.is_for("a.b", "type", &note()));
        assert!(!Review { value: String::new(), ..review.clone() }.is_for("a.b", "type", &note()));
        let mut json = serde_json::to_value(&review).unwrap();
        assert_eq!(json["target"]["windowTitle"], "Shopping list");
        assert!(json["target"].get("spot").is_none(), "only native knows it");
        json["cut"] = true.into();
        assert!(serde_json::from_value::<Review>(json).is_err(), "a part nobody here can show");
    }

    /// The input path needs a real screen, so its wiring is pinned in the source.
    #[test]
    fn the_place_is_read_again_before_the_first_input_and_between_the_parts() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        let native = lib.split_once("\nfn native_action(").unwrap().1.split_once("\nasync fn computer_dispatch(").unwrap().0;
        let after = |from: &str| native.split_once(from).unwrap().1;
        let forward = native.find("host::bring_forward(").unwrap();
        for (op, input) in [("\"type\" => {", "deliver.type_text("), ("\"key\" => {", "deliver.key("), ("                _ => {", "deliver.scroll(")] {
            assert!(native.find(op).unwrap() > forward);
            let before = after(op).split_once(input).unwrap().0;
            let (gate, begun) = (before.rfind("exact_place()?;").expect(op), before.find("may_begin()?;").unwrap());
            assert!(gate < begun, "{op}");
        }
        assert!(native.contains("|| { no_method()?; current()?; in_front()?; same_place() }"));
        assert_eq!(native.matches("!computer_review::has_keyboard(p, &op_owned)").count(), 2, "both checks ask who has the keyboard");
        // A scroll looks for a window over its point last, after the slower reading of the place.
        let scroll = after("                _ => {").split_once("deliver.scroll(").unwrap().0;
        let order = ["exact_place()?;", "current()?;", "if locate()? != (px, py)", "may_begin()?;"].map(|s| scroll.rfind(s).expect(s));
        assert!(order.windows(2).all(|two| two[0] < two[1]), "{order:?}");
        // No key the person holds joins the input, and the title is that of the window with the focus.
        let host = include_str!("computer.rs").replace("\r\n", "\n");
        let body = |name: &str| host.split_once(&format!("pub fn {name}(")).unwrap().1.split_once("\n    }\n").unwrap().0.to_string();
        assert!(body("type_text").find("e.set_flags(CGEventFlags::empty());").unwrap() < body("type_text").find("e.post(").unwrap());
        assert_eq!(body("scroll").matches("set_flags(CGEventFlags::empty())").count(), 2);
        assert!(body("focused_field").contains("ax_string(inside.as_CFTypeRef(), \"AXTitle\")"));
        assert!(include_str!("computer_review.rs").split_once("mod tests {").unwrap().0.contains("host::focused_field(&window).map(|(field, element, title)|"));
        // BIL-07: the way the step is done comes from the approval, and a step nobody sees has its line
        // in the audit log before it is done.
        let part = |from: &str, to: &str| lib.split_once(from).unwrap().1.split_once(to).unwrap().0.to_string();
        let apply = part("\nasync fn computer_effect_apply(", "\npub fn run()");
        assert!(apply.contains("let background = permit.background;"));
        assert!(apply.contains("native_action(&worker_app, target, control, None, true, background, Some(permit),"));
        assert!(apply.find("background_line(&app").unwrap() < apply.find("Ok(()) => {\n                let work = tauri::async_runtime::spawn_blocking").unwrap());
        assert_eq!(apply.matches("native_action(").count(), 1);
        // The line of an input nobody read back says so.
        assert!(apply.contains("if s.applied && !computer_focus::reads_back(&input.op, background) { computer_focus::ONLY_SENT }"));
        assert!(lib.contains("if kind == \"computer.read\" || computer_focus::reads_back(op, input.background) { \"\" } else { computer_focus::ONLY_SENT }"));
        let token = part("\nasync fn computer_dispatch(", "\n#[derive(Deserialize, Clone)]");
        // What does not work there is refused before the yes is spent, and no yes is asked for.
        let refused = "if input.background && !computer_focus::works_behind(op, input.value.as_deref()) {";
        assert!(token.find(refused).unwrap() < token.find("try_consume_token(").unwrap());
        assert!(lib.contains("detail.background == Some(true) && kind == \"computer.interact\" && !computer_focus::works_behind("));
        assert!(token.find("try_consume_token(").unwrap() < token.find("background_line(&app").unwrap());
        assert!(token.find("background_line(&app").unwrap() < token.find("native_action(").unwrap());
        // In the background the element is looked at before the input begins: a refusal is then no "not known".
        for (arm, input) in [("\"click\" | \"double_click\"", "deliver.click("), ("\"key\" => {", "deliver.key("), ("                _ => {", "deliver.scroll(")] {
            let (before, act) = native.split_once(arm).unwrap().1.split_once(input).unwrap();
            assert!(before.find("deliver.ready(").expect(arm) < before.find("may_begin()?;").unwrap_or(before.len()), "{arm}");
            assert!(act.split_once(';').unwrap().0.contains("act.as_ref()"), "{arm}");
        }
        // The title belongs to the picture, and a new capture ends the question about the one before.
        assert!(native.contains("if (permit.is_some() || outside.is_some()) && preview.as_ref().is_some_and(|(_, frame)| shot_window.map(host::window_title).as_ref() != Some(&frame.title)) {"));
        assert_eq!(native.matches("same_title()?;").count(), 2, "a click and a scroll");
        // The capture before is gone first, and a question asked meanwhile ends with the new one.
        let (before, after) = token.split_once("native_action(").unwrap();
        assert!(before.find("|s| s.preview = None").unwrap() < before.find("new_capture();\n").unwrap());
        assert!(after.find("finish_action_for(").unwrap() < after.find("new_capture();").unwrap());
        // A yes to a look in one way is none to the other.
        assert!(before.contains("s.read_open_for(source.as_ref()) && s.read_behind == input.background"));
        assert!(before.find("try_consume_token(").unwrap() < before.find("|s| s.read_behind = input.background").unwrap());
        // Nor does a look from outside, which is always in front, change what the user said yes to here.
        assert!(before.contains("if source.is_none() { state.in_session(&input.session_id, |s| s.read_behind = input.background)?; }"));
        // Shown to the main window only, and never written anywhere.
        assert!(lib.contains("emit_to(MAIN_WINDOW_LABEL, \"computer-step-review\""));
        assert!(!lib.contains("emit(\"computer-step-review\""));
    }
}
