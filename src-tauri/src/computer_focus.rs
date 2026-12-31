//! BIL-07: background computer control that never takes the user's focus.
//!
//! Foreground mode (the default, BIL-02) brings the target app forward and posts HID events.
//! Background mode is a different contract, enforced here and nowhere else:
//!
//!  0. Only what works there is done (`works_behind`): typing, reading the window, and through the
//!     accessibility interface of the app a click, a scroll and "select all" (`computer_act`). Sent as
//!     events those three reach the app and can change nothing, so they are never sent that way. All
//!     else is refused before anything is sent, and the person can do it in front instead.
//!  1. The app is never raised: no `open`, no activation. The target must already have an
//!     on-screen window; otherwise the action is refused (never "fix" it by raising).
//!  2. Text goes to the target *process* (`CGEventPostToPid`), so the user's keystrokes are not
//!     intercepted.
//!  3. No key is ever pressed, and the look-up of keys knows which ones would move the focus
//!     (`background_key_refused`).
//!  4. Focus guard: the frontmost app is read before and after every posted event. If the
//!     target became frontmost while it was not before, that is a takeover: the action stops,
//!     the session is tripped (every further background action of it is refused until a new
//!     session) and the audit line says so. A frontmost change to a third app is the user's
//!     own switch and only moves the baseline.
//!  5. Typing checks the *target app's* focused element for a secure field (the system-wide
//!     focused element is the user's app, not the target). Unknown = refused.
//!  6. While a menu of the app is open nothing is done (`computer::check_no_menu`). It is asked before
//!     the input begins and again right before each act. Typed keys would go to the menu. A click, a
//!     scroll and "select all" name their element and cannot land in it, but the app is busy with its
//!     menu and a person could not do them either. Only a look at the window goes on: it changes nothing.
//!  7. A background action never shows UI of its own and falls back to nothing: no foreground
//!     retry.

use std::collections::HashSet;
use std::sync::Mutex;

/// What this computer does without bringing the app to the front. Everything else is refused there with
/// `NOT_BEHIND`: before the phone is asked, before a token is spent, and again right before the input.
/// `value`: the keys. `None`: nobody knows them yet, as before a step is claimed; then a shortcut is refused.
pub fn works_behind(op: &str, value: Option<&str>) -> bool {
    match op {
        "key" => value == Some(crate::computer_act::SELECT_ALL),
        _ => matches!(op, "type" | "screenshot" | "look" | "click" | "scroll"),
    }
}

/// Whether an input counts as done only when the app showed the change (`computer_act`). Everything in front, and a
/// text everywhere, is done when it was sent. Mirrored as `readsBack` in src/computer.ts.
pub fn reads_back(op: &str, background: bool) -> bool {
    background && matches!(op, "click" | "scroll" | "key" | "look")
}
/// What the audit line of an input says that nobody read back.
pub const ONLY_SENT: &str = "sent; the reaction of the app was not checked";

/// Sessions whose background control was stopped because the target took focus.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
static TRIPPED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn is_tripped(session: &str) -> bool {
    TRIPPED.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|s| s.contains(session))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn trip(session: &str) {
    TRIPPED.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashSet::new).insert(session.to_string());
}

/// A focus takeover: the target is frontmost now and was not before the event.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn takeover(before: Option<&str>, after: Option<&str>, target: &str) -> bool {
    after == Some(target) && before != Some(target)
}

/// Combos that would change the user's focus (app, window, space, launcher) when delivered to
/// another app: refused in background mode. Case-insensitive; order of modifiers is free.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn background_key_refused(combo: &str) -> Option<&'static str> {
    // Decided on the parsed combination (modifier flags + key code), never on the text, so the
    // order of the parts and letter case cannot slip past it.
    let Some((flags, code)) = crate::computer::parse_combo(&combo.to_ascii_lowercase()) else { return Some("unknown key combination") };
    let (cmd, ctrl, alt) = (flags & 0x0010_0000 != 0, flags & 0x0004_0000 != 0, flags & 0x0008_0000 != 0);
    // key codes: tab 48, ` 50, h 4, m 46, space 49, q 12, f 3, arrows 123..126, digits 1-9
    if cmd && matches!(code, 48 | 50 | 4 | 46 | 49 | 12) {
        return Some("this key combination switches, hides or quits apps and is refused in background mode");
    }
    if place_moves_focus(flags, code) {
        return Some("this key combination changes spaces or mission control and is refused in background mode");
    }
    if ctrl && cmd && code == 3 {
        return Some("full screen moves the app to its own space and is refused in background mode");
    }
    if alt && code == 49 {
        return Some("this key combination opens a launcher and is refused in background mode");
    }
    None
}

