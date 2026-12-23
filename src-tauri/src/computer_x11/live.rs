//! The X11 driver against a real X server, a window manager and a GTK window. Ignored in a plain
//! `cargo test`: the Linux job starts it with a screen of its own (scripts/x11-live-test.sh).

use super::*;
use std::process::{Child, Command};

/// Two fields one above the other: text, then a password. The title says what the text field holds.
const WINDOW: &str = r#"
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
w = Gtk.Window(title="live:")
w.set_default_size(400, 200)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, homogeneous=True)
text, hidden = Gtk.Entry(), Gtk.Entry(visibility=False, input_purpose=Gtk.InputPurpose.PASSWORD)
text.connect("changed", lambda e: w.set_title("live:" + e.get_text()))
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

#[test]
#[ignore = "needs an X server of its own: scripts/x11-live-test.sh"]
fn the_driver_works_on_a_real_x_server() {
    let shown = Ended(Command::new("/usr/bin/python3").args(["-c", WINDOW]).spawn().expect("python3 with GTK 3"));
    let pid = shown.0.id();
    let app = until("the program behind the window", || app_of(pid)).0;
    let window = until("the window", || target_window(&app).ok());
    assert_eq!(window.owner_pid, pid as i32);
    assert!(running_apps().iter().any(|(id, _)| *id == app));
    assert!(bring_forward(&app));
    assert_eq!(frontmost().map(|(id, _)| id).as_deref(), Some(app.as_str()));

    // The picture is of this window, at its size.
    let png = until("a picture", || supervised_frame(window.id));
    assert_eq!(&png[1..4], b"PNG");
    assert_eq!(png[16..24], [(window.width as u32).to_be_bytes(), (window.height as u32).to_be_bytes()].concat()[..]);

    // The text field has the keyboard, and gets exactly the approved text.
    until("the text field", || (focused_secure() == Some(false)).then_some(()));
    assert!(matches!(focused_field(&window), Ok((Some(_), _, title)) if title == "live:"));
    type_text("Az 09-_", || Ok(())).unwrap();
    until("the text", || (window_title(window.id) == "live:Az 09-_").then_some(()));
    // A character without a key: nothing is typed, not even the part before it.
    assert_eq!(type_text("b\u{4e2d}", || Ok(())), Err(NO_KEY.to_string()));

    // While another program holds the keyboard, as a screen lock does, nothing is sent.
    let other = X::open().unwrap();
    let held = other.c.grab_keyboard(false, other.root, CURRENT_TIME, GrabMode::ASYNC, GrabMode::ASYNC).unwrap().reply().unwrap();
    assert_eq!(held.status, GrabStatus::SUCCESS);
    assert!(!accessibility_granted());
    assert_eq!(type_text("c", || Ok(())), Err(BUSY.to_string()));
    other.c.ungrab_keyboard(CURRENT_TIME).unwrap().check().unwrap();
    assert!(accessibility_granted());
    assert_eq!(window_title(window.id), "live:Az 09-_");

    // A key the person holds stops the step too.
    let board = other.board().unwrap();
    let shift = keys_of(&board, 'A').unwrap().held[0];
    other.fake(PRESS, shift, 0, 0).unwrap();
    assert_eq!(type_text("c", || Ok(())), Err(HELD.to_string()));
    other.fake(RELEASE, shift, 0, 0).unwrap();

    // A click goes to the approved point: the password field below, where nothing is ever typed.
    let (x, y) = window_point(&app, Some(window.id), Some((window.width, window.height)), window.width / 2.0, window.height * 0.75).unwrap();
    click(x, y, "click", || Ok(())).unwrap();
    until("the password field", || (focused_secure() == Some(true)).then_some(()));
    assert!(focused_is_secure());
    assert!(matches!(focused_field(&window), Err(crate::computer_review::PASSWORD)));

    // What the last look says stops the input.
    assert_eq!(click(x, y, "click", || Err("changed".into())), Err("changed".to_string()));
}
