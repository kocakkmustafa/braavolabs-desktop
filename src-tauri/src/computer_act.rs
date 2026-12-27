//! BIL-07: a click, a scroll and "select all" in an app that stays in the background.
//!
//! An event sent to a process reaches the app and can change nothing there. So these three go through
//! the accessibility interface of the app, and none of them counts as done because it was sent:
//!
//!  - `ready` looks at the element first. One that cannot do it is refused with `NOT_BEHIND` before
//!    anything is changed, and the person can do the step in front.
//!  - `perform` acts once and reads back. It is Ok only when the change was seen; otherwise `UNSEEN`,
//!    which after the start of an input means "not known" and is never settled as done.
//!
//! Approval, Stop, limits, the window and the picture are checked by the caller, before `perform`.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use crate::computer_review::NOT_BEHIND;

/// Something may have been done, but no change was seen.
pub const UNSEEN: &str = "it was not seen whether this step changed anything";

/// The one shortcut that can be done and read back without the keyboard.
pub const SELECT_ALL: &str = "cmd+a";

/// One element of an app. The real one asks macOS; the tests bring their own.
pub trait Element: Clone {
    fn role(&self) -> String;
    fn parent(&self) -> Option<Self>;
    fn can_press(&self) -> bool;
    /// False: the app says that nothing was pressed. No answer in time is not that.
    fn press(&self) -> bool;
    /// What the element says of itself, one entry per attribute; `None` where it gives no answer.
    fn says(&self) -> Vec<Option<String>>;
    /// The app itself answers that this element does not exist any more. No answer is not that.
    fn gone(&self) -> bool;
    /// The scroll bar of a scroll area: down (true) or across. Only one whose value can be set.
    fn bar(&self, down: bool) -> Option<Self>;
    fn value(&self) -> Option<f64>;
    fn set_value(&self, to: f64) -> bool;
    /// Of a scroll area: how long its content and its visible part are, and where the content begins.
    fn reach(&self, down: bool) -> Option<Reach>;
    /// Of a text field: the length of its text and what is selected (start, length).
    fn selection(&self) -> Option<(isize, (isize, isize))>;
    fn select(&self, length: isize) -> bool;
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Reach {
    pub content: f64,
    pub shown: f64,
    /// Where the content begins, seen from the scroll area.
    pub at: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Seen {
    // Only the element itself. A window of the app can open or close, or leave with its Space, without the press.
    says: Vec<Option<String>>,
}

impl Seen {
    pub fn of<E: Element>(e: &E) -> Self {
        Seen { says: e.says() }
    }
    /// Only two answers that differ are a change. An app that stops answering has not changed.
    pub fn differs(&self, now: &Seen) -> bool {
        let two = |a: &Option<String>, b: &Option<String>| matches!((a, b), (Some(a), Some(b)) if a != b);
        self.says.iter().zip(&now.says).any(|(a, b)| two(a, b))
    }
}

/// One action on an element that was seen to be able to do it.
#[derive(Debug)]
pub enum Act<E> {
    Press { on: E, before: Seen },
    Scroll { area: E, bar: E, down: bool, to: f64, before: Reach, by: f64 },
    SelectAll { field: E, length: isize },
}

/// How often the result is read, with one `pause` before each.
const READS: u32 = 10;
/// Rounding of the app, in points. A shorter scroll could not be told from none.
const NEAR: f64 = 2.0;
/// No new reading begins after this. One reading of an app that hangs can last some seconds more.
const READ_FOR: std::time::Duration = std::time::Duration::from_secs(3);

/// `at`: the element under the approved point. `focused`: the one with the keyboard in this app.
/// `pause` waits about a tenth of a second.
pub fn ready<E: Element>(op: &str, value: Option<&str>, at: impl FnOnce() -> Option<E>, focused: impl FnOnce() -> Option<E>, pause: &dyn Fn()) -> Result<Act<E>, &'static str> {
    match op {
        "click" => {
            let on = at().filter(Element::can_press).ok_or(NOT_BEHIND)?;
            // Watched as long as the result will be: when it changes by itself, no change proves anything.
            let end = std::time::Instant::now() + READ_FOR;
            let before = Seen::of(&on);
            for _ in 0..READS {
                pause();
                // An app this slow could not be read back either.
                if on.gone() || before.differs(&Seen::of(&on)) || std::time::Instant::now() >= end { return Err(NOT_BEHIND); }
            }
            Ok(Act::Press { on, before })
        }
        "scroll" => {
            let (dx, dy) = value.and_then(crate::computer_act::distance).ok_or(NOT_BEHIND)?;
            // Two bars cannot be moved as one step.
            let (down, by) = match (dx, dy) { (0, d) if d != 0 => (true, d), (d, 0) if d != 0 => (false, d), _ => return Err(NOT_BEHIND) };
            let mut area = at().ok_or(NOT_BEHIND)?;
            for _ in 0..40 {
                if area.role() == "AXScrollArea" { break; }
                // A page can have boxes of its own that scroll and do not say so: the page would move instead.
                if area.role() == "AXWebArea" { return Err(NOT_BEHIND); }
                area = area.parent().ok_or(NOT_BEHIND)?;
            }
            if area.role() != "AXScrollArea" { return Err(NOT_BEHIND); }
            let bar = area.bar(down).ok_or(NOT_BEHIND)?;
            let (from, before) = (bar.value().ok_or(NOT_BEHIND)?, area.reach(down).ok_or(NOT_BEHIND)?);
            let hidden = before.content - before.shown;
            if !hidden.is_finite() || hidden < 1.0 || !(0.0..=1.0).contains(&from) { return Err(NOT_BEHIND); }
            let to = (from + f64::from(by) / hidden).clamp(0.0, 1.0);
            let by = (to - from) * hidden; // less than asked for near the end, as with a wheel
            if by.abs() <= NEAR { return Err(NOT_BEHIND); } // it is at the end already: nothing would change
            Ok(Act::Scroll { area, bar, down, to, before, by })
        }
        "key" if value == Some(SELECT_ALL) => {
            let field = focused().filter(|f| matches!(f.role().as_str(), "AXTextField" | "AXTextArea" | "AXComboBox")).ok_or(NOT_BEHIND)?;
            let (length, _) = field.selection().filter(|(n, _)| *n > 0).ok_or(NOT_BEHIND)?;
            // Already selected: a step that changes nothing could not be told from one that did not work.
            if field.selection() == Some((length, (0, length))) { return Err(NOT_BEHIND); }
            Ok(Act::SelectAll { field, length })
        }
        _ => Err(NOT_BEHIND),
    }
}

/// Acts once, then reads back. Never acts a second time. `last` (Stop, permission, time) is asked directly
/// before the act, after everything that waits for the app.
pub fn perform<E: Element, X: From<&'static str>>(act: &Act<E>, last: &dyn Fn() -> Result<(), X>, pause: &dyn Fn()) -> Result<(), X> {
    let seen = |look: &dyn Fn() -> bool| {
        let end = std::time::Instant::now() + READ_FOR;
        for _ in 0..READS {
            pause();
            if look() { return Ok(()); }
            if std::time::Instant::now() >= end { break; }
        }
        Err(UNSEEN.into())
    };
    match act {
        Act::Press { on, before } => {
            // Gone or changed before the press: neither would be its doing.
            if on.gone() || before.differs(&Seen::of(on)) { return Err(UNSEEN.into()); }
            last()?;
            if !on.press() { return Err(UNSEEN.into()); }
            seen(&|| on.gone() || before.differs(&Seen::of(on)))
        }
        Act::Scroll { area, bar, down, to, before, by } => {
            last()?;
            bar.set_value(*to);
            // The bar can say anything; the content has to have moved, and as far as it was approved. A
            // header or a bar beside the content makes a small difference.
            seen(&|| area.reach(*down).is_some_and(|now| ((before.at - now.at) - by).abs() <= NEAR.max(by.abs() * 0.05)))
        }
        Act::SelectAll { field, length } => {
            last()?;
            field.select(*length);
            seen(&|| field.selection().is_some_and(|(n, is)| n > 0 && is == (0, n)))
        }
    }
}

