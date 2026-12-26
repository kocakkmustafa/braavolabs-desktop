//! BIL-10: the Linux driver behind `computer::host`, for X11 sessions, with the same names and rules as the
//! macOS and Windows ones. OFF: it runs only in a build made with `BRAAVO_BIL10_DRIVER=1`
//! (computer_platform::enabled), and never in a Wayland session, which names no window in front.
//!
//! What X11 cannot promise is refused here, never weakened:
//! - a program in a container of its own (Flatpak, Snap): its path does not say which program it is;
//! - a screen that is locked, or a menu or another program that holds the keyboard or the pointer;
//! - a picture without a compositor while another window lies on top: it would show that window;
//! - a focus the accessibility tree does not name, and a password field (computer_atspi.rs);
//! - a character the active keyboard layout does not have, or that the keyboard test input comes from has
//!   on another key (computer_board.rs), and an input method;
//! - a key or button the person holds, and Caps Lock;
//! - the focus of an app that is not in front: there is no background mode.
//!
//! Every question opens a connection of its own, so nothing here outlives a call, and an X error is an
//! answer ("no"), not the end of the app.

use super::{authorize_point, pick_window, ScreenRect, WindowInfo};
use crate::computer_atspi as tree;
use crate::computer_board::{agreed, Board, Kind, Press, Row, ALT, CONTROL, SHIFT};
use crate::computer_platform::{current_os, Os};
use crate::computer_review::{Element, NO_KEY};
use std::time::{Duration, Instant};
use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::{composite, randr, res, screensaver, xinput, xkb, xproto::*, xtest};
use x11rb::rust_connection::RustConnection;
use x11rb::{CURRENT_TIME, NONE};

const HELD: &str = "a key or a mouse button is held down; nothing was sent";
const CAPS: &str = "Caps Lock is on; nothing was sent";
const BUSY: &str = "the screen is locked, or another program holds the keyboard or the mouse";
const REFUSED: &str = "the X server did not take the input";
const COVERED: &str = "another window covers that point; the action was cancelled";

const PRESS: u8 = 2;
const RELEASE: u8 = 3;
const BUTTON_PRESS: u8 = 4;
const BUTTON_RELEASE: u8 = 5;
const MOTION: u8 = 6;

struct X {
    c: RustConnection,
    root: Window,
}

/// A window of a program, and the outermost one around it, which is often the frame of the desktop.
#[derive(Clone, Copy, PartialEq)]
struct Top {
    client: Option<Window>,
    outer: Window,
}

/// What a click meets: compared before the last look and again with the server held.
#[derive(PartialEq)]
struct Aim {
    outer: Window,
    client: Window,
    place: (f64, f64, f64, f64),
}

impl X {
    /// Only for a session that is X11 itself: under Wayland an X server sees only some of the windows.
    fn open() -> Option<X> {
        if current_os() != Os::LinuxX11 {
            return None;
        }
        // A display of another machine names the processes of that machine.
        if !std::env::var("DISPLAY").is_ok_and(|d| d.starts_with(':') || d.starts_with("unix:")) {
            return None;
        }
        let (c, number) = x11rb::connect(None).ok()?;
        // An app can be started without the variables that tell of a Wayland session.
        if c.query_extension(b"XWAYLAND").ok()?.reply().ok()?.present {
            return None;
        }
        let root = c.setup().roots.get(number)?.root;
        let x = X { c, root };
        // The older ones do not have that extension, but their screens carry the name.
        let monitors = randr::get_monitors(&x.c, root, true).ok()?.reply().ok()?.monitors;
        for monitor in monitors {
            let name = x.c.get_atom_name(monitor.name).ok()?.reply().ok()?.name;
            if name.starts_with(b"XWAYLAND") {
                return None;
            }
        }
        Some(x)
    }

    fn atom(&self, name: &str) -> Option<Atom> {
        self.c.intern_atom(true, name.as_bytes()).ok()?.reply().ok().map(|r| r.atom).filter(|a| *a != NONE)
    }
    fn numbers(&self, window: Window, name: &str) -> Option<Vec<u32>> {
        let reply = self.c.get_property(false, window, self.atom(name)?, AtomEnum::ANY, 0, 4096).ok()?.reply().ok()?;
        reply.value32().map(Iterator::collect)
    }
    fn number_of(&self, window: Window, name: &str) -> Option<u32> {
        self.numbers(window, name)?.first().copied()
    }
    fn words(&self, window: Window, name: &str) -> Option<Vec<u8>> {
        let reply = self.c.get_property(false, window, self.atom(name)?, AtomEnum::ANY, 0, 1024).ok()?.reply().ok()?;
        (reply.type_ != NONE && reply.format == 8).then_some(reply.value)
    }
    fn title(&self, window: Window) -> String {
        match self.words(window, "_NET_WM_NAME") {
            Some(text) => String::from_utf8_lossy(&text).into_owned(),
            // The old property is Latin-1.
            None => self.words(window, "WM_NAME").unwrap_or_default().iter().map(|b| char::from(*b)).collect(),
        }
    }

