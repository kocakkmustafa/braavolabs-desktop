//! BIL-10: the Windows driver behind `computer::host`, with the same names and rules as the macOS one.
//! OFF: it runs only in a build made with `BRAAVO_BIL10_DRIVER=1` (computer_platform::enabled).
//!
//! What Windows cannot promise is refused here, never weakened:
//! - input to a program with more rights than this app: Windows drops it and still reports success, so
//!   the rights are compared before anything is sent;
//! - the secure desktop (UAC, lock screen): there is no input desktop called "Default" then;
//! - a window that keeps itself out of captures, and a capture of a single colour;
//! - a focus UI Automation does not name, and a password field;
//! - a modifier key or mouse button the person holds: it would change what the approved input means;
//! - the focus of an app that is not in front: Windows keeps none, so there is no background mode.

use super::{authorize_point, pick_window, ScreenRect, WindowInfo};
use crate::computer_keys::Press;
use crate::computer_review::Element;
use std::time::{Duration, Instant};
use windows::core::{Interface, BOOL, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, EnumDisplayMonitors, GdiFlush, GetDC, MonitorFromWindow, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
    DIB_RGB_COLORS, HDC, HMONITOR, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::Security::{GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED};
use windows::Win32::System::Ole::{SafeArrayDestroy, SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound};
use windows::Win32::System::StationsAndDesktops::{CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, UOI_NAME};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::UI::Accessibility::{CUIAutomation8, IUIAutomation2, IUIAutomationElement, UIA_IsPasswordPropertyId, UIA_PaneControlTypeId, UIA_WindowControlTypeId};
use windows::Win32::System::Variant::VT_BOOL;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, GetKeyboardLayout, SendInput, VkKeyScanExW, HKL, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_WHEEL, MOUSEINPUT, MOUSE_EVENT_FLAGS, VIRTUAL_KEY, GetKeyState, MapVirtualKeyExW, MAPVK_VK_TO_CHAR,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::Input::Ime::ImmGetIMEFileNameW;
use windows::Win32::UI::TextServices::{
    CLSID_TF_InputProcessorProfiles, ITfInputProcessorProfileMgr, ITfInputProcessorProfiles, GUID_TFCAT_TIP_KEYBOARD, TF_INPUTPROCESSORPROFILE, TF_PROFILETYPE_KEYBOARDLAYOUT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetAncestor, GetCursorPos, GetForegroundWindow, GetSystemMetrics, GetWindowDisplayAffinity, GetWindowLongW, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetCursorPos, SetForegroundWindow, WindowFromPoint, GA_ROOT, GWL_EXSTYLE, SM_SWAPBUTTON, SW_RESTORE, WDA_NONE,
    WS_EX_TOOLWINDOW, GetClassNameW, IsHungAppWindow, ShowWindowAsync, SystemParametersInfoW, SPI_GETMOUSEWHEELROUTING, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
};

const HELD: &str = "a key or a mouse button is held down; nothing was sent";
const NO_WHEEL: &str = "Windows does not send the wheel to the window under the pointer; nothing was sent";
const RIGHTS: &str = "the app runs with more rights than Braavolabs, so Windows lets no input through";

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: a handle this process opened, closed once.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

fn hwnd(id: u32) -> HWND {
    HWND(id as usize as *mut _)
}
/// Window handles carry 32 significant bits, on 64-bit Windows too.
fn id_of(window: HWND) -> u32 {
    window.0 as usize as u32
}

/// The person's own desktop has the input: not the lock screen, a UAC question or another session.
fn own_desktop() -> bool {
    // SAFETY: the desktop is closed once; the name buffer is as long as said.
    unsafe {
        let Ok(desktop) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) else { return false };
        let mut name = [0u16; 32];
        let read = GetUserObjectInformationW(HANDLE(desktop.0), UOI_NAME, Some(name.as_mut_ptr().cast()), 64, None);
        let _ = CloseDesktop(desktop);
        read.is_ok() && text(&name).eq_ignore_ascii_case("default")
    }
}

/// Windows has no permission of its own for input or captures; the allowed apps are the only consent.
pub fn accessibility_granted() -> bool {
    own_desktop()
}
pub fn screen_granted() -> bool {
    own_desktop()
}
pub fn request_accessibility() -> bool {
    accessibility_granted()
}
pub fn request_screen() -> bool {
    screen_granted()
}

fn text(buffer: &[u16]) -> String {
    String::from_utf16_lossy(&buffer[..buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len())])
}

fn open(pid: u32) -> Option<Owned> {
    // SAFETY: asks for the least right there is; the handle is owned from here on.
    (pid != 0).then(|| unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok().map(Owned)).flatten()
}

