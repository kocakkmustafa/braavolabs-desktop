//! The one native function that decides what of a trial's window is seen, on macOS.

use super::{cover, mark_empty, may_stay_shut, once_named, reading, Look, Node, Reading, Rect, Why, MAX_NODES, MAX_TEXT, UNNAMED};
use crate::computer::{self, WindowInfo};
use core_foundation::array::{CFArrayGetCount, CFArrayGetTypeID, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation::base::{CFGetTypeID, CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use std::time::{Duration, Instant};

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
    fn AXUIElementCopyAttributeValue(element: CFTypeRef, attribute: CFStringRef, value: *mut CFTypeRef) -> i32;
    fn AXUIElementGetPid(element: CFTypeRef, pid: *mut i32) -> i32;
    fn AXUIElementSetMessagingTimeout(element: CFTypeRef, seconds: f32) -> i32;
    fn AXUIElementGetTypeID() -> usize;
    fn AXValueGetTypeID() -> usize;
    fn AXValueGetValue(value: CFTypeRef, kind: u32, out: *mut std::ffi::c_void) -> u8;
}
#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn IsSecureEventInputEnabled() -> u8;
}

/// For one reading of a whole window.
const READ: Duration = Duration::from_secs(2);
/// The window must say the same for so long before it is captured: what fades or slides out is still
/// drawn when the app has already forgotten it.
const STILL: Duration = Duration::from_millis(500);
const UNSUPPORTED: i32 = -25205;
const NO_VALUE: i32 = -25212;

/// What was asked and what came back instead of an answer, for the log. Never a text of the app.
struct Unclear {
    ask: &'static str,
    /// The error of macOS; 0: an answer of a kind that is not understood.
    code: i32,
    /// The role of the element, when it is one of [`ROLES`].
    role: &'static str,
    /// The role of the element it lies in, the same way, and how deep below the window it is.
    parent: Option<(&'static str, usize)>,
}
type Clear<T> = Result<T, Unclear>;

fn unclear(ask: &'static str, code: i32) -> Unclear {
    Unclear { ask, code, role: "", parent: None }
}
fn known(role: &str) -> &'static str {
    ROLES.iter().find(|r| **r == role).unwrap_or(&"another role")
}
impl Unclear {
    fn on(self, role: &str) -> Unclear {
        Unclear { role: known(role), ..self }
    }
    fn inside(self, parent: &str, depth: usize) -> Unclear {
        Unclear { parent: Some((known(parent), depth)), ..self }
    }
    fn why(self) -> Why {
        let code = if self.code == 0 { String::new() } else { self.code.to_string() };
        let place = self.parent.map_or_else(String::new, |(parent, depth)| format!("in {parent}, depth {depth}"));
        Why::Unread([self.role, self.ask, &code, &place].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" "))
    }
}
/// The names of macOS that may stand in the log. An app can call its element anything.
const ROLES: &[&str] = &[
    "AXWindow", "AXGroup", "AXScrollArea", "AXScrollBar", "AXValueIndicator", "AXSplitGroup", "AXSplitter", "AXToolbar", "AXWebArea", "AXLayoutArea", "AXLayoutItem", "AXCanvas", "AXUnknown",
    "AXButton", "AXMenuButton", "AXPopUpButton", "AXRadioButton", "AXRadioGroup", "AXCheckBox", "AXDisclosureTriangle", "AXComboBox", "AXSlider", "AXIncrementor", "AXLink", "AXTabGroup",
    "AXTextField", "AXTextArea", "AXStaticText", "AXHeading", "AXImage", "AXTable", "AXOutline", "AXList", "AXBrowser", "AXGrid", "AXRow", "AXColumn", "AXCell", "AXSheet", "AXDrawer", "AXPopover",
    "AXMenu", "AXMenuItem", "AXProgressIndicator", "AXBusyIndicator", "AXLevelIndicator", "AXColorWell", "AXDateField", "AXTimeField",
];

/// "No value" and "not supported" are answers; everything else is none.
fn value(el: &CFType, name: &'static str) -> Clear<Option<CFType>> {
    let mut v: CFTypeRef = std::ptr::null();
    // SAFETY: `el` is a live element; a copied value is owned once, by the CFType.
    match unsafe { AXUIElementCopyAttributeValue(el.as_CFTypeRef(), CFString::new(name).as_concrete_TypeRef(), &mut v) } {
        0 if v.is_null() => Ok(None),
        0 => Ok(Some(unsafe { CFType::wrap_under_create_rule(v) })),
        UNSUPPORTED | NO_VALUE => Ok(None),
        code => Err(unclear(name, code)),
    }
}