    /// The outermost windows, front to back.
    fn outer(&self) -> Vec<Window> {
        let children = self.c.query_tree(self.root).ok().and_then(|q| q.reply().ok()).map(|r| r.children).unwrap_or_default();
        children.into_iter().rev().collect()
    }
    /// The window of a program inside an outermost one: the one the window manager marked.
    fn client_in(&self, outer: Window, depth: u8) -> Option<Window> {
        if self.numbers(outer, "WM_STATE").is_some_and(|v| !v.is_empty()) {
            return Some(outer);
        }
        if depth == 0 {
            return None;
        }
        let children = self.c.query_tree(outer).ok()?.reply().ok()?.children;
        children.into_iter().rev().find_map(|child| self.client_in(child, depth - 1))
    }
    fn top(&self, outer: Window) -> Top {
        Top { client: self.client_in(outer, 3), outer }
    }
    /// The program window that `window` is, or lies in.
    fn client_around(&self, mut window: Window) -> Option<Window> {
        for _ in 0..32 {
            if self.numbers(window, "WM_STATE").is_some_and(|v| !v.is_empty()) {
                return Some(window);
            }
            window = self.c.query_tree(window).ok()?.reply().ok()?.parent;
            if window == self.root || window == NONE {
                return None;
            }
        }
        None
    }
    /// The outermost window that gets a click at this point. The server knows shapes and see-through ones.
    fn hit(&self, x: i16, y: i16) -> Option<Window> {
        let child = self.c.translate_coordinates(self.root, self.root, x, y).ok()?.reply().ok()?.child;
        (child != NONE).then_some(child)
    }
    /// What a click at this point meets now. None when it is no window of `app`, or when a window of
    /// another program lies in it there.
    fn aim(&self, app: &str, x: i16, y: i16) -> Option<Aim> {
        let outer = self.hit(x, y)?;
        let client = self.top(outer).client?;
        let pid = self.pid(client)?;
        let mut deepest = client;
        for _ in 0..32 {
            match self.c.translate_coordinates(self.root, deepest, x, y).ok()?.reply().ok()?.child {
                NONE => break,
                child => deepest = child,
            }
        }
        (self.pid(deepest) == Some(pid) && app_of(pid)?.0 == app).then_some(Aim { outer, client, place: self.place(client)? })
    }
    /// The window in front that also has the keyboard, and its process.
    fn front(&self) -> Option<(Window, u32)> {
        let active = self.active()?;
        let focus = self.c.get_input_focus().ok()?.reply().ok()?.focus;
        // 0 and 1 are "nothing" and "whatever is under the pointer".
        if focus <= 1 || self.client_around(focus) != Some(active) {
            return None;
        }
        // A window of another program inside this one has the keyboard for itself.
        let pid = self.pid(active)?;
        (self.pid(focus) == Some(pid)).then_some((active, pid))
    }
    fn front_of(&self, app: &str) -> Option<(Window, u32)> {
        self.front().filter(|(_, pid)| app_of(*pid).is_some_and(|(id, _)| id == app))
    }
    fn active(&self) -> Option<Window> {
        self.number_of(self.root, "_NET_ACTIVE_WINDOW").filter(|w| *w != NONE)
    }

    /// The process behind a window as the server knows it, not as the window says.
    fn pid(&self, window: Window) -> Option<u32> {
        let ask = [res::ClientIdSpec { client: window, mask: res::ClientIdMask::LOCAL_CLIENT_PID }];
        let reply = res::query_client_ids(&self.c, &ask).ok()?.reply().ok()?;
        reply.ids.first()?.value.first().copied().filter(|pid| *pid != 0)
    }

