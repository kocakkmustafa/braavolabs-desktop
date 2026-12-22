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

/// The focused field as the app names it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Field {
    pub role: String,
    pub label: String,
}

/// Where the input goes.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Place {
    pub app_name: String,
    pub window_id: u32,
    pub window_title: String,
    pub field: Option<Field>,
}

impl Place {
    /// The server's limits. Nothing is cut to fit: what cannot be shown whole is not done.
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
    /// Still the same window and field. The title may change while a text is being typed.
    #[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))]
    pub fn holds(&self, now: &Place) -> bool {
        self.window_id == now.window_id && self.field == now.field
    }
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
        self.kind == KIND && self.app == app && self.op == op && self.target == *place && !self.value.is_empty()
    }
}

/// Where the input for `app` would go now. Reads only; brings nothing forward.
#[cfg(target_os = "macos")]
pub fn place(app: &str, op: &str) -> Result<Place, &'static str> {
    use crate::computer::host;
    let window = host::target_window(app).map_err(|_| NO_WINDOW)?;
    let app_name = host::running_apps().into_iter().find(|(id, _)| id == app).map(|(_, name)| name).unwrap_or_default();
    let field = if op == "scroll" { None } else { host::focused_field(&window)?.map(|(role, label)| Field { role, label }) };
    Place { app_name, window_id: window.id, window_title: host::window_title(window.id), field }.fits(op)
}
#[cfg(not(target_os = "macos"))]
pub fn place(_app: &str, _op: &str) -> Result<Place, &'static str> {
    Err(NO_WINDOW)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn note() -> Place {
        Place { app_name: "Notes".into(), window_id: 3, window_title: "Shopping list".into(), field: Some(Field { role: "text area".into(), label: "Note".into() }) }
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
        assert!(!note().holds(&Place { field: Some(Field { role: "text area".into(), label: "To".into() }), ..note() }));
    }

    #[test]
    fn a_review_is_for_one_app_kind_and_place() {
        let review = Review { kind: KIND.into(), app: "a.b".into(), op: "type".into(), value: "x\n".into(), x: None, y: None, target: note() };
        assert!(review.is_for("a.b", "type", &note()));
        assert!(!review.is_for("a.c", "type", &note()) && !review.is_for("a.b", "key", &note()));
        assert!(!review.is_for("a.b", "type", &Place { window_title: "Bank".into(), ..note() }));
        assert!(!Review { kind: "computer.input.v2".into(), ..review.clone() }.is_for("a.b", "type", &note()));
        assert!(!Review { value: String::new(), ..review.clone() }.is_for("a.b", "type", &note()));
        let mut json = serde_json::to_value(&review).unwrap();
        assert_eq!(json["target"]["windowTitle"], "Shopping list");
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
            let (gate, begun) = (before.rfind("exact_place()?;").expect(op), before.find("begun.store(true").unwrap());
            assert!(gate < begun, "{op}");
        }
        assert!(native.contains("|| { current()?; in_front()?; same_place() }"));
        // Shown to the main window only, and never written anywhere.
        assert!(lib.contains("emit_to(MAIN_WINDOW_LABEL, \"computer-step-review\""));
        assert!(!lib.contains("emit(\"computer-step-review\""));
    }
}
