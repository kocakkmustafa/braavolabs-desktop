//! The one native function that decides what of a trial's window is seen, on macOS.

use super::{cover, mark_empty, reading, Look, Node, Reading, Rect, MAX_NODES, MAX_TEXT};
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

/// The app did not answer clearly.
struct Unclear;
type Clear<T> = Result<T, Unclear>;

/// "No value" and "not supported" are answers; everything else is none.
fn value(el: &CFType, name: &str) -> Clear<Option<CFType>> {
    let mut v: CFTypeRef = std::ptr::null();
    // SAFETY: `el` is a live element; a copied value is owned once, by the CFType.
    match unsafe { AXUIElementCopyAttributeValue(el.as_CFTypeRef(), CFString::new(name).as_concrete_TypeRef(), &mut v) } {
        0 if v.is_null() => Ok(None),
        0 => Ok(Some(unsafe { CFType::wrap_under_create_rule(v) })),
        UNSUPPORTED | NO_VALUE => Ok(None),
        _ => Err(Unclear),
    }
}

/// The text of an attribute. A value that could be text in another wrapping is not clear.
fn text(el: &CFType, name: &str) -> Clear<Option<String>> {
    let Some(v) = value(el, name)? else { return Ok(None) };
    if let Some(s) = v.downcast::<CFString>() {
        return Ok(Some(s.to_string()));
    }
    if let Some(n) = v.downcast::<CFNumber>() {
        return Ok(Some(n.to_i64().map(|n| n.to_string()).or_else(|| n.to_f64().map(|n| n.to_string())).ok_or(Unclear)?));
    }
    let kind = v.type_of();
    // SAFETY: only type numbers are read.
    let plain = v.downcast::<CFBoolean>().is_some() || unsafe { kind == AXUIElementGetTypeID() || kind == AXValueGetTypeID() };
    if plain { Ok(None) } else { Err(Unclear) }
}

fn pair(el: &CFType, name: &str, kind: u32) -> Clear<Option<(f64, f64)>> {
    let Some(v) = value(el, name)? else { return Ok(None) };
    let mut out = [0f64; 2];
    // SAFETY: the type is checked, and both kinds asked for are two doubles.
    let good = unsafe { v.type_of() == AXValueGetTypeID() && AXValueGetValue(v.as_CFTypeRef(), kind, out.as_mut_ptr().cast()) != 0 };
    if good { Ok(Some((out[0], out[1]))) } else { Err(Unclear) }
}

/// The elements of a list attribute, all of this process.
fn elements(el: &CFType, name: &str, pid: i32) -> Clear<Vec<CFType>> {
    let Some(list) = value(el, name)? else { return Ok(vec![]) };
    // SAFETY: the type is checked; an item is kept by its own reference.
    unsafe {
        if list.type_of() != CFArrayGetTypeID() {
            return Err(Unclear);
        }
        let array = list.as_CFTypeRef() as CFArrayRef;
        let count = CFArrayGetCount(array);
        if count as usize > MAX_NODES {
            return Err(Unclear);
        }
        (0..count).map(|i| {
            let item = CFArrayGetValueAtIndex(array, i);
            let mut owner = 0;
            if item.is_null() || CFGetTypeID(item) != AXUIElementGetTypeID() || AXUIElementGetPid(item, &mut owner) != 0 || owner != pid {
                return Err(Unclear);
            }
            AXUIElementSetMessagingTimeout(item, 0.5);
            Ok(CFType::wrap_under_get_rule(item))
        }).collect()
    }
}

fn place(el: &CFType) -> Clear<Option<Rect>> {
    Ok(pair(el, "AXPosition", 1)?.zip(pair(el, "AXSize", 2)?).map(|((x, y), (w, h))| (x, y, w, h)))
}

fn node(el: &CFType) -> Clear<Node> {
    let mut texts = vec![];
    for name in ["AXValue", "AXTitle", "AXDescription", "AXHelp", "AXPlaceholderValue"] {
        texts.extend(text(el, name)?);
    }
    Ok(Node { role: text(el, "AXRole")?.unwrap_or_default(), subrole: text(el, "AXSubrole")?.unwrap_or_default(), texts, at: place(el)?, ..Default::default() })
}

/// Everything in the one window of the process that is the captured one.
fn read(win: &WindowInfo, title: &str) -> Clear<Reading> {
    let until = Instant::now() + READ;
    let pid = win.owner_pid;
    // SAFETY: a created element is owned once.
    let app = unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() { return Err(Unclear); }
        AXUIElementSetMessagingTimeout(app, 0.5);
        CFType::wrap_under_create_rule(app)
    };
    let frame = (win.x, win.y, win.width, win.height);
    let mut ours = vec![];
    for w in elements(&app, "AXWindows", pid)? {
        let near = |a: Rect, b: Rect| [(a.0, b.0), (a.1, b.1), (a.2, b.2), (a.3, b.3)].iter().all(|(a, b)| (a - b).abs() < 1.0);
        if place(&w)?.is_some_and(|at| near(at, frame)) && text(&w, "AXTitle")?.unwrap_or_default() == title {
            ours.push(w);
        }
    }
    if ours.len() != 1 {
        return Err(Unclear);
    }
    let mut open: Vec<_> = ours.into_iter().map(|w| (w, 0, false, false)).collect();
    let (mut nodes, mut parents, mut length) = (vec![], vec![], 0);
    while let Some((el, parent, bar, scrolls)) = open.pop() {
        if nodes.len() >= MAX_NODES || Instant::now() > until {
            return Err(Unclear);
        }
        let inside = elements(&el, "AXChildren", pid)?;
        let node = Node { bar, scrolls, ..node(&el)? };
        length += node.texts.iter().map(String::len).sum::<usize>();
        if length > MAX_TEXT {
            return Err(Unclear);
        }
        let (bar, scrolls) = (bar || matches!(node.role.as_str(), "AXToolbar" | "AXScrollBar"), scrolls || matches!(node.role.as_str(), "AXScrollArea" | "AXWebArea"));
        open.extend(inside.into_iter().map(|el| (el, nodes.len(), bar, scrolls)));
        nodes.push(node);
        parents.push(parent);
    }
    mark_empty(&mut nodes, &parents);
    let out = reading(title, frame, &nodes).ok_or(Unclear);
    if Instant::now() > until { Err(Unclear) } else { out }
}

fn secure_input() -> bool {
    // SAFETY: a plain question to the system.
    unsafe { IsSecureEventInputEnabled() != 0 }
}

/// The picture of the topmost normal window of the process `pid`, or none. `named`: only a window with
/// exactly this title. `may`: asked right before the capture and after it. Nothing is written anywhere.
pub fn picture(pid: i32, named: Option<&str>, may: &dyn Fn() -> bool) -> Option<Look> {
    if !computer::host::accessibility_granted() || !computer::host::screen_granted() || secure_input() {
        return None;
    }
    let window = || computer::pick_window(&computer::host::list_windows(), &[pid]);
    let win = window()?;
    let title = computer::host::window_title(win.id);
    if named.is_some_and(|n| n != title) {
        return None;
    }
    let before = read(&win, &title).ok()?;
    std::thread::sleep(STILL);
    if !may() || read(&win, &title).ok()? != before || !may() || secure_input() {
        return None;
    }
    let raw = computer::host::supervised_frame(win.id)?;
    // The same window, at the same place, with the same title and the same things to hide.
    let after = read(&win, &title).ok()?;
    if before != after || window()? != win || computer::host::window_title(win.id) != title || secure_input() || !may() {
        return None;
    }
    cover(&raw, (win.width, win.height), &after.hidden)
}