    /// Place and size on the screen, in pixels. None when it is not shown.
    fn place(&self, window: Window) -> Option<(f64, f64, f64, f64)> {
        let shown = self.c.get_window_attributes(window).ok()?.reply().ok()?;
        if shown.map_state != MapState::VIEWABLE || shown.class != WindowClass::INPUT_OUTPUT {
            return None;
        }
        let size = self.c.get_geometry(window).ok()?.reply().ok()?;
        let at = self.c.translate_coordinates(window, self.root, 0, 0).ok()?.reply().ok()?;
        Some((f64::from(at.dst_x), f64::from(at.dst_y), f64::from(size.width), f64::from(size.height)))
    }
    fn info(&self, window: Window, layer: i32) -> Option<WindowInfo> {
        let (x, y, width, height) = self.place(window)?;
        let owner_pid = self.pid(window).and_then(|p| i32::try_from(p).ok()).unwrap_or(0);
        Some(WindowInfo { id: window, owner_pid, layer, on_screen: true, alpha: 1.0, sharing: 1, x, y, width, height })
    }
    /// 0 for a window a person works in, 1 for panels, menus and the desktop.
    fn layer(&self, client: Window) -> i32 {
        let kinds = self.numbers(client, "_NET_WM_WINDOW_TYPE").unwrap_or_default();
        let ordinary = kinds.is_empty() || ["NORMAL", "DIALOG", "UTILITY"].iter().any(|k| self.atom(&format!("_NET_WM_WINDOW_TYPE_{k}")).is_some_and(|a| kinds.contains(&a)));
        i32::from(!ordinary)
    }
    /// Not minimized and not on another desktop. Some window managers leave such windows in place.
    fn on_this_desktop(&self, client: Window) -> bool {
        let here = match (self.number_of(client, "_NET_WM_DESKTOP"), self.number_of(self.root, "_NET_CURRENT_DESKTOP")) {
            (Some(theirs), Some(ours)) => theirs == ours || theirs == u32::MAX,
            _ => true,
        };
        let hidden = self.atom("_NET_WM_STATE_HIDDEN").is_some_and(|a| self.numbers(client, "_NET_WM_STATE").unwrap_or_default().contains(&a));
        here && !hidden
    }
    /// All windows on the screen, front to back. A frame follows the program's window in it: what is on
    /// the frame of another window is covered too.
    fn windows(&self) -> Vec<WindowInfo> {
        self.windows_and(false)
    }
    /// `overlays`: also the see-through ones over the whole screen. Their pixels are in a picture of it.
    fn windows_and(&self, overlays: bool) -> Vec<WindowInfo> {
        let order = self.outer();
        let whole = self.place(self.root);
        let mut out = Vec::new();
        for (at, outer) in order.iter().enumerate() {
            let top = self.top(*outer);
            if top.client.is_some_and(|client| !self.on_this_desktop(client)) {
                continue;
            }
            if let Some(info) = top.client.and_then(|client| self.info(client, self.layer(client))) {
                out.push(info);
            }
            if top.client == Some(*outer) {
                continue;
            }
            let Some(info) = self.info(*outer, 1) else { continue };
            // Compositors keep a window over the whole screen that lets everything through. It is told
            // from a real cover by the server itself: a click in its middle goes to something below it.
            let over_all = whole.is_some_and(|(_, _, w, h)| info.width >= w && info.height >= h);
            let below = || {
                let hit = self.hit((info.width / 2.0) as i16, (info.height / 2.0) as i16);
                hit.map_or(true, |hit| order.iter().position(|w| *w == hit).is_some_and(|below| below > at))
            };
            if overlays || !(top.client.is_none() && over_all && below()) {
                out.push(info);
            }
        }
        out.retain(|w| w.width > 0.0 && w.height > 0.0);
        out
    }

    /// The picture a compositor keeps of the outermost window around `client`, where `client` lies in it,
    /// and that window. None when the server keeps none: a claim to be a compositor is not enough.
    fn own_picture(&self, client: Window) -> Option<(u32, i16, i16, Window)> {
        composite::query_version(&self.c, 0, 2).ok()?.reply().ok()?;
        let outer = self.outer().into_iter().find(|w| self.top(*w).client == Some(client))?;
        let picture = self.c.generate_id().ok()?;
        composite::name_window_pixmap(&self.c, outer, picture).ok()?.check().ok()?;
        let at = self.c.translate_coordinates(client, outer, 0, 0).ok()?.reply().ok()?;
        let border = i16::try_from(self.c.get_geometry(outer).ok()?.reply().ok()?.border_width).ok()?;
        Some((picture, at.dst_x.checked_add(border)?, at.dst_y.checked_add(border)?, outer))
    }

    /// Nobody holds the keyboard or the pointer. Asked with a window that is never shown: the server
    /// answers "held" first and "not shown" else, so the question itself never takes them.
    fn free(&self) -> bool {
        let ask = || -> Option<bool> {
            let id = self.c.generate_id().ok()?;
            self.c.create_window(0, id, self.root, 0, 0, 1, 1, 0, WindowClass::INPUT_ONLY, 0, &CreateWindowAux::new()).ok()?.check().ok()?;
            let keys = self.c.grab_keyboard(false, id, CURRENT_TIME, GrabMode::ASYNC, GrabMode::ASYNC).ok()?.reply().ok()?.status;
            let mouse = self.c.grab_pointer(false, id, EventMask::NO_EVENT, GrabMode::ASYNC, GrabMode::ASYNC, NONE, NONE, CURRENT_TIME).ok()?.reply().ok()?.status;
            let _ = self.c.destroy_window(id);
            Some(keys == GrabStatus::NOT_VIEWABLE && mouse == GrabStatus::NOT_VIEWABLE)
        };
        ask() == Some(true)
    }
    /// The person's own session has the input, and it is not locked.
    fn ready(&self) -> bool {
        let known = |name: &'static str| self.c.extension_information(name).ok().flatten().is_some();
        if ![xtest::X11_EXTENSION_NAME, res::X11_EXTENSION_NAME, xkb::X11_EXTENSION_NAME, randr::X11_EXTENSION_NAME].into_iter().all(known) {
            return false;
        }
        // 1 is a screen saver that runs. A server without the extension has none.
        let saver = known(screensaver::X11_EXTENSION_NAME) && screensaver::query_info(&self.c, self.root).ok().and_then(|q| q.reply().ok()).map_or(true, |r| r.state == 1);
        !saver && self.free()
    }