/// (app id, name) of a process: by the whole path of its program, see `computer_platform::app_id`.
fn app_of(pid: u32) -> Option<(String, String)> {
    let process = open(pid)?;
    let mut path = vec![0u16; 32_768];
    let mut len = path.len() as u32;
    // SAFETY: `len` is the length of the buffer.
    unsafe { QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut len) }.ok()?;
    let path = String::from_utf16(path.get(..len as usize)?).ok()?;
    crate::computer_platform::app_id(crate::computer_platform::Os::Windows, &path)
}

/// The integrity level of a process; None when Windows does not tell.
fn level(process: HANDLE) -> Option<u32> {
    // SAFETY: the buffer is aligned for the label, as long as said, and the SID in it is read while it lives.
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;
        let token = Owned(token);
        let mut buffer = [0u64; 32];
        let mut len = 0;
        GetTokenInformation(token.0, TokenIntegrityLevel, Some(buffer.as_mut_ptr().cast()), 256, &mut len).ok()?;
        let sid = (*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let count = *GetSidSubAuthorityCount(sid);
        (count > 0).then(|| *GetSidSubAuthority(sid, u32::from(count) - 1))
    }
}

/// Input reaches this process. Unknown is no.
fn reachable(pid: i32) -> Result<(), String> {
    let theirs = open(pid as u32).and_then(|p| level(p.0));
    // SAFETY: a pseudo handle that needs no closing.
    let ours = level(unsafe { GetCurrentProcess() });
    if theirs.zip(ours).is_some_and(|(theirs, ours)| theirs <= ours) {
        Ok(())
    } else {
        Err(RIGHTS.into())
    }
}

/// A window of a terminal. Windows names the program that runs in a console as its owner, so the list of
/// programs alone does not find it.
fn console(window: HWND) -> bool {
    let mut name = [0u16; 128];
    // SAFETY: the buffer is as long as the slice says.
    let len = unsafe { GetClassNameW(window, &mut name) }.max(0) as usize;
    matches!(String::from_utf16_lossy(&name[..len]).as_str(), "" | "ConsoleWindowClass" | "PseudoConsoleWindow" | "CASCADIA_HOSTING_WINDOW_CLASS" | "mintty" | "PuTTY" | "VirtualConsoleClass")
}

fn pid_of(window: HWND) -> u32 {
    let mut pid = 0;
    // SAFETY: `pid` lives through the call.
    unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
    pid
}

pub fn frontmost() -> Option<(String, String)> {
    // SAFETY: no arguments; null when no window is in front.
    let front = unsafe { GetForegroundWindow() };
    (!front.is_invalid() && !console(front)).then(|| app_of(pid_of(front))).flatten()
}

/// All top-level windows, front to back.
fn top_windows() -> Vec<HWND> {
    unsafe extern "system" fn each(window: HWND, out: LPARAM) -> BOOL {
        // SAFETY: the vector below, alive and not touched otherwise during the call.
        unsafe { (*(out.0 as *mut Vec<HWND>)).push(window) };
        true.into()
    }
    let mut out: Vec<HWND> = Vec::new();
    // SAFETY: `each` runs only during this call.
    let whole = unsafe { EnumWindows(Some(each), LPARAM(&mut out as *mut _ as isize)) };
    if whole.is_ok() { out } else { Vec::new() }
}

