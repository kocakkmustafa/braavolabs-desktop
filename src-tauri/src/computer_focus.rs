//! BIL-07: background computer control that never takes the user's focus.
//!
//! Foreground mode (the default, BIL-02) brings the target app forward and posts HID events.
//! Background mode is a different contract, enforced here and nowhere else:
//!
//!  1. The app is never raised: no `open`, no activation. The target must already have an
//!     on-screen window; otherwise the action is refused (never "fix" it by raising).
//!  2. Events go to the target *process* (`CGEventPostToPid`), so the user's pointer does
//!     not move and the user's keystrokes are not intercepted. Coverage by the user's own
//!     windows is allowed (the event is addressed to the app, not to the screen point);
//!     the point must still be inside the bound window and on a display.
//!  3. Keys that switch or hide apps, spaces or windows are refused (`background_key_refused`).
//!  4. Focus guard: the frontmost app is read before and after every posted event. If the
//!     target became frontmost while it was not before, that is a takeover: the action stops,
//!     the session is tripped (every further background action of it is refused until a new
//!     session) and the audit line says so. A frontmost change to a third app is the user's
//!     own switch and only moves the baseline.
//!  5. Typing checks the *target app's* focused element for a secure field (the system-wide
//!     focused element is the user's app, not the target). Unknown = refused.
//!  6. A background action never shows UI of its own and falls back to nothing: no foreground
//!     retry.

use std::collections::HashSet;
use std::sync::Mutex;

/// Sessions whose background control was stopped because the target took focus.
static TRIPPED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

pub fn is_tripped(session: &str) -> bool {
    TRIPPED.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|s| s.contains(session))
}

fn trip(session: &str) {
    TRIPPED.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashSet::new).insert(session.to_string());
}

/// A focus takeover: the target is frontmost now and was not before the event.
pub fn takeover(before: Option<&str>, after: Option<&str>, target: &str) -> bool {
    after == Some(target) && before != Some(target)
}

/// Combos that would change the user's focus (app, window, space, launcher) when delivered to
/// another app: refused in background mode. Case-insensitive; order of modifiers is free.
pub fn background_key_refused(combo: &str) -> Option<&'static str> {
    let lower = combo.to_ascii_lowercase();
    let parts: Vec<&str> = lower.split('+').collect();
    let has = |m: &str| parts.contains(&m);
    let key = parts.last().copied().unwrap_or("");
    if has("cmd") && matches!(key, "tab" | "`" | "h" | "m" | "space" | "q") {
        return Some("this key combination switches, hides or quits apps and is refused in background mode");
    }
    if has("ctrl") && matches!(key, "left" | "right" | "up" | "down") {
        return Some("this key combination changes spaces or mission control and is refused in background mode");
    }
    if has("alt") && key == "space" {
        return Some("this key combination opens a launcher and is refused in background mode");
    }
    None
}

