//! By hand: the product's own reader, capture and cover on a window of ANOTHER process, which the tests beside it
//! cannot show. Part of the test program only; nothing in the app leads here.
//!
//! It looks at one made-up app and at no other: the path of its bundle is fixed when this is built, and every
//! process is refused whose program is not in it. The app is started as a trial by the product itself, under its
//! sandbox profile. The process that runs this needs the two permissions of macOS; it asks for none.
//!
//! `BRAAVO_LOOK_TARGET=<bundle> cargo test --lib --no-run`, then the test program with
//! `--ignored --exact --nocapture computer_look::tests::runner::the_window_of_a_trial`
//! - `BRAAVO_LOOK_OUT`: a folder for the covered pictures. Never the capture itself.
//! - `BRAAVO_LOOK_PID` and `BRAAVO_LOOK_TITLE`: one look at a target that already runs, instead of the whole round.

use super::*;
use crate::computer;
use crate::trial::host::{check_app, launch, tests::answering, End, Launch, TrialApp};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const TARGET: Option<&str> = option_env!("BRAAVO_LOOK_TARGET");
/// Pictures in a row of one start, and the time between two. The first look of a start waits for nothing.
const ROW: usize = 12;
const BETWEEN: Duration = Duration::from_millis(200);
/// Where the target draws what has to be black, in points of its window: password field, card number, zoom button.
const BLACK: [Rect; 3] = [(19.0, 123.0, 342.0, 28.0), (21.0, 157.0, 338.0, 22.0), (54.0, 8.0, 16.0, 16.0)];
/// And places of it that must stay: two buttons.
const SHOWN: [Rect; 2] = [(379.0, 51.0, 122.0, 36.0), (15.0, 187.0, 132.0, 34.0)];

fn program(pid: i32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut path = [0u8; 4096]; // PROC_PIDPATHINFO_MAXSIZE
    // SAFETY: the buffer and its length belong together.
    let n = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    (n > 0).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(&path[..n as usize])))
}
/// The one program this looks at. By its whole path, never by a name.
fn is_target(pid: i32, exe: &Path) -> bool {
    program(pid).as_deref() == Some(exe)
}

fn look(pid: i32, exe: &Path, title: &str) -> Result<Look, Why> {
    assert!(is_target(pid, exe), "process {pid} is not the made-up target: refused");
    // `host::picture` behind its question for the permissions, with the product's own capture. The times are for people.
    let (began, times) = (Instant::now(), std::cell::RefCell::new(vec![]));
    let mark = |what: &str| times.borrow_mut().push(format!("{what} {}", began.elapsed().as_millis()));
    let seen = host::seen(pid, Some(title), &|| { mark("asked"); is_target(pid, exe) }, &|id| {
        mark("capture");
        let png = computer::host::supervised_frame(id);
        mark("captured");
        png
    });
    mark("end");
    println!("     ms: {}", times.take().join(", "));
    seen
}

/// The covered picture as pixels: width, height, three bytes each.
fn pixels(look: &Look) -> (usize, usize, Vec<u8>) {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(&look.png));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().unwrap();
    let mut out = vec![0; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut out).unwrap();
    assert_eq!(info.color_type, png::ColorType::Rgb);
    (info.width as usize, info.height as usize, out)
}
/// How many pixels of the place are not black, and how many there are.
fn bright(look: &Look, at: Rect) -> (usize, usize) {
    let (w, h, all) = pixels(look);
    let (sx, sy) = (w as f64 / f64::from(look.points_width), h as f64 / f64::from(look.points_height));
    let (mut lit, mut of) = (0, 0);
    for y in (at.1 * sy).ceil() as usize..((at.1 + at.3) * sy).floor() as usize {
        for x in (at.0 * sx).ceil() as usize..((at.0 + at.2) * sx).floor() as usize {
            of += 1;
            lit += usize::from(all[(y * w + x) * 3..][..3].iter().any(|v| *v != 0));
        }
    }
    (lit, of)
}

/// What is wrong with a picture of the untouched target. Nothing: it is right.
fn wrong(look: &Look) -> Option<String> {
    if look.hidden != 3 {
        return Some(format!("{} black places instead of 3", look.hidden));
    }
    for at in BLACK {
        let (lit, of) = bright(look, at);
        if lit > 0 || of == 0 {
            return Some(format!("{lit} of {of} pixels are not black at {at:?}"));
        }
    }
    SHOWN.into_iter().find(|at| bright(look, *at).0 == 0).map(|at| format!("nothing to be seen at {at:?}"))
}