/// ctrl with an arrow or a digit (spaces), cmd with the place of ` (next window): macOS takes these by the
/// place of the key, not by its character.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn place_moves_focus(flags: u64, code: u16) -> bool {
    flags & 0x0004_0000 != 0 && matches!(code, 123..=126 | 18..=23 | 25 | 26 | 28) || flags & 0x0010_0000 != 0 && code == 50
}

#[cfg(target_os = "macos")]
pub use mac::Deliver;

/// Windows and Linux keep no focus for an app that is not in front, so a step there is done in front or not at all.
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub struct Deliver(String);
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub type Ready = ();

#[cfg(any(target_os = "windows", target_os = "linux"))]
impl Deliver {
    pub fn begin(target: &str, _session: &str, background: bool, _op: &str, _value: Option<&str>) -> Result<Deliver, String> {
        if background { Err(crate::computer_review::NOT_BEHIND.into()) } else { Ok(Deliver(target.to_string())) }
    }
    pub fn ready(&self, _op: &str, _at: Option<(f64, f64)>, _value: Option<&str>, _window: Option<u32>) -> Result<Option<Ready>, String> {
        Ok(None)
    }
    pub fn window_point(&self, target: &str, captured: Option<u32>, size: Option<(f64, f64)>, x: f64, y: f64) -> Result<(f64, f64), String> {
        crate::computer::host::window_point(target, captured, size, x, y)
    }
    pub fn click(&self, x: f64, y: f64, kind: &str, _act: Option<&Ready>, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
        crate::computer::host::click(&self.0, x, y, kind, || { current()?; go() })
    }
    pub fn type_text(&self, text: &str, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
        crate::computer::host::type_text(&self.0, text, current, go)
    }
    pub fn key(&self, press: crate::computer_keys::Press, _act: Option<&Ready>, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
        crate::computer::host::key(&self.0, &press, || { current()?; go() })
    }
    #[allow(clippy::too_many_arguments)]
    pub fn scroll(&self, x: f64, y: f64, dx: i32, dy: i32, _act: Option<&Ready>, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
        crate::computer::host::scroll(&self.0, x, y, dx, dy, || { current()?; go() })
    }
    pub fn focused_is_secure(&self) -> bool {
        crate::computer::host::focused_is_secure()
    }
    /// Nothing is done behind here, so there is nothing to ask.
    pub fn no_menu(&self) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::computer::{self, host, ScreenRect};
    use crate::computer_act::{self, mac::Ax, Act, Element, Seen};
    use crate::computer_review::NOT_BEHIND;
    use core_foundation::base::{CFRelease, CFTypeRef, TCFType};
    use core_foundation::string::{CFString, CFStringRef};
    use core_graphics::event::{CGEvent, CGEventFlags};
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
    use std::time::Duration;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
        fn AXUIElementCopyAttributeValue(element: CFTypeRef, attribute: CFStringRef, value: *mut CFTypeRef) -> i32;
    }

    /// How one action is delivered. `Hid` is the foreground path of BIL-02, with the app it goes to.
    pub enum Deliver {
        Hid(String),
        Pid(Background),
    }

    pub struct Background {
        pid: i32,
        target: String,
        session: String,
        /// Frontmost app when the action began (the user's app); never refreshed.
        baseline: Option<String>,
    }

    impl Deliver {
        /// Start one action. Background: refuse what does not work there, a tripped session or a
        /// missing process; record nothing else, touch nothing.
        pub fn begin(target: &str, session: &str, background: bool, op: &str, value: Option<&str>) -> Result<Deliver, String> {
            if !background {
                return Ok(Deliver::Hid(target.to_string()));
            }
            if !works_behind(op, value) {
                return Err(NOT_BEHIND.into());
            }
            if is_tripped(session) {
                return Err("background control stopped: the app took focus earlier in this session; start a new session".into());
            }
            // The process that owns the target's visible window gets the events; no window = refused.
            let win = computer::pick_window(&host::list_windows(), &host::pids_of(target)).ok_or_else(|| format!("{target} has no visible window; background mode never launches or raises an app"))?;
            let baseline = host::frontmost().map(|f| f.0);
            Ok(Deliver::Pid(Background { pid: win.owner_pid, target: target.to_string(), session: session.to_string(), baseline }))
        }

        pub fn window_point(&self, target: &str, captured: Option<u32>, size: Option<(f64, f64)>, x: f64, y: f64) -> Result<(f64, f64), String> {
            match self {
                Deliver::Hid(_) => {
                    self.no_menu()?;
                    host::window_point(target, captured, size, x, y)
                }
                Deliver::Pid(_) => {
                    let windows = host::list_windows();
                    let win = computer::pick_window(&windows, &host::pids_of(target)).ok_or_else(|| format!("no visible window of {target}; background mode does not raise it"))?;
                    if size.is_some_and(|expected| expected != (win.width, win.height)) {
                        return Err("window resized since capture".into());
                    }
                    computer::check_no_menu(&windows, win.owner_pid)?;
                    let point = bound_point(&win, captured, &host::screens(), x, y)?;
                    let own: Vec<_> = windows.into_iter().filter(|w| w.owner_pid == win.owner_pid).collect();
                    computer::check_not_covered(&own, win.id, point.0, point.1)?;
                    Ok(point)
                }
            }
        }

        /// Background: the element that will act, looked at before anything is changed. `None` in front.
        /// An element outside the approved window, or one that cannot do it, is `NOT_BEHIND`.
        pub fn ready(&self, op: &str, at: Option<(f64, f64)>, value: Option<&str>, window: Option<u32>) -> Result<Option<Ready>, String> {
            let Deliver::Pid(bg) = self else { return Ok(None) };
            let windows = host::list_windows();
            // First: an app with an open menu can answer for the menu instead of the window.
            computer::check_no_menu(&windows, bg.pid)?;
            let win = computer::pick_window(&windows, &host::pids_of(&bg.target)).filter(|w| w.owner_pid == bg.pid && window.map_or(true, |id| id == w.id)).ok_or(NOT_BEHIND)?;
            let app = Ax::app(bg.pid).ok_or(NOT_BEHIND)?;
            let near = |a: f64, b: f64| (a - b).abs() < 1.0;
            let inside = |e: &Ax| e.window().is_some_and(|(x, y, w, h)| near(x, win.x) && near(y, win.y) && near(w, win.width) && near(h, win.height));
            let under = || at.and_then(|(x, y)| app.at(x, y)).filter(inside);
            Ok(Some(computer_act::ready(op, value, under, || app.focused().filter(inside), &pause)?))
        }

        /// No menu of the app is open now.
        pub fn no_menu(&self) -> Result<(), String> {
            match self {
                Deliver::Hid(target) => Ok(computer::check_no_menu_in_front(&host::list_windows(), &host::pids_of(target))?),
                Deliver::Pid(bg) => bg.no_menu(),
            }
        }

        pub fn click(&self, x: f64, y: f64, kind: &str, act: Option<&Ready>, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
            match self {
                Deliver::Hid(_) => host::click(x, y, kind, || { current()?; go() }),
                Deliver::Pid(bg) => {
                    // Still the same element under the point, and it says what it said. Also right before the
                    // press: `current` may have waited for a caret, and a list can use one row for another entry.
                    let same = || -> Result<(), String> {
                        current()?;
                        match act {
                            Some(Act::Press { on, before }) if Ax::app(bg.pid).and_then(|app| app.at(x, y)).as_ref() == Some(on) && !on.gone() && !before.differs(&Seen::of(on)) => Ok(()),
                            _ => Err("target moved".into()),
                        }
                    };
                    bg.act(act, same, same, &go)
                }
            }
        }

        pub fn type_text(&self, text: &str, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
            let Deliver::Pid(bg) = self else {
                return host::type_text(text, current, |s| { if computer::chooses_in_menu(s) { self.no_menu()?; } go() });
            };
            // Same chunking and Stop checks as the foreground path.
            computer::type_chunks(text, current, |s| {
                if self.focused_is_secure() {
                    return Err("typing into a password field is refused".into());
                }
                bg.no_menu()?; // last of what the system is asked: a line end would choose in it
                go()?;
                for down in [true, false] {
                    let e = CGEvent::new_keyboard_event(source()?, 0, down).map_err(|_| "key event")?;
                    e.set_flags(CGEventFlags::empty());
                    e.set_string(s);
                    bg.post(&e)?;
                }
                std::thread::sleep(Duration::from_millis(8));
                Ok(())
            })
        }

        pub fn key(&self, press: crate::computer_keys::Press, act: Option<&Ready>, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
            match self {
                Deliver::Hid(_) => {
                    if (press.flags, press.code) != (0, computer::ESCAPE) { self.no_menu()?; }
                    go()?;
                    host::key(press)
                }
                Deliver::Pid(bg) => bg.act(act, || Ok(()), current, go),
            }
        }

        #[allow(clippy::too_many_arguments)]
        pub fn scroll(&self, x: f64, y: f64, dx: i32, dy: i32, act: Option<&Ready>, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
            match self {
                Deliver::Hid(_) => { go()?; host::scroll(x, y, dx, dy) }
                Deliver::Pid(bg) => bg.act(act, || Ok(()), current, go),
            }
        }

        /// Whether the focused element is a secure field. Background: the *target app's*
        /// focused element; unknown is secure (refused).
        pub fn focused_is_secure(&self) -> bool {
            let Deliver::Pid(bg) = self else { return host::focused_is_secure() };
            if !host::accessibility_granted() {
                return true;
            }
            unsafe {
                let app = AXUIElementCreateApplication(bg.pid);
                if app.is_null() {
                    return true;
                }
                let mut focused: CFTypeRef = std::ptr::null();
                let attr = CFString::new("AXFocusedUIElement");
                let err = AXUIElementCopyAttributeValue(app, attr.as_concrete_TypeRef(), &mut focused);
                CFRelease(app);
                if err != 0 || focused.is_null() {
                    // No focused element in the target: the event would land nowhere useful.
                    return true;
                }
                let secure = host::is_password_field(focused).unwrap_or(true);
                CFRelease(focused);
                secure
            }
        }
    }

    #[cfg(test)]
    thread_local! {
        /// Events this thread sent to a process.
        pub(super) static POSTED: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    }

    #[cfg(test)]
    impl Deliver {
        /// A background action on this very process, past every check of `begin`.
        pub(super) fn behind_for_test() -> Deliver {
            Deliver::Pid(Background { pid: std::process::id() as i32, target: "com.example.none".into(), session: "s-refused".into(), baseline: None })
        }
    }

    impl Background {
        /// Guarded post: event to the pid, then (after the app had time to react) the frontmost
        /// app is compared with the one the action began with.
        fn post(&self, e: &CGEvent) -> Result<(), String> {
            self.guarded(|| {
                #[cfg(test)]
                POSTED.with(|n| n.set(n.get() + 1));
                e.post_to_pid(self.pid);
                std::thread::sleep(Duration::from_millis(120));
            })
        }

        /// One action of an element that is ready, and its result read back. `last` is asked directly before
        /// it, after all that waits for the app, and `go` behind that: it asks the system nothing. Whether the app took the focus is asked before the result counts.
        fn act(&self, act: Option<&Ready>, first: impl Fn() -> Result<(), String>, last: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
            let act = act.ok_or(NOT_BEHIND)?;
            first()?;
            // The focus is watched during the whole reading: the person may take it back before the end.
            let watch = || { pause(); let _ = self.guarded(|| ()); };
            // Also when the person went to the app meanwhile, nothing is done there any more.
            let last = || { self.guarded(|| ())?; last()?; self.no_menu()?; go() };
            self.guarded(|| computer_act::perform(act, &last, &watch))?
        }

        fn no_menu(&self) -> Result<(), String> {
            Ok(computer::check_no_menu(&host::list_windows(), self.pid)?)
        }

        /// Nothing goes to an app that took the focus in this session, and one that takes it now ends it.
        fn guarded<T>(&self, send: impl FnOnce() -> T) -> Result<T, String> {
            if is_tripped(&self.session) {
                return Err("background control stopped: the app took focus".into());
            }
            let sent = send();
            if is_tripped(&self.session) {
                return Err(format!("{} took focus during a background action; background control stopped for this session", self.target));
            }
            let now = host::frontmost().map(|f| f.0);
            if takeover(self.baseline.as_deref(), now.as_deref(), &self.target) {
                trip(&self.session);
                return Err(format!("{} took focus during a background action; background control stopped for this session", self.target));
            }
            Ok(sent)
        }
    }

    pub type Ready = Act<Ax>;

    fn pause() {
        std::thread::sleep(Duration::from_millis(100));
    }

    fn source() -> Result<CGEventSource, String> {
        CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|_| "no event source".to_string())
    }

    fn bound_point(win: &computer::WindowInfo, captured: Option<u32>, screens: &[ScreenRect], x: f64, y: f64) -> Result<(f64, f64), String> {
        // Like authorize_point without the "covered by another app" refusal: the event is
        // addressed to the app's process, so the user's windows on top do not matter. One of the app
        // itself does: a sheet or a panel would get it instead. An open menu ends the step wherever it
        // is (`check_no_menu`).
        computer::check_bound_window(captured, win.id)?;
        let (sx, sy) = computer::window_point_to_screen(win, x, y).ok_or_else(|| "the point is outside the target window; the action was cancelled".to_string())?;
        computer::check_on_screen(screens, sx, sy)?;
        Ok((sx, sy))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takeover_only_when_the_target_newly_became_frontmost() {
        assert!(takeover(Some("com.a"), Some("com.t"), "com.t"));
        assert!(takeover(None, Some("com.t"), "com.t"));
        assert!(!takeover(Some("com.t"), Some("com.t"), "com.t"), "user already had it in front");
        assert!(!takeover(Some("com.a"), Some("com.b"), "com.t"), "the user's own switch");
        assert!(!takeover(Some("com.a"), None, "com.t"));
    }

    #[test]
    fn focus_moving_keys_are_refused_in_background() {
        for k in ["cmd+tab", "cmd+shift+tab", "tab+cmd", "q+cmd", "left+ctrl", "ctrl+1", "ctrl+cmd+f", "CMD+`", "cmd+h", "cmd+m", "cmd+space", "cmd+q", "ctrl+left", "ctrl+up", "alt+space"] {
            assert!(background_key_refused(k).is_some(), "{k}");
        }
        for k in ["cmd+s", "return", "cmd+shift+z", "tab", "left", "alt+left", "cmd+a"] {
            assert!(background_key_refused(k).is_none(), "{k}");
        }
    }

    /// What does not work there ends before the window of the app is even looked for. And no click, scroll
    /// or shortcut is ever sent as an event, or done without an element that was seen to be ready.
    #[test]
    fn a_click_a_scroll_and_a_shortcut_are_refused_in_the_background() {
        for (op, value) in [("double_click", None), ("right_click", None), ("key", None), ("key", Some("cmd+s")), ("key", Some("return")), ("", None)] {
            assert!(!works_behind(op, value), "{op}");
            assert_eq!(Deliver::begin("com.example.none", "s-refused", true, op, value).err().as_deref(), Some(crate::computer_review::NOT_BEHIND), "{op}");
        }
        let works = [("type", None), ("screenshot", None), ("look", None), ("click", None), ("scroll", None), ("key", Some("cmd+a"))];
        assert!(works.iter().all(|(op, value)| works_behind(op, *value)));
        // Done is said of a change that was seen. A text shows none, and in front nobody looks.
        assert_eq!(works.iter().map(|(op, _)| *op).filter(|op| reads_back(op, true)).collect::<Vec<_>>(), ["look", "click", "scroll", "key"]);
        assert!(works.iter().all(|(op, _)| !reads_back(op, false)));
        #[cfg(target_os = "macos")]
        {
            for (op, value) in works {
                assert!(Deliver::begin("com.example.none", "s-refused", true, op, value).is_err_and(|e| e.contains("has no visible window")), "{op}");
            }
            assert_eq!(Deliver::behind_for_test().ready("click", Some((40.0, 40.0)), None, None).err().as_deref(), Some(crate::computer_review::NOT_BEHIND), "no window");
            let behind = Deliver::behind_for_test();
            let asked = std::cell::Cell::new(0);
            let current = || { asked.set(asked.get() + 1); Ok(()) };
            let press = crate::computer_keys::Press { flags: 0x0010_0000, code: 0, board: 40 }; // cmd+a
            let ended = [
                behind.click(40.0, 40.0, "click", None, current, current),
                behind.click(40.0, 40.0, "double_click", None, current, current),
                behind.click(40.0, 40.0, "right_click", None, current, current),
                behind.scroll(40.0, 40.0, 0, 300, None, current, current),
                behind.key(press, None, current, current),
            ];
            for end in ended {
                assert_eq!(end.unwrap_err(), crate::computer_review::NOT_BEHIND);
            }
            assert_eq!((mac::POSTED.with(|n| n.get()), asked.get()), (0, 0), "nothing was sent, nothing was begun");
        }
    }

    /// A real menu needs a real screen, so where it is asked for is pinned in the source: before the input
    /// begins, for a clean refusal, and as the last question before each act.
    #[test]
    fn an_open_menu_is_asked_for_first_and_right_before_every_act() {
        let source = include_str!("computer_focus.rs").replace("\r\n", "\n");
        let source = source.split_once("\n#[cfg(test)]\nmod tests {").unwrap().0;
        let body = |name: &str| source.rsplit_once(&format!("fn {name}(")).unwrap().1.split_once("\n        }\n").unwrap().0.to_string();
        let order = |text: &str, parts: [&str; 2]| assert!(text.find(parts[0]).expect(parts[0]) < text.find(parts[1]).expect(parts[1]), "{parts:?}");
        order(&body("window_point"), ["check_no_menu(&windows, win.owner_pid)?;", "bound_point("]);
        order(&body("ready"), ["check_no_menu(&windows, bg.pid)?;", "Ax::app("]);
        let typed = body("type_text");
        order(&typed, ["self.focused_is_secure()", "bg.no_menu()?;"]);
        assert!(typed.split_once("bg.no_menu()?;").unwrap().1.split_once('\n').unwrap().1.trim_start().starts_with("go()?;\n                for down in [true, false]"));
        // A click, a scroll and "select all" all act here, and nothing comes between this and the act.
        assert!(body("act").contains("let last = || { self.guarded(|| ())?; last()?; self.no_menu()?; go() };"));
        assert_eq!(source.matches("computer_act::perform(").count(), 1);
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        assert_eq!(lib.matches("if background { return deliver.no_menu(); }").count(), 1, "a text and a shortcut, before they begin");
        // In front: a click and a scroll with their point, before the pointer moves and before every press; a key
        // before it begins and right before it; of a text each part that could choose.
        assert_eq!(lib.matches("if op_owned == \"key\" && !value.as_deref().is_some_and(computer::closes_menu) { deliver.no_menu()?; }").count(), 1);
        order(&body("window_point"), ["Deliver::Hid(_) => {\n                    self.no_menu()?;", "host::window_point("]);
        assert!(typed.contains("host::type_text(text, current, |s| { if computer::chooses_in_menu(s) { self.no_menu()?; } go() })"));
        order(&body("key"), ["!= (0, computer::ESCAPE) { self.no_menu()?; }", "go()?;\n                    host::key(press)"]);
        order(lib.split_once("\"type\" => {\n                    deliver").unwrap().1, [".no_menu()?;", "deliver.focused_is_secure()"]);
    }

    /// H check (manual, needs Accessibility for the test runner and a text field with the focus in the
    /// app): types into a running background app and asserts the user's frontmost app never changes.
    /// BG_TARGET=com.apple.TextEdit cargo test --lib background_focus_smoke -- --ignored --nocapture
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn background_focus_smoke() {
        use crate::computer::host;
        let target = std::env::var("BG_TARGET").unwrap_or_else(|_| "com.apple.TextEdit".into());
        let before = host::frontmost().map(|f| f.0);
        println!("frontmost before: {before:?}");
        assert_ne!(before.as_deref(), Some(target.as_str()), "put another app in front first");
        let d = Deliver::begin(&target, "smoke", true, "type", None).expect("target running");
        d.type_text("hello", || Ok(()), || Ok(())).expect("text");
        let after = host::frontmost().map(|f| f.0);
        println!("frontmost after: {after:?}");
        assert_eq!(before, after, "focus moved");
        assert!(!is_tripped("smoke"));
    }

    #[test]
    fn a_tripped_session_stays_tripped_and_others_are_not() {
        assert!(!is_tripped("s-ok"));
        trip("s-bad");
        assert!(is_tripped("s-bad"));
        assert!(!is_tripped("s-ok"));
    }
}