#[cfg(target_os = "macos")]
pub use mac::Deliver;

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::computer::{self, host, ScreenRect};
    use core_foundation::base::{CFRelease, CFTypeRef, TCFType};
    use core_foundation::string::{CFString, CFStringRef};
    use core_graphics::event::{CGEvent, CGEventFlags, CGEventType, CGMouseButton, EventField, ScrollEventUnit};
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
    use core_graphics::geometry::CGPoint;
    use std::time::Duration;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
        fn AXUIElementCopyAttributeValue(element: CFTypeRef, attribute: CFStringRef, value: *mut CFTypeRef) -> i32;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFStringGetTypeID() -> usize;
    }

    fn ax_text(el: CFTypeRef, name: &str) -> Option<String> {
        let mut v: CFTypeRef = std::ptr::null();
        let attr = CFString::new(name);
        let err = unsafe { AXUIElementCopyAttributeValue(el, attr.as_concrete_TypeRef(), &mut v) };
        if err != 0 || v.is_null() {
            return None;
        }
        unsafe {
            let s = if CFGetTypeID(v) == CFStringGetTypeID() { Some(CFString::wrap_under_get_rule(v as CFStringRef).to_string()) } else { None };
            CFRelease(v);
            s
        }
    }

    /// How one action is delivered. `Hid` is the foreground path of BIL-02, unchanged.
    pub enum Deliver {
        Hid,
        Pid(Background),
    }

    pub struct Background {
        pid: i32,
        target: String,
        session: String,
    }

    impl Deliver {
        /// Start one action. Background: refuse a tripped session, a missing process or a key
        /// combination that would move focus; record nothing else, touch nothing.
        pub fn begin(target: &str, session: &str, background: bool, op: &str, value: Option<&str>) -> Result<Deliver, String> {
            if !background {
                return Ok(Deliver::Hid);
            }
            if is_tripped(session) {
                return Err("background control stopped: the app took focus earlier in this session; start a new session".into());
            }
            if op == "key" {
                if let Some(reason) = background_key_refused(value.unwrap_or("")) {
                    return Err(reason.into());
                }
            }
            let pid = *host::pids_of(target).first().ok_or_else(|| format!("{target} is not running; background mode never launches or raises an app"))?;
            Ok(Deliver::Pid(Background { pid, target: target.to_string(), session: session.to_string() }))
        }

        pub fn window_point(&self, target: &str, captured: Option<u32>, size: Option<(f64, f64)>, x: f64, y: f64) -> Result<(f64, f64), String> {
            match self {
                Deliver::Hid => host::window_point(target, captured, size, x, y),
                Deliver::Pid(_) => {
                    let windows = host::list_windows();
                    let win = computer::pick_window(&windows, &host::pids_of(target)).ok_or_else(|| format!("no visible window of {target}; background mode does not raise it"))?;
                    if size.is_some_and(|expected| expected != (win.width, win.height)) {
                        return Err("window resized since capture".into());
                    }
                    bound_point(&win, captured, &host::screens(), x, y)
                }
            }
        }

        pub fn click(&self, x: f64, y: f64, kind: &str, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
            let Deliver::Pid(bg) = self else { return host::click(x, y, kind, current) };
            let p = CGPoint::new(x, y);
            let (down, up, button) = if kind == "right_click" {
                (CGEventType::RightMouseDown, CGEventType::RightMouseUp, CGMouseButton::Right)
            } else {
                (CGEventType::LeftMouseDown, CGEventType::LeftMouseUp, CGMouseButton::Left)
            };
            let clicks = if kind == "double_click" { 2 } else { 1 };
            // No MouseMoved event: the user's pointer stays where it is.
            for n in 1..=clicks {
                current()?;
                for t in [down, up] {
                    let e = CGEvent::new_mouse_event(source()?, t, p, button).map_err(|_| "mouse event")?;
                    e.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, n);
                    bg.post(&e)?;
                }
            }
            Ok(())
        }

        pub fn type_text(&self, text: &str, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
            let Deliver::Pid(bg) = self else { return host::type_text(text, current) };
            // Same chunking and Stop checks as the foreground path.
            computer::type_chunks(text, current, |s| {
                for down in [true, false] {
                    let e = CGEvent::new_keyboard_event(source()?, 0, down).map_err(|_| "key event")?;
                    e.set_string(s);
                    bg.post(&e)?;
                }
                std::thread::sleep(Duration::from_millis(8));
                Ok(())
            })
        }

        pub fn key(&self, flags: u64, code: u16) -> Result<(), String> {
            let Deliver::Pid(bg) = self else { return host::key(flags, code) };
            for down in [true, false] {
                let e = CGEvent::new_keyboard_event(source()?, code, down).map_err(|_| "key event")?;
                e.set_flags(CGEventFlags::from_bits_truncate(flags));
                bg.post(&e)?;
            }
            Ok(())
        }

        pub fn scroll(&self, x: f64, y: f64, dx: i32, dy: i32) -> Result<(), String> {
            let Deliver::Pid(bg) = self else { return host::scroll(x, y, dx, dy) };
            let e = CGEvent::new_scroll_event(source()?, ScrollEventUnit::PIXEL, 2, -dy, -dx, 0).map_err(|_| "scroll event")?;
            e.set_location(CGPoint::new(x, y));
            bg.post(&e)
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
                let secure = ax_text(focused, "AXSubrole").as_deref() == Some("AXSecureTextField") || ax_text(focused, "AXRole").as_deref() == Some("AXSecureTextField");
                CFRelease(focused);
                secure
            }
        }
    }

    impl Background {
        /// Guarded post: frontmost before, event to the pid, frontmost after.
        fn post(&self, e: &CGEvent) -> Result<(), String> {
            let before = host::frontmost().map(|f| f.0);
            e.post_to_pid(self.pid);
            std::thread::sleep(Duration::from_millis(30));
            let after = host::frontmost().map(|f| f.0);
            if takeover(before.as_deref(), after.as_deref(), &self.target) {
                trip(&self.session);
                return Err(format!("{} took focus during a background action; background control stopped for this session", self.target));
            }
            Ok(())
        }
    }

    fn source() -> Result<CGEventSource, String> {
        CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|_| "no event source".to_string())
    }

    fn bound_point(win: &computer::WindowInfo, captured: Option<u32>, screens: &[ScreenRect], x: f64, y: f64) -> Result<(f64, f64), String> {
        // Like authorize_point without the "covered by another app" refusal: the event is
        // addressed to the app's process, so the user's windows on top do not matter.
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
        for k in ["cmd+tab", "cmd+shift+tab", "CMD+`", "cmd+h", "cmd+m", "cmd+space", "cmd+q", "ctrl+left", "ctrl+up", "alt+space"] {
            assert!(background_key_refused(k).is_some(), "{k}");
        }
        for k in ["cmd+s", "return", "cmd+shift+z", "tab", "left", "alt+left", "cmd+a"] {
            assert!(background_key_refused(k).is_none(), "{k}");
        }
    }

    /// H check (manual, needs Accessibility for the test runner): clicks and scrolls a running
    /// background app and asserts the user's frontmost app never changes.
    /// BG_TARGET=com.apple.calculator cargo test --lib background_focus_smoke -- --ignored --nocapture
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn background_focus_smoke() {
        use crate::computer::host;
        let target = std::env::var("BG_TARGET").unwrap_or_else(|_| "com.apple.calculator".into());
        let before = host::frontmost().map(|f| f.0);
        println!("frontmost before: {before:?}");
        assert_ne!(before.as_deref(), Some(target.as_str()), "put another app in front first");
        let d = Deliver::begin(&target, "smoke", true, "key", Some("return")).expect("target running");
        let win = host::target_window(&target).expect("window"); let (x, y) = d.window_point(&target, Some(win.id), None, 40.0, 40.0).expect("window point");
        d.click(x, y, "click", || Ok(())).expect("click");
        d.key(0, 36).expect("key");
        d.scroll(x, y, 0, 10).expect("scroll");
        let after = host::frontmost().map(|f| f.0);
        println!("frontmost after: {after:?}");
        assert_eq!(before, after, "focus moved");
        assert!(!is_tripped("smoke"));
        assert!(Deliver::begin(&target, "smoke", true, "key", Some("cmd+tab")).is_err());
    }

    #[test]
    fn a_tripped_session_stays_tripped_and_others_are_not() {
        assert!(!is_tripped("s-ok"));
        trip("s-bad");
        assert!(is_tripped("s-bad"));
        assert!(!is_tripped("s-ok"));
    }
}
