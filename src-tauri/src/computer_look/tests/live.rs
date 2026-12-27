//! With a real window of macOS, and by hand, because it needs a screen and `swiftc`:
//! `cargo test --lib -- --ignored --nocapture a_real_window`
//! AppKit wants the first thread of a process, and a test never runs there. So the test starts its own
//! program once more, and that one shows the window before anything else of it begins.
//! The window belongs to the test itself, so no permission of macOS is asked or used. What another
//! process answers through its permission is not shown here.

use super::*;
use crate::computer::{self, Preview};
use std::ffi::{c_void, CString};
use std::time::{Duration, Instant};

struct Window {
    lib: *mut c_void,
}
impl Window {
    fn open() -> Window {
        let dir = std::env::temp_dir().join(format!("look-live-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("live.dylib");
        let source = concat!(env!("CARGO_MANIFEST_DIR"), "/src/computer_look/tests/live.swift");
        let made = std::process::Command::new("swiftc").args(["-emit-library", "-o"]).arg(&out).arg(source).status().is_ok_and(|s| s.success());
        if !made {
            std::fs::remove_dir_all(&dir).unwrap();
            panic!("swiftc made no library");
        }
        let path = CString::new(out.to_str().unwrap()).unwrap();
        // SAFETY: our own library, made a moment ago.
        let lib = unsafe { libc::dlopen(path.as_ptr(), libc::RTLD_NOW) };
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(!lib.is_null());
        let w = Window { lib };
        // SAFETY: the type of the function in live.swift.
        unsafe { std::mem::transmute::<*mut c_void, extern "C" fn()>(w.at("look_open"))() };
        w.run(600);
        w
    }
    fn at(&self, name: &str) -> *mut c_void {
        let name = CString::new(name).unwrap();
        // SAFETY: a live library and a name that ends.
        let f = unsafe { libc::dlsym(self.lib, name.as_ptr()) };
        assert!(!f.is_null());
        f
    }
    fn call(&self, name: &str, n: i32) {
        // SAFETY: both functions called this way take one Int32.
        unsafe { std::mem::transmute::<*mut c_void, extern "C" fn(i32)>(self.at(name))(n) }
    }
    fn run(&self, ms: i32) {
        self.call("look_run", ms);
    }
    fn act(&self, what: i32) {
        self.call("look_do", what);
        self.run(250);
    }
    fn number(&self) -> u32 {
        // SAFETY: the type of the function in live.swift.
        unsafe { std::mem::transmute::<*mut c_void, extern "C" fn() -> u32>(self.at("look_window"))() }
    }
    /// The question of the product from another thread, while this window lives.
    fn seen(&self, named: Option<&'static str>) -> Result<Look, Why> {
        let ask = std::thread::spawn(move || host::seen(std::process::id() as i32, named, &|| true, &computer::host::pixels));
        while !ask.is_finished() {
            self.run(20);
        }
        ask.join().unwrap()
    }
}

const ASKED: &str = "BRAAVO_TEST_LOOK_LIVE";

#[used]
#[link_section = "__DATA,__mod_init_func"]
static FIRST: extern "C" fn() = {
    extern "C" fn first() {
        if std::env::var_os(ASKED).is_some() {
            let good = std::panic::catch_unwind(whole).is_ok();
            std::process::exit(if good { 0 } else { 1 });
        }
    }
    first
};

#[test]
#[ignore = "needs a screen and swiftc"]
fn a_real_window_gives_a_picture_with_its_secrets_black() {
    let mut own = std::process::Command::new(std::env::current_exe().unwrap()).env(ASKED, "1").spawn().unwrap();
    let end = Instant::now() + Duration::from_secs(120);
    let said = loop {
        if let Some(said) = own.try_wait().unwrap() {
            break said;
        }
        if Instant::now() > end {
            own.kill().unwrap();
            own.wait().unwrap();
            panic!("it did not end");
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    assert!(said.success(), "{said}");
}

fn whole() {
    let w = Window::open();
    let look = w.seen(None);
    println!("{look:?}");
    assert_eq!(look.unwrap().hidden, 3, "the password field, the card number, the zoom button");
    assert!(w.seen(Some("Look test")).is_ok());
    assert_eq!(w.seen(Some("Other")), Err(Why::OtherWindow));
    w.act(9);
    let drawn = w.seen(None);
    println!("{drawn:?}");
    assert_eq!(drawn, Err(Why::Unread("a part draws something without saying what".into())));
    w.act(10);
    w.act(7);
    let two = w.seen(None);
    println!("{two:?}");
    assert_eq!(two, Err(Why::Unread("two windows at one place".into())));
    w.act(8);
    w.run(1000); // a window that closes fades out
    let again = w.seen(None);
    println!("{again:?}");
    assert!(again.is_ok());

    // The click after a yes, with real pictures of the same window.
    let id = w.number();
    let pixels = || computer::host::pixels(id);
    w.act(11);
    let size = computer::pick_window(&computer::host::list_windows(), &[std::process::id() as i32]).map(|w| (w.width, w.height)).unwrap();
    let approved = || {
        let with = pixels().unwrap();
        let preview = Preview { app: "a".into(), size, captured: Instant::now(), digest: Preview::fingerprint(&with), png: with.clone(), title: String::new(), picture: None, place: None };
        (preview, with)
    };
    let (preview, with) = approved();
    w.act(12);
    assert_ne!(pixels().unwrap(), with, "the caret is gone");
    let wait = Duration::from_millis(1500);
    // It goes on blinking while the check waits.
    let turns = std::cell::Cell::new(0);
    let blink = || {
        turns.set(turns.get() + 1);
        w.call("look_do", if turns.get() % 4 < 2 { 12 } else { 11 });
        w.run(60);
        Ok(())
    };
    preview.verify_again(wait, pixels, blink).unwrap();
    println!("the caret came back after {} looks", turns.get());
    // The same caret beside a real change: the approved picture never comes again.
    for (name, change, back) in [("another digit", 1, 2), ("another letter", 3, 4), ("a button two points further", 5, 6)] {
        // Each time a picture of its own, with the caret, that passes as long as nothing changes.
        w.act(11);
        let (preview, _) = approved();
        preview.verify_again(wait, pixels, blink).expect("nothing changed");
        w.act(change);
        let end = preview.verify_again(wait, pixels, blink);
        println!("{name}: {end:?}");
        assert!(end.is_err(), "{name}");
        w.act(back);
    }
    // A new window of the same size and title over it is another window with another picture.
    w.act(7);
    let top = computer::pick_window(&computer::host::list_windows(), &[std::process::id() as i32]).unwrap();
    assert!(top.id != id && preview.verify(computer::host::pixels(top.id).as_deref()).is_err());
    println!("a new window of the same size: refused");
    w.act(8);
    w.act(13);
}