/// The text of an attribute. A value that could be text in another wrapping is not clear.
fn text(el: &CFType, name: &'static str) -> Clear<Option<String>> {
    let Some(v) = value(el, name)? else { return Ok(None) };
    if let Some(s) = v.downcast::<CFString>() {
        return Ok(Some(s.to_string()));
    }
    if let Some(n) = v.downcast::<CFNumber>() {
        return Ok(Some(n.to_i64().map(|n| n.to_string()).or_else(|| n.to_f64().map(|n| n.to_string())).ok_or(unclear(name, 0))?));
    }
    let kind = v.type_of();
    // SAFETY: only type numbers are read.
    let plain = v.downcast::<CFBoolean>().is_some() || unsafe { kind == AXUIElementGetTypeID() || kind == AXValueGetTypeID() };
    if plain { Ok(None) } else { Err(unclear(name, 0)) }
}

fn pair(el: &CFType, name: &'static str, kind: u32) -> Clear<Option<(f64, f64)>> {
    let Some(v) = value(el, name)? else { return Ok(None) };
    let mut out = [0f64; 2];
    // SAFETY: the type is checked, and both kinds asked for are two doubles.
    let good = unsafe { v.type_of() == AXValueGetTypeID() && AXValueGetValue(v.as_CFTypeRef(), kind, out.as_mut_ptr().cast()) != 0 };
    if good { Ok(Some((out[0], out[1]))) } else { Err(unclear(name, 0)) }
}

/// The elements of a list attribute, all of this process.
fn elements(el: &CFType, name: &'static str, pid: i32) -> Clear<Vec<CFType>> {
    let Some(list) = value(el, name)? else { return Ok(vec![]) };
    // SAFETY: the type is checked; an item is kept by its own reference.
    unsafe {
        if list.type_of() != CFArrayGetTypeID() {
            return Err(unclear(name, 0));
        }
        let array = list.as_CFTypeRef() as CFArrayRef;
        let count = CFArrayGetCount(array);
        if count as usize > MAX_NODES {
            return Err(unclear(name, 0));
        }
        (0..count).map(|i| {
            let item = CFArrayGetValueAtIndex(array, i);
            let mut owner = 0;
            if item.is_null() || CFGetTypeID(item) != AXUIElementGetTypeID() || AXUIElementGetPid(item, &mut owner) != 0 || owner != pid {
                return Err(unclear(name, 0));
            }
            AXUIElementSetMessagingTimeout(item, 0.5);
            Ok(CFType::wrap_under_get_rule(item))
        }).collect()
    }
}

fn place(el: &CFType) -> Clear<Option<Rect>> {
    Ok(pair(el, "AXPosition", 1)?.zip(pair(el, "AXSize", 2)?).map(|((x, y), (w, h))| (x, y, w, h)))
}

fn node(el: &CFType, role: String, subrole: String) -> Clear<Node> {
    let mut texts = vec![];
    for name in ["AXValue", "AXTitle", "AXDescription", "AXHelp", "AXPlaceholderValue"] {
        texts.extend(text(el, name)?);
    }
    Ok(Node { role, subrole, texts, at: place(el)?, ..Default::default() })
}

/// Everything in the one window of the process that is the captured one.
fn read(win: &WindowInfo, title: &str) -> Result<Reading, Why> {
    let until = Instant::now() + READ;
    let pid = win.owner_pid;
    let slow = || Why::Unread("too much for the time there is".into());
    // SAFETY: a created element is owned once.
    let app = unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() { return Err(Why::Unread("no answer from macOS".into())); }
        AXUIElementSetMessagingTimeout(app, 0.5);
        CFType::wrap_under_create_rule(app)
    };
    let frame = (win.x, win.y, win.width, win.height);
    let mut ours = vec![];
    for w in elements(&app, "AXWindows", pid).map_err(Unclear::why)? {
        let near = |a: Rect, b: Rect| [(a.0, b.0), (a.1, b.1), (a.2, b.2), (a.3, b.3)].iter().all(|(a, b)| (a - b).abs() < 1.0);
        let is_ours = || Ok(place(&w)?.is_some_and(|at| near(at, frame)) && text(&w, "AXTitle")?.unwrap_or_default() == title);
        if is_ours().map_err(|u: Unclear| u.on("AXWindow").why())? {
            ours.push(w);
        }
    }
    if ours.len() != 1 {
        return Err(Why::Unread(if ours.is_empty() { UNNAMED } else { "two windows at one place" }.into()));
    }
    let much = || Why::Unread("too many parts or too much text".into());
    // For `may_stay_shut`. No answer: no exception.
    let zoom = value(&ours[0], "AXZoomButton").ok().flatten();
    let mut open: Vec<_> = ours.into_iter().map(|w| (w, 0, 0, false, false)).collect();
    let (mut nodes, mut parents, mut length): (Vec<Node>, _, _) = (vec![], vec![], 0);
    while let Some((el, parent, depth, bar, scrolls)) = open.pop() {
        if nodes.len() >= MAX_NODES {
            return Err(much());
        }
        if Instant::now() > until {
            return Err(slow());
        }
        // Where it is, for the log. The window itself lies in nothing.
        let at = |u: Unclear| if depth == 0 { u } else { u.inside(&nodes[parent].role, depth) }.why();
        let role = text(&el, "AXRole").map_err(at)?.unwrap_or_default();
        let at = |u: Unclear| at(u.on(&role));
        let subrole = text(&el, "AXSubrole").map_err(at)?.unwrap_or_default();
        // Asked before its parts are, not after they failed: see there.
        let shut = may_stay_shut(zoom.as_ref() == Some(&el), depth == 1, &role, &subrole);
        let inside = if shut { vec![] } else { elements(&el, "AXChildren", pid).map_err(at)? };
        let node = Node { bar, scrolls, shut, ..node(&el, role.clone(), subrole).map_err(at)? };
        length += node.texts.iter().map(String::len).sum::<usize>();
        if length > MAX_TEXT {
            return Err(much());
        }
        let (bar, scrolls) = (bar || matches!(node.role.as_str(), "AXToolbar" | "AXScrollBar"), scrolls || matches!(node.role.as_str(), "AXScrollArea" | "AXWebArea"));
        open.extend(inside.into_iter().map(|el| (el, nodes.len(), depth + 1, bar, scrolls)));
        nodes.push(node);
        parents.push(parent);
    }
    mark_empty(&mut nodes, &parents);
    let out = reading(title, frame, &nodes).map_err(|why| Why::Unread(why.into()));
    if Instant::now() > until { Err(slow()) } else { out }
}