/// "dx,dy", within what one step may scroll.
pub fn distance(value: &str) -> Option<(i32, i32)> {
    let (a, b) = value.split_once(',')?;
    let one = |s: &str| s.trim().parse::<i32>().ok().map(|n| n.clamp(-5000, 5000));
    Some((one(a)?, one(b)?))
}

#[cfg(target_os = "macos")]
pub mod mac {
    use super::{Element, Reach};
    use core_foundation::array::{CFArray, CFArrayRef};
    use core_foundation::base::{CFGetTypeID, CFRange, CFType, CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::number::CFNumber;
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
        fn AXUIElementCopyElementAtPosition(app: CFTypeRef, x: f32, y: f32, element: *mut CFTypeRef) -> i32;
        fn AXUIElementCopyAttributeValue(element: CFTypeRef, attribute: CFStringRef, value: *mut CFTypeRef) -> i32;
        fn AXUIElementSetAttributeValue(element: CFTypeRef, attribute: CFStringRef, value: CFTypeRef) -> i32;
        fn AXUIElementIsAttributeSettable(element: CFTypeRef, attribute: CFStringRef, settable: *mut u8) -> i32;
        fn AXUIElementCopyActionNames(element: CFTypeRef, names: *mut CFArrayRef) -> i32;
        fn AXUIElementPerformAction(element: CFTypeRef, action: CFStringRef) -> i32;
        fn AXUIElementSetMessagingTimeout(element: CFTypeRef, seconds: f32) -> i32;
        fn AXUIElementGetTypeID() -> usize;
        fn AXValueGetTypeID() -> usize;
        fn AXValueGetValue(value: CFTypeRef, kind: u32, out: *mut std::ffi::c_void) -> u8;
        fn AXValueCreate(kind: u32, value: *const std::ffi::c_void) -> CFTypeRef;
    }

