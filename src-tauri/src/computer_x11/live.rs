//! The X11 driver against a real X server, a window manager and a GTK window. Ignored in a plain
//! `cargo test`: the Linux job starts it with a screen of its own (scripts/x11-live-test.sh).

use super::*;
use std::process::{Child, Command};

/// Two fields one above the other: text, then a password. The title says what the text field holds, and
/// has a dot for every character in the other. A "!" in the text moves the focus to the password.
const WINDOW: &str = r#"
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
w = Gtk.Window(title="live:")
w.set_default_size(400, 200)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, homogeneous=True)
text, hidden = Gtk.Entry(), Gtk.Entry(visibility=False, input_purpose=Gtk.InputPurpose.PASSWORD)
def changed(e):
    w.set_title("live:" + text.get_text() + "." * len(hidden.get_text()))
    # As a form that goes on by itself: the rest of a text would land in the password field.
    if e == text and e.get_text().endswith("!"):
        hidden.grab_focus()
text.connect("changed", changed)
hidden.connect("changed", changed)
box.add(text)
box.add(hidden)
for e in (text, hidden):
    box.set_child_packing(e, True, True, 0, Gtk.PackType.START)
w.add(box)
w.connect("destroy", Gtk.main_quit)
w.show_all()
text.grab_focus()
Gtk.main()
"#;

/// A small window that takes the keyboard and lies over the middle of the other one.
const COVER: &str = r#"
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
w = Gtk.Window(title="cover:", window_position=Gtk.WindowPosition.CENTER_ALWAYS, default_width=600, default_height=400)
text = Gtk.Entry()
text.connect("changed", lambda e: w.set_title("cover:" + e.get_text()))
w.add(text)
w.show_all()
w.present()
Gtk.main()
"#;