struct Run {
    pid: i32,
    stop: Arc<AtomicBool>,
    over: mpsc::Receiver<End>,
    /// The temporary folder of the app, where it takes its commands.
    folder: PathBuf,
    base: tempfile::TempDir,
}
impl Run {
    fn start(app: &TrialApp, exe: &Path, home: &Path) -> Run {
        let base = tempfile::tempdir().unwrap();
        let how = Launch { home: home.into(), base: base.path().into(), network: false, limit: Duration::from_secs(180), pulse: answering() };
        let (stop, (tx, pids), (end, over)) = (Arc::new(AtomicBool::new(false)), mpsc::channel(), mpsc::channel());
        launch(app, how, stop.clone(), || true, move |pid| tx.send(pid).unwrap(), move |e| { let _ = end.send(e); }).unwrap();
        let name = std::fs::read_dir(base.path()).unwrap().next().unwrap().unwrap().file_name();
        let run = Run { pid: pids.recv().unwrap(), stop, over, folder: std::env::temp_dir().join(name), base };
        // `sandbox-exec` becomes the app, and then the app opens its window.
        run.until("its program", || is_target(run.pid, exe));
        run.until("its window", || run.window());
        run
    }
    fn window(&self) -> bool {
        computer::pick_window(&computer::host::list_windows(), &[self.pid]).is_some()
    }
    fn until(&self, what: &str, there: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(10);
        while !there() {
            assert!(Instant::now() < end, "it did not come: {what}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    fn does(&self, command: &str) {
        let (new, file) = (self.folder.join("c.new"), self.folder.join("hedef-command"));
        std::fs::write(&new, command).unwrap();
        std::fs::rename(new, &file).unwrap();
        self.until(command, || !file.exists());
        std::thread::sleep(Duration::from_millis(1500)); // windows fade and slide
    }
}
impl Drop for Run {
    /// Also when something above failed: the app goes with this.
    fn drop(&mut self) {
        self.stop.store(true, SeqCst);
        println!("the target ended: {:?}, its folder is gone: {}", self.over.recv_timeout(Duration::from_secs(10)), std::fs::read_dir(self.base.path()).is_ok_and(|d| d.count() == 0));
    }
}

#[test]
#[ignore = "needs a screen, the made-up target and a process with both permissions"]
fn the_window_of_a_trial() {
    let home = std::fs::canonicalize(std::env::var_os("HOME").unwrap()).unwrap();
    let app = check_app(Path::new(TARGET.expect("built without BRAAVO_LOOK_TARGET")), &home).unwrap();
    let exe = app.path().join("Contents/MacOS").join(app.executable());
    let (reads, records) = (computer::host::accessibility_granted(), computer::host::screen_granted());
    println!("permissions of this process: accessibility {reads}, screen recording {records}");
    // Without them macOS says of every window that it may not be captured, so not even the start would be seen.
    assert!(reads && records, "this process has not both permissions; nothing was started and nothing was read");
    let out = std::env::var_os("BRAAVO_LOOK_OUT").map(PathBuf::from);
    let save = |name: &str, look: &Look| {
        if let Some(out) = &out {
            std::fs::write(out.join(format!("{name}.png")), &look.png).unwrap();
        }
    };
    if let Ok(pid) = std::env::var("BRAAVO_LOOK_PID") {
        let title = std::env::var("BRAAVO_LOOK_TITLE").unwrap_or_else(|_| app.name().to_string());
        match look(pid.parse().unwrap(), &exe, &title) {
            Ok(l) => {
                println!("{l:?}");
                save("one", &l);
            }
            Err(why) => println!("no picture ({})", why.note()),
        }
        return;
    }
    let mut bad = 0;
    let mut said = |good: bool, line: String| {
        println!("{} {line}", if good { "ok  " } else { "BAD " });
        bad += usize::from(!good);
    };
    // The first looks right after the start of two apps, then a row in the third.
    for turn in 1..=3 {
        let run = Run::start(&app, &exe, &home);
        for n in 1..=if turn < 3 { 2 } else { ROW } {
            if n > 1 {
                std::thread::sleep(BETWEEN);
            }
            let began = Instant::now();
            let seen = look(run.pid, &exe, app.name());
            let (good, what) = match &seen {
                Ok(l) => {
                    save(&format!("start-{turn}-picture-{n:02}"), l);
                    (wrong(l).is_none(), wrong(l).unwrap_or_else(|| format!("{l:?}")))
                }
                Err(why) => (false, format!("no picture ({})", why.note())),
            };
            said(good, format!("start {turn}, picture {n}: {what}, {} ms", began.elapsed().as_millis()));
        }
        if turn < 3 {
            continue;
        }
        for (change, back, expected) in [
            ("drawing", "drawing", Why::Unread("a part draws something without saying what".into())),
            ("twin", "untwin", Why::Unread("two windows at one place".into())),
            ("minimise", "restore", Why::NoWindow),
        ] {
            run.does(change);
            let seen = look(run.pid, &exe, app.name());
            if let Ok(l) = &seen {
                save(&format!("WRONG-{change}"), l);
            }
            said(seen == Err(expected), format!("{change}: {}", seen.map_or_else(|why| format!("no picture ({})", why.note()), |l| format!("{l:?}"))));
            run.does(back);
            let seen = look(run.pid, &exe, app.name());
            if let Ok(l) = &seen {
                save(&format!("after-{change}"), l);
            }
            said(seen.as_ref().is_ok_and(|l| wrong(l).is_none()), format!("after {change}: {seen:?}"));
        }
        said(look(run.pid, &exe, "Another title") == Err(Why::OtherWindow), "another title is refused".into());
    }
    assert_eq!(bad, 0, "lines that are not right");
}

#[test]
fn it_looks_at_no_process_but_the_target() {
    let exe = Path::new("/Applications/Made up.app/Contents/MacOS/Demo");
    for pid in [std::process::id() as i32, 1, 0, -1] {
        assert!(!is_target(pid, exe), "{pid}");
    }
    assert!(std::panic::catch_unwind(|| look(std::process::id() as i32, exe, "Demo")).is_err());
}