    /// kAXErrorInvalidUIElement: the app says that the element is gone.
    const GONE: i32 = -25202;
    /// kAXErrorCannotComplete: no answer in time, for example because a dialog opened.
    const NO_ANSWER: i32 = -25204;
    const POINT: u32 = 1;
    const SIZE: u32 = 2;
    const RANGE: u32 = 4;
    /// An app that hangs must not hold the step.
    const ANSWER_SECS: f32 = 1.0;

    #[derive(Clone, PartialEq)]
    pub struct Ax {
        el: CFType,
        app: CFType,
    }

    impl Ax {
        pub fn app(pid: i32) -> Option<Self> {
            let app = unsafe { AXUIElementCreateApplication(pid) };
            if app.is_null() { return None; }
            let app = unsafe { CFType::wrap_under_create_rule(app) };
            unsafe { AXUIElementSetMessagingTimeout(app.as_CFTypeRef(), ANSWER_SECS) };
            Some(Ax { el: app.clone(), app })
        }
        /// The element of this app under a point of the screen, whatever covers it there.
        pub fn at(&self, x: f64, y: f64) -> Option<Self> {
            let mut out: CFTypeRef = std::ptr::null();
            let err = unsafe { AXUIElementCopyElementAtPosition(self.app.as_CFTypeRef(), x as f32, y as f32, &mut out) };
            (err == 0 && !out.is_null()).then(|| self.other(unsafe { CFType::wrap_under_create_rule(out) }))
        }
        pub fn focused(&self) -> Option<Self> {
            Ax { el: self.app.clone(), app: self.app.clone() }.element("AXFocusedUIElement")
        }
        /// Where the window of this element is, to compare it with the approved one: x, y, width, height.
        pub fn window(&self) -> Option<(f64, f64, f64, f64)> {
            let w = if self.role() == "AXWindow" { self.clone() } else { self.element("AXWindow")? };
            // For what lies in a sheet or a menu, the window is the one below it.
            if self.element("AXTopLevelUIElement").is_some_and(|top| top != w) { return None; }
            let ((x, y), (width, height)) = (w.pair("AXPosition", POINT)?, w.pair("AXSize", SIZE)?);
            Some((x, y, width, height))
        }
        pub fn secure(&self) -> bool {
            [self.string("AXRole"), self.string("AXSubrole")].iter().any(|r| r.as_deref() == Some("AXSecureTextField"))
        }