fn info(window: HWND) -> Option<WindowInfo> {
    // SAFETY: plain questions about a window; a handle that is gone gives an error.
    unsafe {
        if !IsWindowVisible(window).as_bool() || IsIconic(window).as_bool() {
            return None;
        }
        let mut cloaked = 0u32;
        // Windows of other virtual desktops and sleeping store apps count as visible but are cloaked.
        if DwmGetWindowAttribute(window, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4).is_ok() && cloaked != 0 {
            return None;
        }
        let mut r = RECT::default();
        GetWindowRect(window, &mut r).ok()?;
        let mut affinity = 0u32;
        let shared = GetWindowDisplayAffinity(window, &mut affinity).is_ok() && affinity == WDA_NONE.0;
        let tool = GetWindowLongW(window, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 != 0;
        Some(WindowInfo {
            id: id_of(window),
            owner_pid: pid_of(window) as i32,
            layer: i32::from(tool || console(window)),
            on_screen: true,
            alpha: 1.0, // a see-through window still counts as a cover
            sharing: i32::from(shared),
            x: f64::from(r.left),
            y: f64::from(r.top),
            width: f64::from(r.right - r.left),
            height: f64::from(r.bottom - r.top),
        })
    }
}

/// Windows on the screen, front to back, in pixels. An empty one covers nothing.
pub(crate) fn list_windows() -> Vec<WindowInfo> {
    top_windows().into_iter().filter_map(info).filter(|w| w.width > 0.0 && w.height > 0.0).collect()
}

pub fn running_apps() -> Vec<(String, String)> {
    let mut out: Vec<_> = list_windows().iter().filter(|w| w.layer == 0 && !window_title(w.id).is_empty()).filter_map(|w| app_of(w.owner_pid as u32)).collect();
    out.sort_by_key(|a| (a.1.to_lowercase(), a.0.clone()));
    out.dedup_by(|a, b| a.0 == b.0);
    out
}

pub(crate) fn pids_of(app: &str) -> Vec<i32> {
    let mut pids: Vec<i32> = top_windows().into_iter().map(|w| pid_of(w) as i32).collect();
    pids.sort_unstable();
    pids.dedup();
    pids.retain(|pid| app_of(*pid as u32).is_some_and(|(id, _)| id == app));
    pids
}

/// Bring the approved app forward and wait until it is there. Windows may refuse it while the person
/// works in another app; then the action is cancelled, with no trick around it. Never starts an app.
pub fn bring_forward(app: &str) -> bool {
    let there = || frontmost().is_some_and(|(id, _)| id == app);
    if there() {
        return true;
    }
    let pids = pids_of(app);
    let window = pick_window(&list_windows(), &pids).map(|w| hwnd(w.id)).or_else(|| {
        // SAFETY: plain questions about a window.
        top_windows().into_iter().find(|w| unsafe { IsWindowVisible(*w).as_bool() && IsIconic(*w).as_bool() } && pids.contains(&(pid_of(*w) as i32)))
    });
    let Some(window) = window else { return false };
    // SAFETY: a window handle of a moment ago; one that is gone makes the calls fail.
    unsafe {
        // Neither call waits for the program behind the window, which may hang.
        if IsIconic(window).as_bool() {
            let _ = ShowWindowAsync(window, SW_RESTORE);
        }
        let _ = SetForegroundWindow(window);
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

// ── focus (UI Automation) ───────────────────────────────────────────────────

/// COM for the current thread, given back when dropped. Declared before anything made with it.
struct Com(bool);
impl Com {
    fn start() -> Com {
        // SAFETY: paired with CoUninitialize below when it succeeded.
        Com(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok())
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: the matching start succeeded on this thread.
            unsafe { CoUninitialize() };
        }
    }
}

struct Focused {
    element: Element,
    pid: i32,
    /// None when the element does not say. Windows answers "no" for it unless asked this way.
    password: Option<bool>,
    /// The window itself has the focus, not a field in it.
    window: bool,
    role: String,
    label: String,
}

/// The element with the keyboard in the whole system. None when nobody names it, or not in time.
fn focused() -> Option<Focused> {
    let _com = Com::start();
    // SAFETY: interface pointers live only in this function, on this thread, before `_com` ends.
    unsafe {
        let uia: IUIAutomation2 = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER).ok()?;
        uia.SetConnectionTimeout(2_000).ok()?;
        uia.SetTransactionTimeout(2_000).ok()?;
        let el = uia.GetFocusedElement().ok()?;
        let kind = el.CurrentControlType().ok()?;
        let label = el.CurrentName().map(|t| t.to_string()).unwrap_or_default();
        Some(Focused {
            element: identity(&el)?,
            pid: el.CurrentProcessId().ok()?,
            password: {
                let said = el.GetCurrentPropertyValueEx(UIA_IsPasswordPropertyId, true).ok()?;
                let said = &said.Anonymous.Anonymous;
                (said.vt == VT_BOOL).then(|| said.Anonymous.boolVal.as_bool())
            },
            window: kind == UIA_WindowControlTypeId || (kind == UIA_PaneControlTypeId && label.trim().is_empty()),
            role: el.CurrentLocalizedControlType().map(|t| t.to_string()).unwrap_or_default(),
            label,
        })
    }
}

/// The run-time id: equal only for the same element, as long as it exists.
unsafe fn identity(el: &IUIAutomationElement) -> Option<Element> {
    // SAFETY: the array is ours to free; every index is inside its bounds, and it holds 32-bit numbers.
    unsafe {
        let array = el.GetRuntimeId().ok()?;
        if array.is_null() {
            return None;
        }
        let read = || -> Option<Vec<String>> {
            let (from, to) = (SafeArrayGetLBound(array, 1).ok()?, SafeArrayGetUBound(array, 1).ok()?);
            (from..=to)
                .map(|i| {
                    let mut part = 0i32;
                    SafeArrayGetElement(array, &i, (&mut part as *mut i32).cast()).ok()?;
                    Some(part.to_string())
                })
                .collect()
        };
        let parts = read();
        let _ = SafeArrayDestroy(array);
        parts.filter(|p| !p.is_empty()).map(|p| Element(p.join(".")))
    }
}

pub fn focused_is_secure() -> bool {
    !accessibility_granted() || focused_secure().unwrap_or(true)
}
pub fn focused_secure() -> Option<bool> {
    // A window or a bare pane does not say which field in it has the keyboard.
    focused().filter(|f| !f.window).and_then(|f| f.password)
}
pub fn system_focus() -> Option<Element> {
    focused().map(|f| f.element)
}

/// The role and label of a focused element, unless it is the window itself, the element, and the title
/// of the window it is in.
pub type Focus = (Option<(String, String)>, Element, String);

/// The field with the keyboard, which must be in `window`: Windows knows a focus only for the app in front.
pub fn focused_field(window: &WindowInfo) -> Result<Focus, &'static str> {
    use crate::computer_review::{NO_FIELD, NO_WINDOW, PASSWORD};
    // SAFETY: no arguments; null when no window is in front.
    let front = || id_of(unsafe { GetForegroundWindow() });
    if !accessibility_granted() || front() != window.id {
        return Err(NO_WINDOW);
    }
    let f = focused().ok_or(NO_FIELD)?;
    if f.password == Some(true) {
        return Err(PASSWORD);
    }
    // A field shown by another process than the one of the window is not proven to be in it.
    if f.pid != window.owner_pid {
        return Err(NO_FIELD);
    }
    let title = window_title(window.id);
    if front() != window.id {
        return Err(NO_WINDOW);
    }
    // Without a word about a password it is no field to type in; the person is not asked for one.
    if f.window || f.password.is_none() {
        return Ok((None, f.element, title));
    }
    if f.role.trim().is_empty() {
        return Err(NO_FIELD);
    }
    Ok((Some((f.role, f.label.trim().to_string())), f.element, title))
}