    /// No key and no button is down, and Caps Lock is off.
    fn nothing_held(&self) -> Result<(), String> {
        let keys = self.c.query_keymap().ok().and_then(|q| q.reply().ok()).ok_or(REFUSED)?.keys;
        let state = u16::from(self.c.query_pointer(self.root).ok().and_then(|q| q.reply().ok()).ok_or(REFUSED)?.mask);
        // Num Lock (Mod2) does not count: the layout is read with it.
        const LOCK: u16 = 2;
        const NUM: u16 = 16;
        if keys.iter().any(|k| *k != 0) || state & 0x1fff & !(LOCK | NUM) != 0 {
            return Err(HELD.into());
        }
        if state & LOCK != 0 { Err(CAPS.into()) } else { Ok(()) }
    }

    fn fake(&self, kind: u8, detail: u8, x: i16, y: i16) -> Result<(), String> {
        xtest::fake_input(&self.c, kind, detail, CURRENT_TIME, if kind == MOTION { self.root } else { NONE }, x, y, 0).map_err(|_| REFUSED)?.check().map_err(|_| REFUSED.into())
    }
    fn at(&self) -> Option<(i16, i16)> {
        self.c.query_pointer(self.root).ok()?.reply().ok().map(|r| (r.root_x, r.root_y))
    }
    /// `work` with the server to itself: nothing of the person or of another program comes between the
    /// last look and the input. It ends with this call, also when the connection breaks.
    fn alone<T>(&self, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let asked = Instant::now();
        self.c.grab_server().map_err(|_| REFUSED)?.check().map_err(|_| REFUSED)?;
        // Another program had the server for itself: what was looked at before that is old.
        let done = if asked.elapsed() < Duration::from_secs(1) { work() } else { Err(BUSY.into()) };
        let _ = self.c.ungrab_server().map(|u| u.check());
        done
    }

