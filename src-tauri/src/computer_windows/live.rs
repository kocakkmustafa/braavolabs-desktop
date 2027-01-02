//! The Windows driver in real windows, by the way every approved step takes (`native_action`): the checks
//! of the window, the field and the session stand between the test and the input, as for a person.
//! Ignored in a plain `cargo test`: the Windows job starts it (scripts/windows-live-test.sh). Only for a
//! machine nobody works at: it types, clicks, moves the pointer and uses the clipboard.

use super::*;
use crate::computer::EffectPermit;
use crate::computer_review::{self, CHANGED, COVERED, MOVED, PART_SENT, PASSWORD};
use crate::{native_action, ComputerOut, ComputerState, Started};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering::SeqCst};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use windows::core::{w, HSTRING};
use windows::Win32::Foundation::{COLORREF, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{BeginPaint, ClientToScreen, CreateSolidBrush, EndPaint, FillRect, GetSysColorBrush, InvalidateRect, RedrawWindow, COLOR_WINDOW, PAINTSTRUCT, RDW_INVALIDATE, RDW_UPDATENOW};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows::Win32::UI::WindowsAndMessaging::*;

// ── the two windows, each a program of its own ──────────────────────────────

/// Says to this test program which window it is to show: "form" or "cover".
const ROLE: &str = "BRAAVO_LIVE_WINDOW";
/// The text field, the password field and another text field. Both windows have all three.
const TEXT: i32 = 101;
const HIDDEN: i32 = 102;
const OTHER: i32 = 103;
/// Empty places of the form, from its corner: no field is there, and the cover lies over both.
const HERE: (i64, i64) = (300, 250);
const BESIDE: (i64, i64) = (380, 270);
/// The coloured square of the form, in its client area.
const COLOUR: [u8; 3] = [200, 100, 0];
const SQUARE: RECT = RECT { left: 20, top: 110, right: 60, bottom: 150 };

/// What the test asks of the form, which as the window in front may hand the front on.
#[derive(Clone, Copy)]
#[repr(usize)]
enum Ask {
    CoverInFront,
    /// Above everything, while the form keeps the keyboard.
    CoverOnTop,
    CoverAway,
    ToText,
    ToHidden,
    ToOther,
    /// From now on the text field gives the keyboard to the other one by itself, after `FIRST`.
    PassesOn,
    /// The next Enter in the form opens a second window of the same app, with the keyboard.
    OpensOne,
    Clear,
    OtherPicture,
    NoCaptures,
    Captures,
}

/// Left, right and double clicks, the wheel down and across, and where the last click was on the screen.
static SEEN: [AtomicI32; 7] = [const { AtomicI32::new(0) }; 7];
static COVER: AtomicBool = AtomicBool::new(false);
static CHANGED_PICTURE: AtomicBool = AtomicBool::new(false);
static PASSES_ON: AtomicBool = AtomicBool::new(false);
static OPENS_ONE: AtomicBool = AtomicBool::new(false);
/// The second window of the form, 0 when there is none.
static SECOND: AtomicU32 = AtomicU32::new(0);

fn field(window: HWND, id: i32) -> HWND {
    // SAFETY: a plain question about a window.
    unsafe { GetDlgItem(Some(window), id) }.unwrap_or_default()
}

/// The title says all that arrived: the text, how much is in the other two fields and the second window, and
/// the pointer.
fn tell(window: HWND) {
    let inside = |id| window_title(id_of(field(window, id)));
    let seen = SEEN.each_ref().map(|n| n.load(SeqCst));
    let second = match SECOND.load(SeqCst) { 0 => 0, id => window_title(id).len() };
    let name = if COVER.load(SeqCst) { "cover" } else { "live" };
    // SAFETY: the text lives through the call.
    let _ = unsafe { SetWindowTextW(window, &HSTRING::from(format!("{name}:{}|{}|{seen:?}", inside(TEXT), inside(HIDDEN).len() + inside(OTHER).len() + second))) };
}

fn obey(window: HWND, ask: usize, cover: HWND) {
    use Ask::*;
    let over = |above, flags| unsafe { SetWindowPos(cover, Some(above), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | flags) };
    let Some(ask) = [CoverInFront, CoverOnTop, CoverAway, ToText, ToHidden, ToOther, PassesOn, OpensOne, Clear, OtherPicture, NoCaptures, Captures].into_iter().find(|a| *a as usize == ask) else { return };
    // SAFETY: plain calls on windows of the test, in the thread that made the form.
    let _ = unsafe {
        match ask {
            CoverInFront => over(HWND_TOP, SWP_SHOWWINDOW).map(|()| _ = SetForegroundWindow(cover)),
            CoverOnTop => over(HWND_TOPMOST, SWP_SHOWWINDOW | SWP_NOACTIVATE),
            CoverAway => over(HWND_NOTOPMOST, SWP_HIDEWINDOW | SWP_NOACTIVATE),
            ToText => SetFocus(Some(field(window, TEXT))).map(|_| ()),
            ToHidden => SetFocus(Some(field(window, HIDDEN))).map(|_| ()),
            ToOther => SetFocus(Some(field(window, OTHER))).map(|_| ()),
            PassesOn => {
                PASSES_ON.store(true, SeqCst);
                Ok(())
            }
            OpensOne => {
                OPENS_ONE.store(true, SeqCst);
                Ok(())
            }
            Clear => {
                PASSES_ON.store(false, SeqCst);
                OPENS_ONE.store(false, SeqCst);
                if let id @ 1.. = SECOND.swap(0, SeqCst) {
                    let _ = DestroyWindow(hwnd(id)); // the form, its owner, is in front again
                }
                SEEN.iter().for_each(|n| n.store(0, SeqCst));
                CHANGED_PICTURE.store(false, SeqCst);
                let _ = InvalidateRect(Some(window), None, true);
                [OTHER, HIDDEN, TEXT].into_iter().try_for_each(|id| SetWindowTextW(field(window, id), w!("")))
            }
            OtherPicture => {
                CHANGED_PICTURE.store(true, SeqCst);
                RedrawWindow(Some(window), None, None, RDW_INVALIDATE | RDW_UPDATENOW).ok()
            }
            NoCaptures => SetWindowDisplayAffinity(window, WDA_MONITOR),
            Captures => SetWindowDisplayAffinity(window, WDA_NONE),
        }
    };
    tell(window);
}

fn square(dc: HDC) {
    let [red, green, blue] = if CHANGED_PICTURE.load(SeqCst) { [0, 100, 200] } else { COLOUR };
    // SAFETY: the brush is made and freed here.
    unsafe {
        let brush = CreateSolidBrush(COLORREF(u32::from_le_bytes([red, green, blue, 0])));
        FillRect(dc, &SQUARE, brush);
        let _ = DeleteObject(brush.into());
    }
}

unsafe extern "system" fn on_message(window: HWND, message: u32, a: WPARAM, b: LPARAM) -> LRESULT {
    let (low, high) = (i32::from(b.0 as u16 as i16), i32::from((b.0 >> 16) as u16 as i16));
    let count = |which: usize, by: i32| {
        SEEN[which].fetch_add(by, SeqCst);
        tell(window);
    };
    let clicked = |which: usize| {
        let mut at = POINT { x: low, y: high };
        // SAFETY: `at` lives through the call.
        let _ = unsafe { ClientToScreen(window, &mut at) };
        SEEN[5].store(at.x, SeqCst);
        SEEN[6].store(at.y, SeqCst);
        count(which, 1);
    };
    match message {
        WM_LBUTTONDOWN => clicked(0),
        WM_RBUTTONDOWN => clicked(1),
        WM_LBUTTONDBLCLK => clicked(2),
        WM_MOUSEWHEEL => count(3, i32::from((a.0 >> 16) as u16 as i16)),
        WM_MOUSEHWHEEL => count(4, i32::from((a.0 >> 16) as u16 as i16)),
        WM_COMMAND if (a.0 >> 16) as u32 == EN_CHANGE => {
            if PASSES_ON.load(SeqCst) && window_title(id_of(field(window, TEXT))) == FIRST {
                // SAFETY: a field of this window. Before the title says what arrived.
                let _ = unsafe { SetFocus(Some(field(window, OTHER))) };
            }
            tell(window);
        }
        // What Enter sends in a window with fields.
        WM_COMMAND if a.0 == 1 && OPENS_ONE.swap(false, SeqCst) => {
            // SAFETY: a text field that is a window itself, of this thread; the form owns it.
            unsafe {
                let second = CreateWindowExW(WINDOW_EX_STYLE(0), w!("EDIT"), w!(""), WS_OVERLAPPEDWINDOW | WS_VISIBLE, 200, 160, 300, 120, Some(window), None, None, None).unwrap();
                SECOND.store(id_of(second), SeqCst);
                let _ = SetForegroundWindow(second);
                let _ = SetFocus(Some(second));
            }
            tell(window);
        }
        WM_ACTIVATE if a.0 & 0xFFFF != 0 => {
            // SAFETY: a field of this window.
            let _ = unsafe { SetFocus(Some(field(window, TEXT))) };
        }
        WM_APP => obey(window, a.0, HWND(b.0 as *mut _)),
        WM_PAINT => {
            let mut paint = PAINTSTRUCT::default();
            // SAFETY: begun and ended here; the brush is freed after its use.
            unsafe {
                square(BeginPaint(window, &mut paint));
                let _ = EndPaint(window, &paint);
            }
        }
        WM_PRINTCLIENT => square(HDC(a.0 as *mut _)),
        // The test is gone.
        WM_TIMER | WM_DESTROY => std::process::exit(0),
        // SAFETY: the message as it came.
        _ => return unsafe { DefWindowProcW(window, message, a, b) },
    }
    LRESULT(0)
}

/// Not a test: the program behind the two windows, which the test below starts as `form` and as `cover`.
#[test]
#[ignore = "a window of the test below"]
fn a_window_of_the_test() {
    let Ok(role) = std::env::var(ROLE) else { return };
    let cover = role == "cover";
    COVER.store(cover, SeqCst);
    // The cover lies over the middle of the form.
    let (x, y, width, height, shown) = if cover { (300, 220, 400, 250, WINDOW_STYLE(0)) } else { (100, 80, 560, 340, WS_VISIBLE) };
    // SAFETY: windows of this thread, and its own message loop.
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let class = WNDCLASSW { style: CS_DBLCLKS, lpfnWndProc: Some(on_message), hbrBackground: GetSysColorBrush(COLOR_WINDOW), lpszClassName: w!("BraavoLive"), ..Default::default() };
        assert_ne!(RegisterClassW(&class), 0);
        let window = CreateWindowExW(WINDOW_EX_STYLE(0), w!("BraavoLive"), w!("starts"), WS_OVERLAPPEDWINDOW | shown, x, y, width, height, None, None, None, None).unwrap();
        for (id, top, hidden) in [(TEXT, 20, 0), (HIDDEN, 50, ES_PASSWORD), (OTHER, 80, 0)] {
            let style = WS_CHILD | WS_VISIBLE | WS_BORDER | WS_TABSTOP | WINDOW_STYLE((ES_AUTOHSCROLL | hidden) as u32);
            CreateWindowExW(WINDOW_EX_STYLE(0), w!("EDIT"), w!(""), style, 20, top, 320, 24, Some(window), Some(HMENU(id as usize as *mut _)), None, None).unwrap();
        }
        SetTimer(Some(window), 1, 300_000, None);
        let _ = SetFocus(Some(field(window, TEXT)));
        tell(window);
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {
            if !IsDialogMessageW(window, &message).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }
}

// ── between the last look and the input ─────────────────────────────────────

type Event = Box<dyn FnOnce() + Send>;
/// What happens, and at which call.
static BETWEEN: Mutex<Option<(usize, Event)>> = Mutex::new(None);

/// The driver calls it where the person or another program can come in between: after the pointer moved,
/// before a key, and after each character of a text.
pub(super) fn meanwhile() {
    let event = {
        let mut next = BETWEEN.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((calls, _)) = next.as_mut() {
            *calls -= 1;
        }
        next.take_if(|(calls, _)| *calls == 0)
    };
    if let Some((_, event)) = event {
        event();
    }
}

// ── the test ────────────────────────────────────────────────────────────────

struct Shown(Child, HWND);
impl Drop for Shown {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
// SAFETY: a window handle is a number that every thread may use.
unsafe impl Send for Shown {}

/// A file that is there only while the test runs. One that exists already is the person's: nothing is done then.
struct Policy(std::path::PathBuf);
impl Drop for Policy {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Says where the test is: a red job names the last step (scripts/windows-live-test.sh).
fn step(name: &str) {
    println!("live step: {name}");
}

/// Waits for what another process does, ten seconds at most.
fn until<T>(what: &str, mut ask: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(found) = ask() {
            return found;
        }
        assert!(Instant::now() < end, "not in time: {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn show(folder: &std::path::Path, role: &str) -> Shown {
    // A copy, so that each window is another app: an app is known by the path of its program.
    let program = folder.join(format!("live-{role}.exe"));
    std::fs::copy(std::env::current_exe().unwrap(), &program).unwrap();
    let child = Command::new(&program)
        .args(["--exact", "--ignored", "--nocapture", "computer::host::live::a_window_of_the_test"])
        .env(ROLE, role)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id();
    let mut shown = Shown(child, HWND::default());
    let name = if role == "form" { "live:" } else { "cover:" };
    shown.1 = until("the window", || top_windows().into_iter().find(|w| pid_of(*w) == pid && window_title(id_of(*w)).starts_with(name)));
    shown
}

fn raw(events: &[INPUT]) {
    // SAFETY: whole INPUT values and their size.
    assert_eq!(unsafe { SendInput(events, size_of::<INPUT>() as i32) } as usize, events.len());
}

/// Where Windows sends the wheel: 2 to the window under the pointer, 0 to the one with the keyboard.
/// What was set before comes back with the end of the test.
struct Wheel(u32);
impl Wheel {
    fn set(to: u32) -> bool {
        // SAFETY: the number itself stands in the place of the pointer. Only until the person signs out.
        let _ = unsafe { SystemParametersInfoW(SPI_SETMOUSEWHEELROUTING, 0, Some(to as usize as *mut _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) };
        wheel_route() == Some(to)
    }
}
impl Drop for Wheel {
    fn drop(&mut self) {
        Wheel::set(self.0);
    }
}

const NOTHING: &str = "|0|[0, 0, 0, 0, 0, 0, 0]";
const WAYS: [&str; 4] = ["type", "key", "click", "scroll"];
/// A text, and what of it has arrived when something comes in between.
const LONG: &str = "abcdefghijklmnopqrstuvwxyz";
const FIRST: &str = "abcde";

struct Live {
    app: AppHandle,
    id: String,
    form: HWND,
    cover: HWND,
}

impl Live {
    fn state(&self) -> ComputerState {
        self.app.state::<ComputerState>().inner().clone()
    }
    fn title(&self) -> String {
        window_title(id_of(self.form))
    }
    fn says(&self, what: &str) {
        let (end, want) = (Instant::now() + Duration::from_secs(10), format!("live:{what}"));
        while self.title() != want {
            assert!(Instant::now() < end, "the window says {:?}, not {want:?}", self.title());
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    /// The cover got nothing, and the form only what it says. Given time: an input can be on its way.
    fn only(&self, what: &str, way: &str) {
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(self.title(), format!("live:{what}"), "{way}");
        assert_eq!(window_title(id_of(self.cover)), format!("cover:{NOTHING}"), "{way}");
    }
    fn ask(&self, ask: Ask) {
        let mut answer = 0;
        // SAFETY: a message of the test to its own window, which answers at once.
        let sent = unsafe { SendMessageTimeoutW(self.form, WM_APP, WPARAM(ask as usize), LPARAM(self.cover.0 as isize), SMTO_ABORTIFHUNG, 5_000, Some(&mut answer)) };
        assert_ne!(sent.0, 0, "the form does not answer");
    }
    fn in_front(&self, window: HWND) -> bool {
        // SAFETY: no arguments.
        unsafe { GetForegroundWindow() == window }
    }
    /// As at the beginning: the form in front, its text field with the keyboard, everything empty.
    fn again(&self) {
        *BETWEEN.lock().unwrap() = None;
        self.ask(Ask::CoverAway);
        assert!(bring_forward(&self.id), "the form comes to the front");
        self.ask(Ask::Clear);
        self.ask(Ask::ToText);
        until("the text field", || (focused_secure() == Some(false)).then_some(()));
        self.says(NOTHING);
    }
    fn session(&self) -> String {
        let state = self.state();
        state.retire();
        let generation = state.0.lock().unwrap().generation.to_string();
        state.start(&generation).unwrap().control_id
    }
    fn native(&self, session: &str, permit: Option<EffectPermit>, op: &str, at: Option<(i64, i64)>, value: Option<String>) -> Result<ComputerOut, String> {
        let seen = op == "screenshot" || permit.is_some();
        native_action(&self.app, self.id.clone(), session.into(), None, seen, false, permit, Started::default(), &Default::default(), op.into(), at.map(|p| p.0), at.map(|p| p.1), value)
    }
    /// A picture of the form as the person gets it. The session keeps it for the click that follows.
    fn look(&self, session: &str) -> Result<ComputerOut, String> {
        let out = self.native(session, None, "screenshot", None, None);
        self.state().finish_action(session, true, out)
    }
    /// One step as the phone approves it: in the window and the field, or on the picture, of this moment.
    fn signed(&self, op: &str, value: &str) -> Result<(), String> {
        let (session, app) = (self.session(), &self.id);
        let (mut value, mut picture, mut place, mut at) = (value.to_string(), None, None, None);
        if op == "click" {
            value = self.look(&session)?.revision.expect("a picture").to_string();
            picture = self.state().in_session(&session, |s| s.preview.as_ref().unwrap().picture.as_ref().map(|p| p.sha256.clone()))?;
            at = Some(HERE);
        } else {
            place = Some(computer_review::place(app, op)?);
            at = at.or((op == "scroll").then_some(HERE));
        }
        let permit = EffectPermit {
            effect_id: "effect".into(), approval_id: "approval".into(), action_hash: "hash".into(), control_id: session.clone(), app: app.clone(), op: op.into(), x: at.map(|p| p.0), y: at.map(|p| p.1),
            value_digest: crate::computer::value_digest(Some(&value)), png_sha256: picture, place, background: false, expires: Instant::now() + Duration::from_secs(50), expires_wall_ms: crate::computer_dispatch::wall_ms() + 50_000,
        };
        self.native(&session, Some(permit), op, at, Some(value)).map(|_| ())
    }
    /// One step of each kind, for everything that can come in between.
    fn way(&self, way: &str) -> Result<(), String> {
        self.signed(way, match way { "type" => LONG, "key" => "x", _ => "0,100" })
    }
    /// A step the person says yes to at the computer: no field is noted for it.
    fn local(&self, op: &str, at: Option<(i64, i64)>, value: Option<&str>) -> Result<(), String> {
        let session = self.session();
        self.look(&session)?;
        self.native(&session, None, op, at, value.map(String::from)).map(|_| ())
    }
    /// `event` happens in the next step of this kind, before the last look of the driver; in a text after
    /// `FIRST` has arrived.
    fn between(&self, way: &str, event: impl FnOnce(Live) + Send + 'static) {
        struct Carried(Live);
        // SAFETY: two window handles and a handle of the app; every thread may use them.
        unsafe impl Send for Carried {}
        let me = Carried(Live { app: self.app.clone(), id: self.id.clone(), form: self.form, cover: self.cover });
        let typed = way == "type";
        let calls = if typed { FIRST.len() } else { 1 };
        *BETWEEN.lock().unwrap() = Some((calls, Box::new(move || {
            let me = me;
            if typed {
                me.0.says(&format!("{FIRST}{NOTHING}"));
            }
            event(me.0);
        })));
    }
    fn came_between(&self) -> bool {
        BETWEEN.lock().unwrap().is_none()
    }
}

/// What the desktop of this machine is like, for a run that finds none to work on.
fn desktop() {
    let front = frontmost().map(|(_, name)| name);
    println!("live desktop: open to input {}, screens {:?}, {} windows, in front {front:?}", own_desktop(), screens(), list_windows().len());
    assert!(own_desktop() && !screens().is_empty(), "this machine has no desktop that takes input");
}

/// Only the script builds the test itself (src-tauri/build.rs). Everything else here is compiled always.
#[cfg(not(live_test))]
#[test]
#[ignore = "types and clicks on this computer: scripts/windows-live-test.sh"]
fn the_driver_works_in_a_real_window() {
    panic!("start scripts/windows-live-test.sh");
}

#[cfg(live_test)]
#[test]
#[ignore = "types and clicks on this computer: scripts/windows-live-test.sh"]
fn the_driver_works_in_a_real_window() {
    step("the desktop");
    desktop();
    let app = tauri::Builder::default()
        .any_thread()
        .manage(ComputerState::default())
        .manage(crate::trial::TrialState::default())
        .manage(crate::computer_external::ExternalState::default())
        .manage(crate::computer_executor::ExecutorState::default())
        .build(tauri::generate_context!())
        .unwrap();

    step("the windows");
    let folder = tempfile::tempdir().unwrap();
    let (form, cover) = (show(folder.path(), "form"), show(folder.path(), "cover"));
    let id = app_of(form.0.id()).unwrap().0;
    let live = Live { app: app.handle().clone(), id: id.clone(), form: form.1, cover: cover.1 };
    assert!(running_apps().iter().any(|(app, _)| *app == id));
    if !bring_forward(&id) {
        // Another program of this machine has the front and Windows lets nobody take it: as a person, by a press.
        println!("live desktop: the form needed a press to come to the front");
        let _ = point_at(150.0, 90.0);
        raw(&[mouse(MOUSEEVENTF_LEFTDOWN, 0), mouse(MOUSEEVENTF_LEFTUP, 0)]);
    }
    until("the form in front", || live.in_front(form.1).then_some(()));
    let held = focused().map(|f| (f.role, f.label, f.password, f.window));
    println!("live desktop: in front {:?}, the keyboard is in {held:?}", frontmost().map(|(_, name)| name));
    // SAFETY: plain questions about the window in front.
    let layout = unsafe { GetKeyboardLayout(GetWindowThreadProcessId(form.1, None)) };
    println!("live desktop: layout {:x}, active keyboard {:x?}", layout.0 as usize, active_keyboard());
    assert!(plain_layout(), "a keyboard without an input method");

    step("an app the person has not allowed");
    let policy = crate::computer_policy_path(&live.app).unwrap();
    assert!(!policy.exists(), "this computer has a list of allowed apps: the test is not for it");
    assert_eq!(live.local("type", None, Some("a")), Err("app no longer allowed".into()));
    live.only(NOTHING, "not allowed");
    std::fs::create_dir_all(policy.parent().unwrap()).unwrap();
    std::fs::write(&policy, serde_json::json!({ "allowApps": [id] }).to_string()).unwrap();
    let _policy = Policy(policy);

    step("the picture");
    live.again();
    let session = live.session();
    let out = live.look(&session).unwrap();
    let window = target_window(&id).unwrap();
    assert_eq!((out.window_id, out.width, out.height), (Some(id_of(form.1)), Some(window.width as u32), Some(window.height as u32)));
    let png = live.state().in_session(&session, |s| s.preview.as_ref().unwrap().png.clone()).unwrap();
    let mut corner = POINT { x: SQUARE.left + 5, y: SQUARE.top + 5 };
    // SAFETY: `corner` lives through the call.
    assert!(unsafe { ClientToScreen(form.1, &mut corner) }.as_bool());
    assert_eq!(colour(&png, corner.x - window.x as i32, corner.y - window.y as i32), COLOUR, "the square, where it is and in its colours");

    step("typing");
    // Two parts and a letter of two units, in letters no layout of this machine need have.
    let text = "Az 09-_ ğüşİ, and more than one part 😀.";
    live.signed("type", text).unwrap();
    live.says(&format!("{text}{NOTHING}"));

    step("key combinations");
    // Select, cut, paste, and away with it: with Shift, with Ctrl, with a key of its own, and alone.
    for (keys, left) in [("shift+home", text), ("ctrl+x", ""), ("ctrl+v", text), ("shift+home", text), ("backspace", "")] {
        live.signed("key", keys).unwrap();
        live.says(&format!("{left}{NOTHING}"));
    }

    step("clicks");
    let at = |p: (i64, i64)| (window.x as i32 + p.0 as i32, window.y as i32 + p.1 as i32);
    let (x, y) = at(HERE);
    live.signed("click", "").unwrap();
    live.says(&format!("|0|[1, 0, 0, 0, 0, {x}, {y}]"));
    let (x, y) = at(BESIDE);
    live.local("right_click", Some(BESIDE), None).unwrap();
    live.says(&format!("|0|[1, 1, 0, 0, 0, {x}, {y}]"));
    live.local("double_click", Some(BESIDE), None).unwrap();
    live.says(&format!("|0|[2, 1, 1, 0, 0, {x}, {y}]"));

    step("a scroll");
    live.again();
    let _wheel = Wheel(wheel_route().expect("the setting of the wheel"));
    assert!(Wheel::set(0), "the wheel goes to the window with the keyboard");
    assert_eq!(live.signed("scroll", "0,100"), Err(NO_WHEEL.into()));
    live.only(NOTHING, "another setting of the wheel");
    assert!(Wheel::set(2), "the wheel goes to the window under the pointer");
    live.signed("scroll", "0,100").unwrap();
    live.says("|0|[0, 0, 0, -120, 0, 0, 0]");
    live.signed("scroll", "200,-100").unwrap();
    live.says("|0|[0, 0, 0, 0, 240, 0, 0]");

    step("a password field");
    live.again();
    live.ask(Ask::ToHidden);
    until("the password field", || (focused_secure() == Some(true)).then_some(()));
    for way in ["type", "key"] {
        assert_eq!(live.way(way), Err(PASSWORD.into()), "{way}");
        live.only(NOTHING, way);
    }
    let refused = Err("typing into a password field is refused".to_string());
    assert_eq!(live.local("type", None, Some("a")), refused);
    live.only(NOTHING, "a text at the computer");
    live.again();
    // The Tab takes the keyboard there, and nothing follows it.
    assert_eq!(live.local("type", None, Some("a\tb")), Err(format!("{PART_SENT}typing into a password field is refused")));
    live.only(&format!("a{NOTHING}"), "a tab");

    step("the field passes the keyboard on by itself");
    let rest_moved = format!("{PART_SENT}{MOVED}");
    for signed in [true, false] {
        live.again();
        live.ask(Ask::PassesOn);
        live.between("type", |_| ()); // the text has arrived, so the keyboard has moved
        let end = if signed { live.signed("type", LONG) } else { live.local("type", None, Some(LONG)) };
        assert!(live.came_between());
        assert_eq!(end, Err(rest_moved.clone()), "signed: {signed}");
        live.only(&format!("{FIRST}{NOTHING}"), "passed on");
    }

    step("a line end opens another window of the same app");
    for signed in [true, false] {
        live.again();
        live.ask(Ask::OpensOne);
        let (app, first) = (pid_of(form.1), id_of(form.1));
        // After the line end, the second thing that is sent.
        *BETWEEN.lock().unwrap() = Some((2, Box::new(move || {
            until("the second window in front", || {
                // SAFETY: no arguments.
                let front = unsafe { GetForegroundWindow() };
                (pid_of(front) == app && id_of(front) != first).then_some(())
            });
        })));
        let end = if signed { live.signed("type", "a\nbc") } else { live.local("type", None, Some("a\nbc")) };
        assert!(live.came_between());
        let end = end.expect_err("the rest is not sent");
        assert!(end.starts_with(PART_SENT), "signed: {signed}: {end}");
        if !signed {
            assert_eq!(end, rest_moved);
        }
        live.ask(Ask::CoverAway); // the title says it anew
        live.only(&format!("a{NOTHING}"), "a second window");
    }

    step("the keyboard goes to another field in between");
    for (way, to) in [("type", Ask::ToHidden), ("type", Ask::ToOther), ("key", Ask::ToHidden), ("key", Ask::ToOther)] {
        live.again();
        live.between(way, move |me| me.ask(to));
        let end = live.way(way).unwrap_err();
        assert!(live.came_between());
        if matches!(to, Ask::ToOther) {
            assert_eq!(end, if way == "type" { rest_moved.clone() } else { MOVED.into() }, "{way}");
        }
        live.only(&format!("{}{NOTHING}", if way == "type" { FIRST } else { "" }), way);
    }

    for way in WAYS {
        let sent = format!("{}{NOTHING}", if way == "type" { FIRST } else { "" });

        step(&format!("another window in between: {way}"));
        live.again();
        live.between(way, |me| {
            me.ask(Ask::CoverInFront);
            until("the cover in front", || me.in_front(me.cover).then_some(()));
        });
        let end = live.way(way).unwrap_err();
        assert!(live.came_between());
        assert_eq!(end, match way { "click" => COVERED.to_string(), "type" => rest_moved.clone(), _ => format!("{} is no longer in front", live.id) }, "{way}");
        live.only(&sent, way);

        step(&format!("a stop in between: {way}"));
        live.again();
        live.between(way, |me| _ = me.state().stop());
        assert_eq!(live.way(way), Err(format!("{}computer-control session ended", if way == "type" { PART_SENT } else { "" })), "{way}");
        live.only(&sent, way);

        step(&format!("a held key: {way}"));
        live.again();
        raw(&[keyboard(0x10, 0, KEYBD_EVENT_FLAGS(0))]);
        let end = live.way(way);
        raw(&[keyboard(0x10, 0, KEYEVENTF_KEYUP)]);
        assert_eq!(end, Err(HELD.into()), "{way}");
        live.only(NOTHING, way);
    }

    step("a window over the point, while the form keeps the keyboard");
    for way in ["click", "scroll"] {
        live.again();
        live.ask(Ask::CoverOnTop);
        assert!(live.in_front(form.1));
        assert_eq!(live.way(way), Err(COVERED.into()), "{way}");
        live.only(NOTHING, way);
        live.again();
        live.between(way, |me| me.ask(Ask::CoverOnTop));
        assert_eq!(live.way(way), Err(COVERED.into()), "{way} in between");
        assert!(live.came_between());
        live.only(NOTHING, way);
    }

    step("the person moves the pointer");
    for way in ["click", "scroll"] {
        live.again();
        // SAFETY: a place on the screen, still in the form.
        live.between(way, move |_| unsafe { SetCursorPos(x + 30, y + 20) }.unwrap());
        assert_eq!(live.way(way), Err("the pointer was moved; the action was cancelled".into()), "{way}");
        live.only(NOTHING, way);
    }

    step("a window that changed since its picture");
    live.again();
    live.between("click", |me| me.ask(Ask::OtherPicture));
    assert_eq!(live.way("click"), Err(CHANGED.into()));
    live.only(NOTHING, "a changed picture");

    step("a window that shows itself to no capture");
    live.ask(Ask::NoCaptures);
    assert_eq!(live.look(&live.session()).err(), Some(format!("no visible window of {} to capture", live.id)));
    assert!(supervised_frame(id_of(form.1)).is_none());
    live.ask(Ask::Captures);
    live.look(&live.session()).unwrap();
}

/// A pixel of a picture, without its fourth value.
fn colour(png: &[u8], x: i32, y: i32) -> [u8; 3] {
    let mut reader = png::Decoder::new(std::io::Cursor::new(png)).read_info().unwrap();
    let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut pixels).unwrap();
    let at = y as usize * info.line_size + x as usize * info.color_type.samples();
    [pixels[at], pixels[at + 1], pixels[at + 2]]
}