pub fn window_title(id: u32) -> String {
    let mut buffer = [0u16; 1024];
    // SAFETY: the buffer is as long as the slice says.
    let len = unsafe { GetWindowTextW(hwnd(id), &mut buffer) };
    String::from_utf16_lossy(&buffer[..len.max(0) as usize])
}

// ── capture ─────────────────────────────────────────────────────────────────

pub fn target_window(app: &str) -> Result<WindowInfo, String> {
    pick_window(&list_windows(), &pids_of(app)).ok_or_else(|| format!("no visible window of {app} to capture"))
}

/// A PNG of this very window, never of the screen. None for a window that shows itself to no capture
/// and for a picture of one colour, which is what a protected or a sleeping window gives.
pub fn supervised_frame(id: u32) -> Option<Vec<u8>> {
    // PrintWindow waits for the program behind the window, which may hang: the thread is left alone then.
    let (done, picture) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = done.send(frame(id));
    });
    picture.recv_timeout(Duration::from_secs(5)).ok().flatten()
}

/// Windows enlarges the window of a program that does not know this screen's scale. Its picture then has
/// another size than the window on the screen, and a point in it is another point there.
fn stretched(window: HWND) -> bool {
    let (mut x, mut y) = (0u32, 0u32);
    // SAFETY: plain questions about a window and its screen; the numbers live through the call.
    let (own, screen) = unsafe { (GetDpiForWindow(window), GetDpiForMonitor(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), MDT_EFFECTIVE_DPI, &mut x, &mut y)) };
    screen.is_err() || own != x
}

fn frame(id: u32) -> Option<Vec<u8>> {
    // SAFETY: a plain question about a window.
    if id == 0 || !screen_granted() || unsafe { IsHungAppWindow(hwnd(id)) }.as_bool() || stretched(hwnd(id)) {
        return None;
    }
    let win = info(hwnd(id)).filter(|w| w.sharing != 0)?;
    let (w, h) = (win.width as i32, win.height as i32);
    if !(1..=16_384).contains(&w) || !(1..=16_384).contains(&h) {
        return None;
    }
    let mut rgba = vec![0u8; w as usize * h as usize * 4];
    const RENDER_FULL_CONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);
    // SAFETY: every object made here is freed here; the bits belong to the bitmap and are copied before.
    let drawn = unsafe {
        let screen = GetDC(None);
        let dc: HDC = CreateCompatibleDC(Some(screen));
        let head = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let mut ok = false;
        if let Ok(bitmap) = CreateDIBSection(Some(screen), &head, DIB_RGB_COLORS, &mut bits, None, 0) {
            let before = SelectObject(dc, bitmap.into());
            ok = PrintWindow(hwnd(id), dc, RENDER_FULL_CONTENT).as_bool() && !bits.is_null();
            let _ = GdiFlush();
            if ok {
                std::ptr::copy_nonoverlapping(bits.cast::<u8>(), rgba.as_mut_ptr(), rgba.len());
            }
            SelectObject(dc, before);
            let _ = DeleteObject(bitmap.into());
        }
        let _ = DeleteDC(dc);
        ReleaseDC(None, screen);
        ok
    };
    // Windows gives blue first and no meaning to the fourth byte.
    for p in rgba.chunks_exact_mut(4) {
        p.swap(0, 2);
        p[3] = 255;
    }
    (drawn && info(hwnd(id)).as_ref() == Some(&win)).then(|| super::encode_window(&rgba, w as u32, h as u32)).flatten()
}

pub fn screenshot_window(app: &str) -> Result<(Vec<u8>, WindowInfo), String> {
    let win = target_window(app)?;
    let png = supervised_frame(win.id).ok_or("the window cannot be captured")?;
    Ok((png, win))
}

// ── pointer and keys ────────────────────────────────────────────────────────