    /// Waits until the first click of a double click has gone through. A window manager that raises a window
    /// on a click (openbox) holds the pointer until it has seen the press, and the release waits behind it.
    /// Bounded, and no permission: the caller looks at everything again before the second click.
    fn settled(&self) {
        let until = Instant::now() + Duration::from_millis(200);
        while !(self.free() && self.nothing_held().is_ok()) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Every keyboard that writes into the same place as test input: the one test input comes from first.
    /// None when the server does not name exactly one of those.
    fn keyboards(&self) -> Option<Vec<u16>> {
        xinput::xi_query_version(&self.c, 2, 0).ok()?.reply().ok()?;
        let mark = self.atom("XTEST Device")?;
        let marked = |id: u16| -> Option<bool> {
            let value = xinput::xi_get_property(&self.c, id, false, mark, u32::from(AtomEnum::ANY), 0, 1).ok()?.reply().ok()?;
            Some(matches!(value.items, xinput::XIGetPropertyItems::Data8(v) if v.first() == Some(&1)))
        };
        // 0: all devices.
        let mut all = xinput::xi_query_device(&self.c, 0u16).ok()?.reply().ok()?.infos;
        all.retain(|d| d.enabled && d.type_ == xinput::DeviceType::SLAVE_KEYBOARD);
        let mut found = Vec::new();
        for device in &all {
            if marked(device.deviceid)? {
                found.push((device.deviceid, device.attachment));
            }
        }
        let [(test, whole)] = found[..] else { return None };
        let others = all.iter().filter(|d| d.attachment == whole && d.deviceid != test).map(|d| d.deviceid);
        Some(std::iter::once(test).chain(others).collect())
    }
    /// The layout as it is now, and the one of every keyboard. Each has a layout of its own, and the server
    /// takes over the one of the keyboard that gave the last key: with a key sent here that is the one of
    /// the test keyboard, and with a key of the person it can be theirs again before the app has read ours.
    fn boards(&self) -> Option<Vec<Board>> {
        xkb::use_extension(&self.c, 1, 0).ok()?.reply().ok().filter(|r| r.supported)?;
        let core = u16::from(xkb::ID::USE_CORE_KBD);
        // The active group and the locks stay those of the whole keyboard.
        let state = xkb::get_state(&self.c, core).ok()?.reply().ok()?;
        std::iter::once(core).chain(self.keyboards()?).map(|of| self.board(of, &state)).collect()
    }
    fn board(&self, of: u16, state: &xkb::GetStateReply) -> Option<Board> {
        let want = xkb::MapPart::KEY_TYPES | xkb::MapPart::KEY_SYMS | xkb::MapPart::MODIFIER_MAP;
        let map = xkb::get_map(&self.c, of, want, 0u16.into(), 0, 0, 0, 0, 0, 0, 0, 0, 0u16.into(), 0, 0, 0, 0, 0, 0).ok()?.reply().ok()?;
        let first = map.first_key_sym;
        let kinds = map.map.types_rtrn?.iter().map(|t| Kind { mods: bits(t.mods_mask), map: t.map.iter().map(|e| (e.active, bits(e.mods_mask), e.level)).collect() }).collect();
        let rows = map.map.syms_rtrn?.into_iter().zip(first..=u8::MAX).map(|(r, code)| Row { code, group_info: r.group_info, width: r.width, kinds: r.kt_index, syms: r.syms }).collect();
        let sets = map.map.modmap_rtrn?.iter().map(|m| (m.keycode, bits(m.mods))).collect();
        Some(Board { kinds, rows, sets, group: u8::from(state.group), locked: bits(state.locked_mods) })
    }

    fn press(&self, press: &Press) -> Result<(), String> {
        let mut down = Vec::new();
        let mut done = Ok(());
        for code in press.held.iter().chain([&press.code]) {
            done = self.fake(PRESS, *code, 0, 0);
            if done.is_err() {
                break;
            }
            down.push(*code);
        }
        // What went down comes up again, whatever happened between.
        for code in down.iter().rev() {
            done = self.fake(RELEASE, *code, 0, 0).and(done);
        }
        done
    }
}

fn bits(mods: ModMask) -> u8 {
    (u16::from(mods) & 0xff) as u8
}

fn ready() -> bool {
    X::open().is_some_and(|x| x.ready()) && tree::session_here()
}

/// X11 has no permission of its own for input or captures; the allowed apps are the only consent.
pub fn accessibility_granted() -> bool {
    ready()
}
pub fn screen_granted() -> bool {
    ready()
}
pub fn request_accessibility() -> bool {
    ready()
}
pub fn request_screen() -> bool {
    ready()
}

/// (app id, name) of a process: by the whole path of its program, see `computer_platform::app_id`.
fn app_of(pid: u32) -> Option<(String, String)> {
    let link = |of: &str| std::fs::read_link(format!("/proc/{of}")).ok();
    // In a container of its own every program can be called /app/bin/anything.
    if link(&format!("{pid}/ns/mnt"))? != link("self/ns/mnt")? {
        return None;
    }
    let path = link(&format!("{pid}/exe"))?.into_os_string().into_string().ok()?;
    // The file was replaced or removed while the program runs: its path names another program now.
    (!path.ends_with(" (deleted)")).then(|| crate::computer_platform::app_id(Os::LinuxX11, &path)).flatten()
}

pub fn frontmost() -> Option<(String, String)> {
    let x = X::open()?;
    app_of(x.pid(x.active()?)?)
}

/// Windows on the screen, front to back, in pixels.
pub(crate) fn list_windows() -> Vec<WindowInfo> {
    X::open().map(|x| x.windows()).unwrap_or_default()
}

pub fn running_apps() -> Vec<(String, String)> {
    let Some(x) = X::open() else { return Vec::new() };
    let mut out: Vec<_> = x.windows().iter().filter(|w| w.layer == 0 && !x.title(w.id).is_empty()).filter_map(|w| app_of(w.owner_pid as u32)).collect();
    out.sort_by_key(|a| (a.1.to_lowercase(), a.0.clone()));
    out.dedup_by(|a, b| a.0 == b.0);
    out
}

/// The windows the window manager knows, minimized ones too.
fn known(x: &X) -> Vec<(Window, u32)> {
    x.numbers(x.root, "_NET_CLIENT_LIST").unwrap_or_default().into_iter().filter_map(|w| Some((w, x.pid(w)?))).collect()
}

pub(crate) fn pids_of(app: &str) -> Vec<i32> {
    let Some(x) = X::open() else { return Vec::new() };
    let mut pids: Vec<i32> = known(&x).into_iter().filter_map(|(_, pid)| i32::try_from(pid).ok()).collect();
    pids.sort_unstable();
    pids.dedup();
    pids.retain(|pid| app_of(*pid as u32).is_some_and(|(id, _)| id == app));
    pids
}

/// Ask the window manager to bring the approved app forward and wait until it is there. A window manager
/// may refuse it; then the action is cancelled. Never starts an app.
pub fn bring_forward(app: &str) -> bool {
    let there = || frontmost().is_some_and(|(id, _)| id == app);
    if there() {
        return true;
    }
    let ask = || -> Option<()> {
        let x = X::open()?;
        let pids = pids_of(app);
        let window = pick_window(&x.windows(), &pids).map(|w| w.id).or_else(|| known(&x).into_iter().find(|(_, pid)| pids.contains(&(*pid as i32))).map(|(w, _)| w))?;
        // 2: a person asked for it, which is so: the step was approved for this app.
        let event = ClientMessageEvent::new(32, window, x.atom("_NET_ACTIVE_WINDOW")?, [2, CURRENT_TIME, x.active().unwrap_or(NONE), 0, 0]);
        let sent = x.c.send_event(false, x.root, EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY, event).ok()?.check().ok();
        sent
    };
    if ask().is_none() {
        return false;
    }
    let until = Instant::now() + Duration::from_millis(1500);
    while Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
        if there() {
            std::thread::sleep(Duration::from_millis(150));
            return true;
        }
    }
    false
}

// ── focus ───────────────────────────────────────────────────────────────────

fn front() -> Option<(Window, u32)> {
    X::open()?.front()
}

pub fn focused_is_secure() -> bool {
    !accessibility_granted() || focused_secure().unwrap_or(true)
}
pub fn focused_secure() -> Option<bool> {
    // A tree that names only the window does not say which field in it has the keyboard.
    tree::focused(front()?.1).filter(|f| !f.window).map(|f| f.password)
}
pub fn system_focus() -> Option<Element> {
    tree::focused(front()?.1).map(|f| f.element)
}

/// The role and label of a focused element, unless it is the window itself, the element, and the title
/// of the window it is in.
pub type Focus = (Option<(String, String)>, Element, String);