fn secure_input() -> bool {
    // SAFETY: a plain question to the system.
    unsafe { IsSecureEventInputEnabled() != 0 }
}

/// The picture of the topmost normal window of the process `pid`, or why there is none. `named`: only a
/// window with exactly this title. `may`: asked right before the capture and after it. Nothing is written
/// anywhere.
pub fn picture(pid: i32, named: Option<&str>, may: &dyn Fn() -> bool) -> Result<Look, Why> {
    if !computer::host::accessibility_granted() || !computer::host::screen_granted() {
        return Err(Why::Permission);
    }
    seen(pid, named, may, &computer::host::supervised_frame)
}

/// `picture` behind the permissions. `capture`: the pixels of one window.
pub(super) fn seen(pid: i32, named: Option<&str>, may: &dyn Fn() -> bool, capture: &dyn Fn(u32) -> Option<Vec<u8>>) -> Result<Look, Why> {
    let calm = || if secure_input() { Err(Why::Password) } else { Ok(()) };
    let wanted = || if may() { Ok(()) } else { Err(Why::Ended) };
    let window = || computer::pick_window(&computer::host::list_windows(), &[pid]).ok_or(Why::NoWindow);
    calm()?;
    let began = Instant::now();
    let first = || {
        let win = window()?;
        let title = computer::host::window_title(win.id);
        if named.is_some_and(|n| n != title) {
            return Err(Why::OtherWindow);
        }
        let before = read(&win, &title)?;
        Ok((win, title, before))
    };
    let (win, title, before) = once_named(first, || wanted().and_then(|()| calm()), || began.elapsed(), std::thread::sleep)?;
    std::thread::sleep(STILL);
    wanted()?;
    if read(&win, &title)? != before {
        return Err(Why::Changed);
    }
    wanted()?;
    calm()?;
    let raw = capture(win.id).ok_or(Why::NotCaptured)?;
    // The same window, at the same place, with the same title and the same things to hide.
    let after = read(&win, &title)?;
    if before != after || window()? != win || computer::host::window_title(win.id) != title {
        return Err(Why::Changed);
    }
    calm()?;
    wanted()?;
    cover(&raw, (win.width, win.height), &after.hidden).ok_or(Why::NotCaptured)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_says_where_the_part_was_that_could_not_be_read_and_none_of_its_words() {
        let gone = || unclear("AXRole", -25202);
        assert_eq!(gone().inside("AXButton", 2).why().note(), "unread: AXRole -25202 in AXButton, depth 2");
        assert_eq!(unclear("AXChildren", -25204).on("AXGroup").inside("AXWindow", 1).why().note(), "unread: AXGroup AXChildren -25204 in AXWindow, depth 1");
        assert_eq!(unclear("AXValue", 0).on("AXWindow").why().note(), "unread: AXWindow AXValue");
        // An app can call an element anything: its own word for it is never written down.
        let made_up = format!("{:x}", std::process::id() ^ 0x5a5a_5a5a);
        assert_eq!(gone().on(&made_up).inside(&made_up, 3).why().note(), "unread: another role AXRole -25202 in another role, depth 3");
    }
}