pub(crate) fn screens() -> Vec<ScreenRect> {
    unsafe extern "system" fn each(_: HMONITOR, _: HDC, r: *mut RECT, out: LPARAM) -> BOOL {
        // SAFETY: Windows gives a valid rectangle; the vector below is alive during the call.
        unsafe { (*(out.0 as *mut Vec<RECT>)).push(*r) };
        true.into()
    }
    let mut out: Vec<RECT> = Vec::new();
    // SAFETY: `each` runs only during this call.
    let _ = unsafe { EnumDisplayMonitors(None, None, Some(each), LPARAM(&mut out as *mut _ as isize)) };
    out.iter().map(|r| (f64::from(r.left), f64::from(r.top), f64::from(r.right - r.left), f64::from(r.bottom - r.top))).collect()
}

pub fn window_point(app: &str, captured: Option<u32>, size: Option<(f64, f64)>, x: f64, y: f64) -> Result<(f64, f64), String> {
    let windows = list_windows();
    let win = pick_window(&windows, &pids_of(app)).ok_or_else(|| format!("no visible window of {app} to capture"))?;
    if size.is_some_and(|expected| expected != (win.width, win.height)) {
        return Err("window resized since capture".into());
    }
    let (sx, sy) = authorize_point(&win, captured, &windows, &screens(), x, y)?;
    // Windows itself says who gets a click there; it knows shapes and click-through windows.
    // SAFETY: plain questions about a point and a window.
    let hit = unsafe { GetAncestor(WindowFromPoint(POINT { x: sx as i32, y: sy as i32 }), GA_ROOT) };
    if id_of(hit) != win.id {
        return Err(crate::computer_review::COVERED.into());
    }
    reachable(win.owner_pid)?;
    Ok((sx, sy))
}

/// Shift, ctrl, alt, both Windows keys and three mouse buttons are up.
fn nothing_held() -> Result<(), String> {
    // SAFETY: reads the state of a key.
    let down = [0x10, 0x11, 0x12, 0x5B, 0x5C, 0x01, 0x02, 0x04].into_iter().any(|vk| unsafe { GetAsyncKeyState(vk) } as u16 & 0x8000 != 0);
    if down { Err(HELD.into()) } else { Ok(()) }
}

/// The app in front can get input from this one, and the person holds nothing.
fn may_send() -> Result<(), String> {
    if !own_desktop() {
        return Err("the screen is locked or Windows asks something".into());
    }
    nothing_held()?;
    // SAFETY: no arguments.
    reachable(pid_of(unsafe { GetForegroundWindow() }) as i32)
}

/// All of it in one call, so nothing of the person's comes between a press and its release.
fn send(events: &[INPUT]) -> Result<(), String> {
    // SAFETY: a slice of whole INPUT values and their size.
    let sent = unsafe { SendInput(events, size_of::<INPUT>() as i32) };
    if sent as usize == events.len() {
        return Ok(());
    }
    for up in releases(&events[..(sent as usize).min(events.len())]) {
        // SAFETY: one whole INPUT value and its size.
        unsafe { SendInput(&[up], size_of::<INPUT>() as i32) };
    }
    Err("Windows did not take the input".into())
}

/// What went down and has not come up again, last one first.
fn releases(sent: &[INPUT]) -> Vec<INPUT> {
    let mut out: Vec<INPUT> = Vec::new();
    let mut up_already = Vec::new();
    for event in sent.iter().rev() {
        let mut up = *event;
        // SAFETY: the type says which part of the union is set.
        unsafe {
            if up.r#type == INPUT_KEYBOARD && !up.Anonymous.ki.dwFlags.contains(KEYEVENTF_KEYUP) {
                if let Some(at) = up_already.iter().position(|k| *k == (up.Anonymous.ki.wVk.0, up.Anonymous.ki.wScan)) {
                    up_already.swap_remove(at);
                    continue;
                }
                up.Anonymous.ki.dwFlags |= KEYEVENTF_KEYUP;
            } else if up.r#type == INPUT_KEYBOARD {
                up_already.push((up.Anonymous.ki.wVk.0, up.Anonymous.ki.wScan));
                continue;
            } else if up.r#type == INPUT_MOUSE && up.Anonymous.mi.dwFlags.contains(MOUSEEVENTF_LEFTDOWN) {
                up.Anonymous.mi.dwFlags = MOUSEEVENTF_LEFTUP;
            } else if up.r#type == INPUT_MOUSE && up.Anonymous.mi.dwFlags.contains(MOUSEEVENTF_RIGHTDOWN) {
                up.Anonymous.mi.dwFlags = MOUSEEVENTF_RIGHTUP;
            } else {
                continue;
            }
        }
        out.push(up);
    }
    out
}

fn mouse(flags: MOUSE_EVENT_FLAGS, amount: i32) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dwFlags: flags, mouseData: amount as u32, ..Default::default() } } }
}
fn keyboard(vk: u16, unit: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: unit, dwFlags: flags, ..Default::default() } } }
}