/// The field with the keyboard, which must be in `window`: only the app in front has one.
pub fn focused_field(window: &WindowInfo) -> Result<Focus, &'static str> {
    use crate::computer_review::{NO_FIELD, NO_WINDOW, PASSWORD};
    let in_front = || front().filter(|(id, _)| *id == window.id);
    if !accessibility_granted() {
        return Err(NO_WINDOW);
    }
    let (_, pid) = in_front().ok_or(NO_WINDOW)?;
    let f = tree::focused(pid).ok_or(NO_FIELD)?;
    if f.password {
        return Err(PASSWORD);
    }
    let title = window_title(window.id);
    if in_front().is_none() {
        return Err(NO_WINDOW);
    }
    if f.window {
        return Ok((None, f.element, title));
    }
    if f.role.trim().is_empty() {
        return Err(NO_FIELD);
    }
    Ok((Some((f.role, f.label.trim().to_string())), f.element, title))
}

pub fn window_title(id: u32) -> String {
    X::open().map(|x| x.title(id)).unwrap_or_default()
}

// ── capture ─────────────────────────────────────────────────────────────────

pub fn target_window(app: &str) -> Result<WindowInfo, String> {
    pick_window(&list_windows(), &pids_of(app)).ok_or_else(|| format!("no visible window of {app} to capture"))
}