        fn other(&self, el: CFType) -> Self {
            unsafe { AXUIElementSetMessagingTimeout(el.as_CFTypeRef(), ANSWER_SECS) };
            Ax { el, app: self.app.clone() }
        }
        fn read(&self, name: &str) -> Result<CFType, i32> {
            let mut v: CFTypeRef = std::ptr::null();
            let err = unsafe { AXUIElementCopyAttributeValue(self.el.as_CFTypeRef(), CFString::new(name).as_concrete_TypeRef(), &mut v) };
            if err != 0 || v.is_null() { Err(err) } else { Ok(unsafe { CFType::wrap_under_create_rule(v) }) }
        }
        fn element(&self, name: &str) -> Option<Self> {
            self.read(name).ok().filter(|v| unsafe { CFGetTypeID(v.as_CFTypeRef()) == AXUIElementGetTypeID() }).map(|v| self.other(v))
        }
        fn string(&self, name: &str) -> Option<String> {
            self.read(name).ok()?.downcast::<CFString>().map(|s| s.to_string())
        }
        fn number(&self, name: &str) -> Option<f64> {
            self.read(name).ok()?.downcast::<CFNumber>()?.to_f64()
        }
        fn array(&self, name: &str) -> Option<CFArray<CFType>> {
            let v = self.read(name).ok()?;
            v.instance_of::<CFArray>().then(|| unsafe { CFArray::wrap_under_get_rule(v.as_CFTypeRef() as CFArrayRef) })
        }
        fn unpack<T: Default>(&self, name: &str, kind: u32) -> Option<T> {
            let v = self.read(name).ok()?;
            if unsafe { CFGetTypeID(v.as_CFTypeRef()) != AXValueGetTypeID() } { return None; }
            let mut out = T::default();
            (unsafe { AXValueGetValue(v.as_CFTypeRef(), kind, (&mut out as *mut T).cast()) } != 0).then_some(out)
        }
        fn pair(&self, name: &str, kind: u32) -> Option<(f64, f64)> {
            self.unpack::<[f64; 2]>(name, kind).map(|v| (v[0], v[1]))
        }
        fn settable(&self, name: &str) -> bool {
            let mut yes = 0u8;
            unsafe { AXUIElementIsAttributeSettable(self.el.as_CFTypeRef(), CFString::new(name).as_concrete_TypeRef(), &mut yes) == 0 && yes != 0 }
        }
        fn set(&self, name: &str, to: &CFType) -> bool {
            unsafe { AXUIElementSetAttributeValue(self.el.as_CFTypeRef(), CFString::new(name).as_concrete_TypeRef(), to.as_CFTypeRef()) == 0 }
        }
    }