/// Here something else can come in between. Only the live test uses it; in the app it is nothing.
#[cfg(not(test))]
fn meanwhile() {}
#[cfg(test)]
use live::meanwhile;

fn point_at(x: f64, y: f64) -> Result<(), String> {
    let mut at = POINT::default();
    // SAFETY: `at` lives through the call.
    let there = unsafe { SetCursorPos(x as i32, y as i32).and_then(|()| GetCursorPos(&mut at)) }.is_ok();
    if there && (at.x, at.y) == (x as i32, y as i32) { Ok(()) } else { Err("the pointer did not reach the point".into()) }
}
fn is_at(x: f64, y: f64) -> bool {
    let mut at = POINT::default();
    // SAFETY: `at` lives through the call.
    unsafe { GetCursorPos(&mut at) }.is_ok() && (at.x, at.y) == (x as i32, y as i32)
}

pub fn click(_app: &str, x: f64, y: f64, kind: &str, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
    // SAFETY: reads a setting. With swapped buttons the right one is the main one.
    let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0;
    let (down, up) = if (kind == "right_click") != swapped { (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP) } else { (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP) };
    current()?;
    nothing_held()?;
    point_at(x, y)?;
    meanwhile();
    for _ in 0..if kind == "double_click" { 2 } else { 1 } {
        current()?;
        nothing_held()?;
        if !is_at(x, y) {
            return Err("the pointer was moved; the action was cancelled".into());
        }
        send(&[mouse(down, 0), mouse(up, 0)])?;
    }
    Ok(())
}

/// Where the keyboard is: the window in front and the element with the focus.
fn keyboard_place() -> Option<(u32, Focused)> {
    // SAFETY: no arguments; null when no window is in front.
    let front = id_of(unsafe { GetForegroundWindow() });
    Some((front, focused()?))
}

/// The keyboard is still there, for the next character. The window and the held keys are asked last, behind the slow answer.
fn still_at((front, was): &(u32, Focused)) -> Result<(), String> {
    use crate::computer_review::{MOVED, PASSWORD};
    // A locked screen also takes the focus from the field: it is named first.
    may_send()?;
    let now = focused().ok_or(MOVED)?;
    if now.password == Some(true) {
        return Err(PASSWORD.into());
    }
    // SAFETY: no arguments.
    if now.element != was.element || now.pid != was.pid || now.password != was.password || id_of(unsafe { GetForegroundWindow() }) != *front {
        return Err(MOVED.into());
    }
    nothing_held()
}

/// Every character has its own questions (`type_each`). Windows cannot be held meanwhile: the one that is
/// sent while the focus moves can still land in the next field.
pub fn type_text(_app: &str, text: &str, current: impl Fn() -> Result<(), String>, go: impl Fn() -> Result<(), String>) -> Result<(), String> {
    // All of it or nothing: a text with a character no key gives is not begun.
    if text.chars().any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r')) {
        return Err("the text has a character no key gives".into());
    }
    // Kept for the whole text, so that not every question starts it again.
    let _com = Com::start();
    super::type_each(text, keyboard_place, current, still_at, go, |c| {
        let events: Vec<INPUT> = match c {
            "\t" => vec![keyboard(0x09, 0, KEYBD_EVENT_FLAGS(0)), keyboard(0x09, 0, KEYEVENTF_KEYUP)],
            "\n" | "\r" | "\r\n" => vec![keyboard(0x0D, 0, KEYBD_EVENT_FLAGS(0)), keyboard(0x0D, 0, KEYEVENTF_KEYUP)],
            // The character itself, whatever keyboard layout is active, both halves of a pair in one call.
            _ => c.encode_utf16().flat_map(|unit| [keyboard(0, unit, KEYEVENTF_UNICODE), keyboard(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)]).collect(),
        };
        send(&events)?;
        // Time for the app to take it, and to move the keyboard if it does that.
        std::thread::sleep(Duration::from_millis(if c.chars().any(char::is_control) { 60 } else { 12 }));
        meanwhile();
        Ok(())
    })
}

pub fn key(_app: &str, press: &Press, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
    meanwhile();
    current()?;
    may_send()?;
    // A thread keeps the state it saw first, so a new one asks. SAFETY: reads the state of a key.
    let caps = || std::thread::spawn(|| unsafe { GetKeyState(0x14) } & 1 != 0).join().unwrap_or(true);
    if press.held.iter().all(|vk| *vk == 0x10) && caps() {
        return Err("Caps Lock is on; nothing was sent".into());
    }
    let extra = if press.extended { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) };
    let mut events: Vec<INPUT> = press.held.iter().map(|vk| keyboard(*vk, 0, KEYBD_EVENT_FLAGS(0))).collect();
    events.extend([keyboard(press.vk, 0, extra), keyboard(press.vk, 0, extra | KEYEVENTF_KEYUP)]);
    events.extend(press.held.iter().rev().map(|vk| keyboard(*vk, 0, KEYEVENTF_KEYUP)));
    send(&events)
}