fn overlap(a: &WindowInfo, b: &WindowInfo) -> bool {
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/// A PNG of this very window, never of the screen. None for a picture of one colour.
pub fn supervised_frame(id: u32) -> Option<Vec<u8>> {
    let x = X::open().filter(|x| id != 0 && x.ready())?;
    let look = |x: &X| -> Option<(Vec<WindowInfo>, WindowInfo)> {
        let windows = x.windows_and(true);
        let window = windows.iter().find(|w| w.id == id)?.clone();
        Some((windows, window))
    };
    let (windows, win) = look(&x)?;
    // With a compositor the outermost window has a picture of its own, which the server gives only then.
    // Without one the server reads the screen: then nothing may lie on top of the window.
    let own = x.own_picture(id);
    let composed = own.is_some();
    if !composed && windows.iter().take_while(|w| w.id != id).any(|w| overlap(w, &win)) {
        return None;
    }
    let (from, at_x, at_y, seen) = own.unwrap_or((id, 0, 0, id));
    let (w, h) = (win.width as u32, win.height as u32);
    if !(1..=16_384).contains(&w) || !(1..=16_384).contains(&h) || u64::from(w) * u64::from(h) > 64_000_000 {
        return None;
    }
    let shown = x.c.get_window_attributes(seen).ok()?.reply().ok()?;
    let setup = x.c.setup();
    let colours = setup.roots.iter().flat_map(|s| &s.allowed_depths).flat_map(|d| &d.visuals).find(|v| v.visual_id == shown.visual)?;
    if (colours.red_mask, colours.green_mask, colours.blue_mask) != (0xff_0000, 0xff00, 0xff) || setup.image_byte_order != ImageOrder::LSB_FIRST {
        return None;
    }
    let image = x.c.get_image(ImageFormat::Z_PIXMAP, from, at_x, at_y, w as u16, h as u16, !0).ok()?.reply().ok()?;
    let mut rgba = image.data;
    // Any other layout of the bytes has another length, or a depth that is not eight bits a colour.
    if !matches!(image.depth, 24 | 32) || rgba.len() != w as usize * h as usize * 4 {
        return None;
    }
    // Blue comes first, and the fourth byte is no colour.
    for p in rgba.chunks_exact_mut(4) {
        p.swap(0, 2);
        p[3] = 255;
    }
    let (after, same) = look(&x)?;
    let uncovered = composed || !after.iter().take_while(|w| w.id != id).any(|w| overlap(w, &win));
    (same == win && uncovered).then(|| super::encode_window(&rgba, w, h)).flatten()
}

pub fn screenshot_window(app: &str) -> Result<(Vec<u8>, WindowInfo), String> {
    let win = target_window(app)?;
    let png = supervised_frame(win.id).ok_or("the window cannot be captured")?;
    Ok((png, win))
}

// ── pointer and keys ────────────────────────────────────────────────────────

pub(crate) fn screens() -> Vec<ScreenRect> {
    let ask = || {
        let x = X::open()?;
        let monitors = randr::get_monitors(&x.c, x.root, true).ok()?.reply().ok()?.monitors;
        Some(monitors.iter().map(|m| (f64::from(m.x), f64::from(m.y), f64::from(m.width), f64::from(m.height))).collect())
    };
    ask().unwrap_or_default()
}

fn whole(x: f64, y: f64) -> Result<(i16, i16), String> {
    let fits = |v: f64| (0.0..=f64::from(i16::MAX)).contains(&v).then_some(v as i16);
    fits(x).zip(fits(y)).ok_or_else(|| "the point is not on a display".into())
}

pub fn window_point(app: &str, captured: Option<u32>, size: Option<(f64, f64)>, x: f64, y: f64) -> Result<(f64, f64), String> {
    let server = X::open().ok_or(BUSY)?;
    let windows = server.windows();
    let win = pick_window(&windows, &pids_of(app)).ok_or_else(|| format!("no visible window of {app} to capture"))?;
    if size.is_some_and(|expected| expected != (win.width, win.height)) {
        return Err("window resized since capture".into());
    }
    let (sx, sy) = authorize_point(&win, captured, &windows, &screens(), x, y)?;
    let (px, py) = whole(sx, sy)?;
    // The server itself says who gets a click there.
    if server.hit(px, py).and_then(|outer| server.top(outer).client) != Some(win.id) {
        return Err(COVERED.into());
    }
    Ok((sx, sy))
}

/// Nobody else has the input, and the person holds nothing.
fn may_send(x: &X) -> Result<(), String> {
    if !x.ready() {
        return Err(BUSY.into());
    }
    x.nothing_held()
}

/// Why the second click of a double click was refused. The first one went out, so it never says that nothing did.
fn second_refused(why: &str) -> String {
    format!("the first click was sent, the second was not completed: {}", why.trim_end_matches("; nothing was sent"))
}

/// `current` says whether the approved window is still the one at the point. What is there is noted
/// before that and must be the same when the server is held, so nothing can come between.
pub fn click(app: &str, x: f64, y: f64, kind: &str, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
    let (px, py) = whole(x, y)?;
    let server = X::open().ok_or(BUSY)?;
    let aim = server.aim(app, px, py).ok_or(COVERED)?;
    current()?;
    let button = physical(&server, if kind == "right_click" { 3 } else { 1 })?;
    may_send(&server)?;
    server.fake(MOTION, 0, px, py)?;
    let once = || -> Result<(), String> {
        current()?;
        server.alone(|| {
            may_send(&server)?;
            if server.at() != Some((px, py)) {
                return Err("the pointer was moved; the action was cancelled".into());
            }
            if server.aim(app, px, py).as_ref() != Some(&aim) {
                return Err(COVERED.into());
            }
            let down = server.fake(BUTTON_PRESS, button, 0, 0);
            server.fake(BUTTON_RELEASE, button, 0, 0).and(down)
        })
    };
    once()?;
    if kind == "double_click" {
        server.settled();
        once().map_err(|why| second_refused(&why))?;
    }
    Ok(())
}

/// The button that acts as `wanted`: a person can have swapped them, and the server applies that to this
/// input too.
fn physical(x: &X, wanted: u8) -> Result<u8, String> {
    let map = x.c.get_pointer_mapping().ok().and_then(|q| q.reply().ok()).ok_or(REFUSED)?.map;
    map.iter().position(|acts| *acts == wanted).and_then(|at| u8::try_from(at + 1).ok()).ok_or_else(|| "the mouse has no such button".into())
}

fn character(sym: u32) -> Option<char> {
    gdk::keys::Key::from(sym).to_unicode()
}

/// The keys of one character. A line end and a tab are the keys with these names.
fn keys_of(board: &Board, c: char) -> Option<Press> {
    match c {
        '\t' => board.combination(0, |s| s == 0xff09),
        '\n' | '\r' => board.combination(0, |s| s == 0xff0d),
        c if c.is_control() => None,
        // The keys of the number pad give the same characters but do other things while Num Lock is off.
        c => board.text(|s| !(0xff80..=0xffb9).contains(&s) && character(s) == Some(c)),
    }
}

/// Why the rest of a text was refused. What went out before it is in the field, so it never says that nothing did.
fn rest_refused(sent: bool, why: &str) -> String {
    if !sent {
        return why.to_string();
    }
    format!("{}{}", crate::computer_review::PART_SENT, why.trim_end_matches("; nothing was sent"))
}

/// An answer about the field that is older than this is not used.
const FRESH: Duration = Duration::from_millis(250);

/// Longer than this without the questions of the caller, and they are asked within a part too.
const ASK_AGAIN: Duration = Duration::from_millis(500);

/// The window and the field with the keyboard are noted before `current` judges them. The window must be the
/// same when the server is held. The app cannot answer while it is, so the field is asked just before that,
/// for every character: a focus that moves takes one character with it, not a whole part. `go` is the last
/// question and comes behind that, for every character too. It stands before the server is held, not inside:
/// whoever holds what `go` reads could be waiting for the server.
pub fn type_text(app: &str, text: &str, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
    let x = X::open().ok_or(BUSY)?;
    let front = x.front_of(app).ok_or(crate::computer_review::MOVED)?;
    // A locked screen also takes the focus from the field: it is named first.
    may_send(&x)?;
    // All of it or nothing: a text this keyboard cannot write is not begun.
    let boards = x.boards().ok_or(NO_KEY)?;
    if text.chars().any(|c| agreed(&boards, |b| keys_of(b, c)).is_none()) {
        return Err(NO_KEY.into());
    }
    let mut field = Some(tree::Watch::on(front.1)?);
    let sent = std::cell::Cell::new(false);
    // Also between two parts: what is in the field by then is said.
    let current = || current().map_err(|why| rest_refused(sent.get(), &why));
    super::type_chunks(text, current, |part| {
        let mut asked = Instant::now();
        // A tab or a line end may move the focus: the field after it is noted, and judged again.
        let here = match &mut field {
            Some(here) => here,
            none => {
                let here = none.insert(tree::Watch::on(front.1).map_err(|why| rest_refused(sent.get(), why))?);
                current()?;
                here
            }
        };
        let part = if part == "\r\n" { "\n" } else { part };
        for c in part.chars() {
            if asked.elapsed() > ASK_AGAIN {
                current()?;
                asked = Instant::now();
            }
            here.still().map_err(|why| rest_refused(sent.get(), why))?;
            let answered = Instant::now();
            go().map_err(|why| rest_refused(sent.get(), &why))?;
            x.alone(|| {
                // Another program had the server meanwhile.
                if answered.elapsed() > FRESH {
                    return Err(BUSY.into());
                }
                may_send(&x)?;
                if x.front_of(app) != Some(front) {
                    return Err(crate::computer_review::MOVED.into());
                }
                // The layout can change between two characters.
                x.press(&agreed(&x.boards().ok_or(NO_KEY)?, |b| keys_of(b, c)).ok_or(NO_KEY)?)
            })
            .map_err(|why| rest_refused(sent.get(), &why))?;
            sent.set(true);
            std::thread::sleep(Duration::from_millis(if c.is_control() { 60 } else { 12 }));
        }
        if part.chars().any(char::is_control) {
            field = None;
        } else if let Some(here) = &mut field {
            here.next_part();
        }
        Ok(())
    })
}

/// Whether the layout that is active now has the keys of an approved combination.
pub fn has_keys(wanted: &crate::computer_keys::Wanted) -> bool {
    X::open().and_then(|x| x.boards()).is_some_and(|boards| keys_for(&boards, wanted).is_some())
}

fn keys_for(boards: &[Board], wanted: &crate::computer_keys::Wanted) -> Option<Press> {
    use crate::computer_keys::Name;
    let mods = [(wanted.ctrl, CONTROL), (wanted.alt, ALT), (wanted.shift, SHIFT)].iter().filter(|(on, _)| *on).fold(0, |all, (_, bit)| all | bit);
    agreed(boards, |board| match wanted.key {
        Name::Sym(sym) => board.combination(mods, |s| s == sym),
        Name::Char(c) => board.combination(mods, |s| !(0xff80..=0xffb9).contains(&s) && character(s) == Some(c)),
    })
}

pub fn key(app: &str, wanted: &crate::computer_keys::Wanted, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
    let x = X::open().ok_or(BUSY)?;
    let front = x.front_of(app).ok_or(crate::computer_review::MOVED)?;
    current()?;
    x.alone(|| {
        may_send(&x)?;
        if x.front_of(app) != Some(front) {
            return Err(crate::computer_review::MOVED.into());
        }
        // The layout can have changed since the combination was looked up.
        x.press(&keys_for(&x.boards().ok_or(NO_KEY)?, wanted).ok_or(NO_KEY)?)
    })
}

/// X11 counts in notches; 100 pixels of an approved scroll are one, and a smaller one is one too.
pub fn notches(dx: i32, dy: i32) -> Vec<(u8, u32)> {
    let count = |by: i32| if by == 0 { 0 } else { (by.unsigned_abs() + 50).div_euclid(100).clamp(1, 50) };
    [(if dy < 0 { 4 } else { 5 }, count(dy)), (if dx < 0 { 6 } else { 7 }, count(dx))].into_iter().filter(|(_, n)| *n != 0).collect()
}

pub fn scroll(app: &str, x: f64, y: f64, dx: i32, dy: i32, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
    let (px, py) = whole(x, y)?;
    let server = X::open().ok_or(BUSY)?;
    let aim = server.aim(app, px, py).ok_or(COVERED)?;
    current()?;
    server.alone(|| {
        may_send(&server)?;
        server.fake(MOTION, 0, px, py)?;
        if server.at() != Some((px, py)) || server.aim(app, px, py).as_ref() != Some(&aim) {
            return Err(COVERED.into());
        }
        for (button, times) in notches(dx, dy) {
            for _ in 0..times {
                let down = server.fake(BUTTON_PRESS, button, 0, 0);
                server.fake(BUTTON_RELEASE, button, 0, 0).and(down)?;
            }
        }
        Ok(())
    })
}

/// The person types with a keyboard layout itself, not with an input method on top of one.
pub fn plain_layout() -> bool {
    tree::plain_layout()
}

#[cfg(test)]
#[path = "computer_x11/live.rs"]
mod live;

#[cfg(test)]
mod tests {
    use super::{notches, second_refused, COVERED, HELD};

    #[test]
    fn a_scroll_is_counted_in_notches() {
        assert!(notches(0, 0).is_empty());
        assert_eq!(notches(0, 120), [(5, 1)]);
        assert_eq!(notches(0, -1), [(4, 1)]);
        assert_eq!(notches(-300, 250), [(5, 3), (6, 3)]);
        assert_eq!(notches(0, i32::MIN), [(4, 50)]);
    }

    #[test]
    fn a_refused_second_click_never_says_that_nothing_was_sent() {
        assert_eq!(second_refused(HELD), "the first click was sent, the second was not completed: a key or a mouse button is held down");
        assert!(second_refused(COVERED).ends_with(COVERED));
    }
}