struct Ended(Child);
impl Drop for Ended {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Waits for what another process does, ten seconds at most.
fn until<T>(what: &str, mut ask: impl FnMut() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(found) = ask() {
            return found;
        }
        assert!(Instant::now() < end, "not in time: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Says where the test is: a red job without its log still names the last step (scripts/x11-live-test.sh).
fn step(name: &str) {
    println!("live step: {name}");
}

/// Asks the window manager for the window of `pid` as a person does in a task bar, and names it once it
/// has the keyboard. A new window alone need not get it: openbox keeps it back for a second after a click.
fn shown_in_front(pid: u32) -> Option<Window> {
    let x = X::open()?;
    if let Some(active) = x.active().filter(|w| x.pid(*w) == Some(pid)) {
        return Some(active);
    }
    let window = known(&x).into_iter().find(|(_, owner)| *owner == pid)?.0;
    let event = ClientMessageEvent::new(32, window, x.atom("_NET_ACTIVE_WINDOW")?, [2, CURRENT_TIME, 0, 0, 0]);
    x.c.send_event(false, x.root, EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY, event).ok()?.check().ok()?;
    None
}

fn front_app(app: &str) -> Option<()> {
    X::open()?.front_of(app).map(|_| ())
}

#[test]
#[ignore = "needs an X server of its own: scripts/x11-live-test.sh"]
fn the_driver_works_on_a_real_x_server() {
    step("the window");
    let shown = Ended(Command::new("/usr/bin/python3").args(["-c", WINDOW]).spawn().expect("python3 with GTK 3"));
    let pid = shown.0.id();
    let app = until("the program behind the window", || app_of(pid)).0;
    let window = until("the window", || target_window(&app).ok());
    assert_eq!(window.owner_pid, pid as i32);
    assert!(running_apps().iter().any(|(id, _)| *id == app));
    assert!(bring_forward(&app));
    assert_eq!(frontmost().map(|(id, _)| id).as_deref(), Some(app.as_str()));

    step("the picture");
    // The picture is of this window, at its size.
    let png = until("a picture", || supervised_frame(window.id));
    assert_eq!(&png[1..4], b"PNG");
    assert_eq!(png[16..24], [(window.width as u32).to_be_bytes(), (window.height as u32).to_be_bytes()].concat()[..]);

    step("the accessibility tree names the text field");
    // The text field has the keyboard, and gets exactly the approved text.
    until("the text field", || (focused_secure() == Some(false)).then_some(()));
    assert!(matches!(focused_field(&window), Ok((Some(_), _, title)) if title == "live:"));
    step("a second layout");
    // The keyboard test input comes from has another layout than the one in use, as beside a second keyboard.
    // No key was sent yet: after one, the server uses the layout of that keyboard.
    let layout = |args: &[&str]| assert!(Command::new("setxkbmap").args(args).status().expect("setxkbmap").success());
    let all = || X::open().and_then(|x| x.boards()).unwrap();
    let same = |c: char| agreed(&all(), |b| keys_of(b, c)).is_some();
    assert!(same(';') && same('a'));
    let keyboards = X::open().unwrap().keyboards().unwrap();
    layout(&["-device", &keyboards[0].to_string(), "-layout", "tr"]);
    until("two layouts", || (all().iter().all(|b| keys_of(b, ';').is_some()) && !same(';')).then_some(()));
    assert_eq!(type_text(&app, "a;", || Ok(()), || Ok(())), Err(NO_KEY.to_string()));
    let slash = crate::computer_keys::wanted("ctrl+/").unwrap();
    assert!(!has_keys(&slash));
    assert_eq!(key(&app, &slash, || Ok(())), Err(NO_KEY.to_string()));
    assert_eq!(window_title(window.id), "live:");
    layout(&["-layout", "us"]);
    until("one layout again", || same(';').then_some(()));

    step("typing");
    type_text(&app, "Az 09-_", || Ok(()), || Ok(())).unwrap();
    until("the text", || (window_title(window.id) == "live:Az 09-_").then_some(()));
    // Now the server uses the layout of the test keyboard. The keyboard of the person has another one.
    layout(&["-device", &keyboards.get(1).expect("the keyboard of the server").to_string(), "-layout", "tr"]);
    until("the layout of the person", || (!same(';')).then_some(()));
    assert_eq!(type_text(&app, ";", || Ok(()), || Ok(())), Err(NO_KEY.to_string()));
    layout(&["-layout", "us"]);
    until("one layout for all", || same(';').then_some(()));
    // A character without a key: nothing is typed, not even the part before it.
    assert_eq!(type_text(&app, "b\u{4e2d}", || Ok(()), || Ok(())), Err(NO_KEY.to_string()));

    step("a held keyboard");
    // While another program holds the keyboard, as a screen lock does, nothing is sent.
    let other = X::open().unwrap();
    let held = other.c.grab_keyboard(false, other.root, CURRENT_TIME, GrabMode::ASYNC, GrabMode::ASYNC).unwrap().reply().unwrap();
    assert_eq!(held.status, GrabStatus::SUCCESS);
    assert!(!accessibility_granted());
    assert_eq!(type_text(&app, "c", || Ok(()), || Ok(())), Err(BUSY.to_string()));
    other.c.ungrab_keyboard(CURRENT_TIME).unwrap().check().unwrap();
    assert!(accessibility_granted());
    assert_eq!(window_title(window.id), "live:Az 09-_");

    step("a held key");
    // A key the person holds stops the step too.
    let shift = keys_of(&other.boards().unwrap()[0], 'A').unwrap().held[0];
    other.fake(PRESS, shift, 0, 0).unwrap();
    assert_eq!(type_text(&app, "c", || Ok(()), || Ok(())), Err(HELD.to_string()));
    other.fake(RELEASE, shift, 0, 0).unwrap();

    step("a click into the password field");
    // A click goes to the approved point: the password field below, where nothing is ever typed.
    let (x, y) = window_point(&app, Some(window.id), Some((window.width, window.height)), window.width / 2.0, window.height * 0.75).unwrap();
    click(&app, x, y, "click", || Ok(())).unwrap();
    until("the password field", || (focused_secure() == Some(true)).then_some(()));
    assert!(focused_is_secure());
    assert!(matches!(focused_field(&window), Err(crate::computer_review::PASSWORD)));

    step("a double click, a combination and a scroll");
    // Back to the text field: a combination, and a scroll that is taken.
    let top = window_point(&app, Some(window.id), None, window.width / 2.0, window.height * 0.25).unwrap();
    click(&app, top.0, top.1, "double_click", || Ok(())).unwrap();
    until("the text field again", || (focused_secure() == Some(false)).then_some(()));
    let combo = |said: &str| crate::computer_keys::wanted(said).unwrap();
    key(&app, &combo("ctrl+a"), || Ok(())).unwrap();
    key(&app, &combo("backspace"), || Ok(())).unwrap();
    until("the empty field", || (window_title(window.id) == "live:").then_some(()));
    scroll(&app, top.0, top.1, 0, 100, || Ok(())).unwrap();

    // Another window comes between the last look and the input: nothing arrives in either.
    for way in ["type", "key", "click", "scroll"] {
        step(&format!("a window in between: {way}"));
        let cover = std::cell::RefCell::new(None);
        let covered = || {
            let shown = Ended(Command::new("/usr/bin/python3").args(["-c", COVER]).spawn().unwrap());
            let id = until("the cover", || shown_in_front(shown.0.id()));
            *cover.borrow_mut() = Some((shown, id));
            Ok(())
        };
        let done = match way {
            "type" => type_text(&app, "x", covered, || Ok(())),
            "key" => key(&app, &combo("x"), covered),
            "click" => click(&app, top.0, top.1, "click", covered),
            _ => scroll(&app, top.0, top.1, 0, 100, covered),
        };
        assert!(done.is_err(), "{way}");
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(window_title(cover.borrow().as_ref().unwrap().1), "cover:", "{way}");
        assert_eq!(window_title(window.id), "live:", "{way}");
        drop(cover);
        assert!(bring_forward(&app));
        until("the field in front", || front_app(&app));
    }

    step("a tab into the password field");
    // The X server knows of the focus before the app does.
    until("the text field in front", || (focused_secure() == Some(false)).then_some(()));
    // The field after a tab is noted and judged again: nothing is typed into the password field.
    assert_eq!(type_text(&app, "a\tb", || Ok(()), || Ok(())), Err(rest_refused(true, crate::computer_review::PASSWORD)));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(window_title(window.id), "live:a");
    click(&app, top.0, top.1, "click", || Ok(())).unwrap();
    until("the text field after the tab", || (focused_secure() == Some(false)).then_some(()));
    key(&app, &combo("ctrl+a"), || Ok(())).unwrap();
    key(&app, &combo("backspace"), || Ok(())).unwrap();
    until("the field is empty", || (window_title(window.id) == "live:").then_some(()));

    step("the focus moves while a text is typed");
    // The "!" moves it to the password field. One character may be on its way; the rest is not sent.
    let stopped = type_text(&app, "ab!cdefghijk", || Ok(()), || Ok(()));
    assert_eq!(stopped, Err(rest_refused(true, crate::computer_review::MOVED)));
    std::thread::sleep(Duration::from_millis(300));
    let title = window_title(window.id);
    assert!(title == "live:ab!" || title == "live:ab!.", "{title}");
    assert_eq!(focused_secure(), Some(true));

    step("a refusal between two parts");
    let asked = std::cell::Cell::new(0);
    click(&app, top.0, top.1, "click", || Ok(())).unwrap();
    until("the text field again", || (focused_secure() == Some(false)).then_some(()));
    // Longer than one part: the second question, or a later one, says no.
    let halved = type_text(&app, "abcdefghijklmnopqrst", || { asked.set(asked.get() + 1); if asked.get() > 1 { Err("changed".into()) } else { Ok(()) } }, || Ok(()));
    assert_eq!(halved, Err(rest_refused(true, "changed")));

    step("a stop within a part");
    key(&app, &combo("ctrl+a"), || Ok(())).unwrap();
    key(&app, &combo("backspace"), || Ok(())).unwrap();
    // A dot of the password field can still be there from the step before.
    let title = || window_title(window.id).trim_end_matches('.').to_string();
    until("the field is empty again", || (title() == "live:").then_some(()));
    // The last question is asked for every character: after a no not one more goes out.
    let gone = std::cell::Cell::new(0);
    let stopped = type_text(&app, "abcdef", || Ok(()), || { gone.set(gone.get() + 1); if gone.get() > 3 { Err("stopped".into()) } else { Ok(()) } });
    assert_eq!(stopped, Err(rest_refused(true, "stopped")));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(title(), "live:abc");

    step("a changed window");
    // What the last look says stops the input.
    assert_eq!(click(&app, x, y, "click", || Err("changed".into())), Err("changed".to_string()));
}