/// Where Windows sends the wheel. 2: to what is under the pointer.
fn wheel_route() -> Option<u32> {
    let mut route = 0u32;
    // SAFETY: this setting is one number.
    unsafe { SystemParametersInfoW(SPI_GETMOUSEWHEELROUTING, 0, Some((&mut route as *mut u32).cast()), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) }.is_ok().then_some(route)
}

/// Windows counts in notches of 120; 100 pixels of an approved scroll are one.
pub fn scroll(_app: &str, x: f64, y: f64, dx: i32, dy: i32, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
    // With another setting the wheel goes to whatever has the keyboard.
    if wheel_route() != Some(2) {
        return Err(NO_WHEEL.into());
    }
    nothing_held()?;
    point_at(x, y)?;
    meanwhile();
    current()?;
    nothing_held()?;
    if !is_at(x, y) {
        return Err("the pointer was moved; the action was cancelled".into());
    }
    let events: Vec<INPUT> = [(MOUSEEVENTF_WHEEL, -dy), (MOUSEEVENTF_HWHEEL, dx)].into_iter().filter(|(_, by)| *by != 0).map(|(flag, by)| mouse(flag, by * 6 / 5)).collect();
    if events.is_empty() { Ok(()) } else { send(&events) }
}

// ── keyboard layout ─────────────────────────────────────────────────────────

/// The keyboard Windows has active for text services (the newer kind of input method, Vietnamese Telex for
/// one): what kind it is, and its layout. None when the system does not answer.
fn active_keyboard() -> Option<(u32, usize)> {
    // The object answers only in a thread with an apartment of its own.
    std::thread::spawn(|| {
        // SAFETY: paired with the end below when it succeeded; nothing made with it outlives the question.
        let com = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        let mut active = TF_INPUTPROCESSORPROFILE::default();
        // SAFETY: COM is started on this thread and the answer lives through the call.
        let asked = unsafe {
            CoCreateInstance::<_, ITfInputProcessorProfiles>(&CLSID_TF_InputProcessorProfiles, None, CLSCTX_INPROC_SERVER)
                .and_then(|p| p.cast::<ITfInputProcessorProfileMgr>())
                .and_then(|p| p.GetActiveProfile(&GUID_TFCAT_TIP_KEYBOARD, &mut active))
        };
        if com {
            // SAFETY: the matching start succeeded on this thread.
            unsafe { CoUninitialize() };
        }
        asked.is_ok().then_some((active.dwProfileType, active.hkl.0 as usize))
    })
    .join()
    .unwrap_or(None)
}

/// The keys of `layout` write their characters themselves. ImmIsIME does not tell: since Windows Vista it
/// says yes to every layout. So: no text service is active, and no older input method stands behind the
/// layout (`file`, or a handle that begins with E). Where the active keyboard is not the one of the window in
/// front, or not known, a language that is written with an input method counts as one.
fn writes_itself(layout: usize, file: bool, active: Option<(u32, usize)>) -> bool {
    // Chinese, Japanese, Korean, Vietnamese, Yi, Amharic and Tigrinya.
    let composed = matches!(layout & 0x3FF, 0x04 | 0x11 | 0x12 | 0x2A | 0x78 | 0x5E | 0x73);
    let same = match active {
        Some((TF_PROFILETYPE_KEYBOARDLAYOUT, of)) => of as u32 == layout as u32,
        Some(_) => return false,
        None => false,
    };
    layout != 0 && !file && (layout >> 28) & 0xF != 0xE && (same || !composed)
}

/// The layout of the window in front; None when an input method is on top of it.
fn layout() -> Option<HKL> {
    // SAFETY: plain questions; the thread is the one of the window in front.
    unsafe {
        let layout = GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), None));
        writes_itself(layout.0 as usize, ImmGetIMEFileNameW(layout, None) != 0, active_keyboard()).then_some(layout)
    }
}
pub fn plain_layout() -> bool {
    layout().is_some()
}

/// The key that gives `c` with no modifier in the layout that is active now.
pub fn key_for(c: char) -> Option<u16> {
    key_in(layout()?, c)
}
fn key_in(layout: HKL, c: char) -> Option<u16> {
    let mut units = [0u16; 2];
    let [unit] = c.encode_utf16(&mut units) else { return None };
    // SAFETY: a character and a layout.
    let found = unsafe { VkKeyScanExW(*unit, layout) };
    // A dead key writes nothing by itself and changes the next letter.
    if unsafe { MapVirtualKeyExW(found as u32 & 0xFF, MAPVK_VK_TO_CHAR, Some(layout)) } & 0x8000_0000 != 0 {
        return None;
    }
    // The high byte names the modifiers it needs; -1 is no key at all.
    (found >> 8 == 0).then_some(found as u16 & 0xFF)
}