    impl Element for Ax {
        fn role(&self) -> String { self.string("AXRole").unwrap_or_default() }
        fn parent(&self) -> Option<Self> { self.element("AXParent") }
        fn can_press(&self) -> bool {
            let mut names: CFArrayRef = std::ptr::null();
            let err = unsafe { AXUIElementCopyActionNames(self.el.as_CFTypeRef(), &mut names) };
            if err != 0 || names.is_null() { return false; }
            let names: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(names) };
            let press = names.iter().any(|n| n.downcast::<CFString>().is_some_and(|n| n == "AXPress"));
            press && !self.secure() && self.read("AXEnabled").ok().and_then(|v| v.downcast::<CFBoolean>()).map_or(true, bool::from)
        }
        fn press(&self) -> bool {
            let err = unsafe { AXUIElementPerformAction(self.el.as_CFTypeRef(), CFString::new("AXPress").as_concrete_TypeRef()) };
            matches!(err, 0 | NO_ANSWER)
        }
        fn says(&self) -> Vec<Option<String>> {
            ["AXValue", "AXTitle", "AXDescription", "AXSelected", "AXExpanded", "AXEnabled"].iter().map(|name| {
                let v = self.read(name).ok()?;
                v.downcast::<CFString>().map(|s| s.to_string())
                    .or_else(|| v.downcast::<CFBoolean>().map(|b| bool::from(b).to_string()))
                    .or_else(|| v.downcast::<CFNumber>().and_then(|n| n.to_f64()).map(|n| n.to_string()))
            }).collect()
        }
        fn gone(&self) -> bool { matches!(self.read("AXRole"), Err(GONE)) }
        fn bar(&self, down: bool) -> Option<Self> {
            self.element(if down { "AXVerticalScrollBar" } else { "AXHorizontalScrollBar" }).filter(|b| b.settable("AXValue"))
        }
        fn value(&self) -> Option<f64> { self.number("AXValue") }
        fn set_value(&self, to: f64) -> bool { self.set("AXValue", &CFNumber::from(to).as_CFType()) }
        fn reach(&self, down: bool) -> Option<Reach> {
            let contents = self.array("AXContents")?;
            // More than one: nobody can say which of them the bar moves.
            let content = (contents.len() == 1).then(|| contents.get(0).map(|c| (*c).clone()))??;
            if unsafe { CFGetTypeID(content.as_CFTypeRef()) != AXUIElementGetTypeID() } { return None; }
            let content = self.other(content);
            let side = |p: (f64, f64)| if down { p.1 } else { p.0 };
            Some(Reach {
                content: side(content.pair("AXSize", SIZE)?), shown: side(self.pair("AXSize", SIZE)?),
                at: side(content.pair("AXPosition", POINT)?) - side(self.pair("AXPosition", POINT)?),
            })
        }
        fn selection(&self) -> Option<(isize, (isize, isize))> {
            if self.secure() || !self.settable("AXSelectedTextRange") { return None; }
            let range = self.unpack::<[isize; 2]>("AXSelectedTextRange", RANGE)?;
            Some((self.number("AXNumberOfCharacters")? as isize, (range[0], range[1])))
        }
        fn select(&self, length: isize) -> bool {
            let range = CFRange { location: 0, length };
            let v = unsafe { AXValueCreate(RANGE, (&range as *const CFRange).cast()) };
            !v.is_null() && self.set("AXSelectedTextRange", &unsafe { CFType::wrap_under_create_rule(v) })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    /// An app with one element in one scroll area. `works`: what is asked for really happens.
    #[derive(Debug)]
    struct App { works: bool, pressable: bool, says: Vec<Option<String>>, after: Vec<Option<String>>, gone: bool, vanishes: bool, rejects: bool, web: bool, silent: bool, ticks: bool,
        bar: Option<f64>, moves: f64, content: f64, at: f64, text: isize, selected: (isize, isize), role: &'static str, acts: u32, reads: u32 }

    impl Default for App {
        fn default() -> Self {
            App { works: true, pressable: true, says: vec![Some("0".into()), Some("Wrap lines".into())], after: vec![Some("1".into()), Some("Wrap lines".into())], gone: false, vanishes: false, rejects: false, web: false,
                silent: false, ticks: false, bar: Some(0.0), moves: 1.0, content: 1200.0, at: 0.0, text: 12, selected: (3, 0), role: "AXTextArea", acts: 0, reads: 0 }
        }
    }

    #[derive(Clone, Debug)]
    struct Fake(Rc<RefCell<App>>, &'static str);

    impl Element for Fake {
        fn role(&self) -> String { if self.1 == "element" { self.0.borrow().role.into() } else { self.1.into() } }
        fn parent(&self) -> Option<Self> { (self.1 == "element").then(|| Fake(self.0.clone(), if self.0.borrow().web { "AXWebArea" } else { "AXScrollArea" })) }
        fn can_press(&self) -> bool { self.0.borrow().pressable }
        fn press(&self) -> bool {
            let mut a = self.0.borrow_mut();
            a.acts += 1;
            if a.rejects { a.gone = true; return false; }
            if a.works { a.says = a.after.clone(); a.gone = a.vanishes; }
            true
        }
        fn says(&self) -> Vec<Option<String>> {
            let mut a = self.0.borrow_mut();
            a.reads += 1;
            if a.ticks { return vec![Some(a.reads.to_string())]; }
            if a.silent && a.acts > 0 { return vec![None, None]; }
            a.says.clone()
        }
        fn gone(&self) -> bool { self.0.borrow().gone }
        fn bar(&self, down: bool) -> Option<Self> { (down && self.0.borrow().bar.is_some()).then(|| Fake(self.0.clone(), "bar")) }
        fn value(&self) -> Option<f64> { self.0.borrow().bar }
        fn set_value(&self, to: f64) -> bool {
            let mut a = self.0.borrow_mut();
            a.acts += 1;
            a.bar = Some(to); // a bar can move while the content stays
            if a.works { a.at = -to * (a.content - 200.0) * a.moves; }
            true
        }
        fn reach(&self, _down: bool) -> Option<Reach> { let a = self.0.borrow(); Some(Reach { content: a.content, shown: 200.0, at: a.at }) }
        fn selection(&self) -> Option<(isize, (isize, isize))> { let a = self.0.borrow(); Some((a.text, a.selected)) }
        fn select(&self, length: isize) -> bool { let mut a = self.0.borrow_mut(); a.acts += 1; if a.works { a.selected = (0, length); } true }
    }

    fn go(app: App, op: &str, value: Option<&str>) -> (Result<(), &'static str>, u32, Fake) {
        let e = Fake(Rc::new(RefCell::new(app)), "element");
        let act = ready(op, value, || Some(e.clone()), || Some(e.clone()), &|| {});
        assert_eq!(e.0.borrow().acts, 0, "nothing is done while looking");
        let end = act.and_then(|a| perform(&a, &|| Ok(()), &|| {}));
        let acts = e.0.borrow().acts;
        (end, acts, e)
    }

    #[test]
    fn a_change_that_was_seen_is_done_and_it_is_done_once() {
        let same = || App::default().says;
        for app in [App::default(), App { after: same(), vanishes: true, ..App::default() }] {
            let (end, acts, _) = go(app, "click", None);
            assert_eq!((end, acts), (Ok(()), 1));
        }
        for (value, from, at) in [("0,300", 0.0, -300.0), ("0,-100", 0.5, -400.0), ("0,5000", 0.9, -1000.0)] {
            let (end, acts, e) = go(App { bar: Some(from), at: -from * 1000.0, ..App::default() }, "scroll", Some(value));
            assert_eq!((end, acts), (Ok(()), 1), "{value}");
            assert!((e.0.borrow().at - at).abs() < 0.01, "{value}");
        }
        let (end, acts, e) = go(App::default(), "key", Some(SELECT_ALL));
        assert_eq!((end, acts, e.0.borrow().selected), (Ok(()), 1, (0, 12)));
    }

    #[test]
    fn what_was_not_seen_is_not_done_and_is_not_tried_again() {
        let idle = || App { works: false, ..App::default() };
        for (op, value) in [("click", None), ("scroll", Some("0,300")), ("key", Some(SELECT_ALL))] {
            let (end, acts, _) = go(idle(), op, value);
            assert_eq!((end, acts), (Err(UNSEEN), 1), "{op}: the app took it and nothing changed");
        }
        // A button that shows nothing of its press, and an app that stops answering.
        for app in [App { after: App::default().says, ..App::default() }, App { silent: true, ..App::default() }] {
            assert_eq!(go(app, "click", None).0, Err(UNSEEN));
        }
        // The element was gone when the press came: that it is gone proves nothing.
        assert_eq!(go(App { rejects: true, ..App::default() }, "click", None).0, Err(UNSEEN));
        let e = Fake(Rc::new(RefCell::new(App::default())), "element");
        let act = ready("click", None, || Some(e.clone()), || None, &|| {}).unwrap();
        e.0.borrow_mut().gone = true;
        assert_eq!((perform(&act, &|| Ok(()), &|| {}), e.0.borrow().acts), (Err(UNSEEN), 0));
        // Moved, but not as far as the person approved.
        assert_eq!(go(App { moves: 0.5, ..App::default() }, "scroll", Some("0,300")).0, Err(UNSEEN));
    }

    #[test]
    fn a_stop_while_the_app_was_asked_comes_before_the_act() {
        for (op, value) in [("click", None), ("scroll", Some("0,300")), ("key", Some(SELECT_ALL))] {
            let e = Fake(Rc::new(RefCell::new(App::default())), "element");
            let act = ready(op, value, || Some(e.clone()), || Some(e.clone()), &|| {}).unwrap();
            let looked = e.0.borrow().reads;
            let last = || { assert!(op != "click" || e.0.borrow().reads > looked, "the last question comes after the reading"); Err("stopped") };
            assert_eq!((perform(&act, &last, &|| {}), e.0.borrow().acts), (Err("stopped"), 0), "{op}");
        }
    }

    #[test]
    fn an_element_that_cannot_do_it_is_refused_before_anything_is_done() {
        let refused = |app: App, op: &str, value: Option<&str>| {
            let (end, acts, _) = go(app, op, value);
            assert_eq!((end, acts), (Err(NOT_BEHIND), 0), "{op} {value:?}");
        };
        refused(App { pressable: false, ..App::default() }, "click", None);
        refused(App { ticks: true, ..App::default() }, "click", None);
        for op in ["double_click", "right_click", "look", ""] { refused(App::default(), op, None); }
        for value in [None, Some("0,0"), Some("5,5"), Some("300,0"), Some("down"), Some("0,-300"), Some("0,2")] { refused(App::default(), "scroll", value); }
        refused(App { bar: None, ..App::default() }, "scroll", Some("0,300"));
        refused(App { bar: Some(1.0), ..App::default() }, "scroll", Some("0,300"));
        refused(App { web: true, ..App::default() }, "scroll", Some("0,300"));
        refused(App { content: 200.0, ..App::default() }, "scroll", Some("0,300"));
        for value in [None, Some("cmd+s"), Some("return"), Some("cmd+tab")] { refused(App::default(), "key", value); }
        refused(App { role: "AXButton", ..App::default() }, "key", Some(SELECT_ALL));
        refused(App { text: 0, selected: (0, 0), ..App::default() }, "key", Some(SELECT_ALL));
        refused(App { selected: (0, 12), ..App::default() }, "key", Some(SELECT_ALL));
        assert_eq!(ready("click", None, || None::<Fake>, || None, &|| {}).unwrap_err(), NOT_BEHIND);
    }

    #[test]
    fn a_distance_is_two_whole_numbers_within_the_limit() {
        assert_eq!([distance("0, 300"), distance("-9000,9000"), distance("1"), distance("a,1")], [Some((0, 300)), Some((-5000, 5000)), None, None]);
    }
}