#[cfg(test)]
#[cfg_attr(not(live_test), allow(dead_code, unused_imports))]
#[path = "computer_windows/live.rs"]
mod live;

#[cfg(test)]
mod tests {
    use super::*;
    use windows::core::w;
    use windows::Win32::UI::Input::KeyboardAndMouse::{LoadKeyboardLayoutW, KLF_NOTELLSHELL};

    fn kind(i: &INPUT) -> (u16, bool) {
        // SAFETY: only keyboard events are asked.
        unsafe { (i.Anonymous.ki.wVk.0, i.Anonymous.ki.dwFlags.contains(KEYEVENTF_KEYUP)) }
    }

    #[test]
    fn half_a_key_combination_is_let_go_in_reverse() {
        let down = |vk| keyboard(vk, 0, KEYBD_EVENT_FLAGS(0));
        let sent = [down(0x11), down(0x10), down(0x53)];
        assert_eq!(releases(&sent).iter().map(kind).collect::<Vec<_>>(), [(0x53, true), (0x10, true), (0x11, true)]);
        assert!(releases(&[]).is_empty());
        let sent = [down(0x11), down(0x53), keyboard(0x53, 0, KEYEVENTF_KEYUP)];
        assert_eq!(releases(&sent).iter().map(kind).collect::<Vec<_>>(), [(0x11, true)], "what came up stays as it is");
    }

    #[test]
    fn half_a_click_lets_the_same_button_go() {
        for (down, up) in [(MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP), (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)] {
            let out = releases(&[mouse(down, 0)]);
            // SAFETY: a mouse event.
            assert!(out.len() == 1 && unsafe { out[0].Anonymous.mi.dwFlags } == up);
        }
        assert!(releases(&[mouse(MOUSEEVENTF_WHEEL, 120)]).is_empty());
    }

    #[test]
    fn a_window_id_names_the_same_window_again() {
        for id in [1u32, 0x0001_0a2c, 0xFFFF_FFFE] {
            assert_eq!(id_of(hwnd(id)), id);
        }
    }

    #[test]
    fn this_process_has_a_name_and_takes_its_own_input() {
        let me = std::process::id();
        let (id, name) = app_of(me).unwrap();
        assert!(!id.is_empty() && !name.is_empty());
        assert!(reachable(me as i32).is_ok());
        assert!(reachable(0).is_err(), "a process Windows does not open");
        assert!(app_of(0).is_none());
    }

    #[test]
    fn a_window_that_does_not_exist_gives_nothing() {
        assert!(info(hwnd(0)).is_none() && supervised_frame(0).is_none() && window_title(0).is_empty());
        assert!(stretched(hwnd(0)), "unknown is no");
    }

    #[test]
    fn a_layout_writes_itself_when_no_input_method_is_active() {
        const TEXT_SERVICE: u32 = windows::Win32::UI::TextServices::TF_PROFILETYPE_INPUTPROCESSOR;
        let (english, turkish, japanese) = (0x0409_0409, 0x041F_041F, 0x0411_0411);
        let keyboard = |of| Some((TF_PROFILETYPE_KEYBOARDLAYOUT, of));
        for layout in [english, turkish] {
            assert!(writes_itself(layout, false, keyboard(layout)) && writes_itself(layout, false, None), "{layout:x}");
            assert!(writes_itself(layout, false, keyboard(japanese)), "another window has another keyboard");
            assert!(!writes_itself(layout, false, Some((TEXT_SERVICE, 0))), "a text service on top of it");
            assert!(!writes_itself(layout, true, keyboard(layout)), "an older input method behind it");
        }
        assert!(writes_itself(japanese, false, keyboard(japanese)));
        assert!(!writes_itself(japanese, false, None) && !writes_itself(japanese, false, keyboard(english)), "not known for this window");
        assert!(!writes_itself(0xE001_0411, false, keyboard(0xE001_0411)) && !writes_itself(0, false, None));
        // The upper half of a handle can be all ones on 64-bit Windows.
        assert!(writes_itself(0xFFFF_FFFF_F002_0409, false, keyboard(0xF002_0409)));
        assert!(writes_itself(0xFFFF_FFFF_F002_0411, false, keyboard(0xF002_0411)));
    }

    #[test]
    fn a_key_is_named_only_when_it_writes_the_character_alone() {
        // SAFETY: names of layouts that come with Windows.
        let (plain, dead) = unsafe { (LoadKeyboardLayoutW(w!("00000409"), KLF_NOTELLSHELL).unwrap(), LoadKeyboardLayoutW(w!("00020409"), KLF_NOTELLSHELL).unwrap()) };
        assert_eq!(key_in(plain, 'a'), Some(0x41));
        assert_eq!(key_in(plain, 'A'), None, "it needs Shift");
        assert_eq!(key_in(plain, '\u{4e2d}'), None, "no key at all");
        assert_eq!(key_in(plain, '\''), Some(0xDE));
        assert_eq!(key_in(dead, '\''), None, "it waits for the next letter there");
    }
}
