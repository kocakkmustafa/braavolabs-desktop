//! MOB-05: keep this Mac awake, but only while work runs here.
//!
//! A setting of the person, OFF until they turn it on; the page keeps it and says it at every start.
//! While it is on, one thread looks every second whether work runs, and holds the system's own request
//! against the idle sleep for exactly that long. An open window is no work. The screen may still turn
//! off. A closed lid, the Apple menu and an empty battery put the Mac to sleep all the same.
//!
//! The request belongs to this process: it ends with Stop (the work ends), with the setting, on quit,
//! and by the system itself when the app crashes.

use std::sync::Condvar;

use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use super::*;
use crate::daemon;

const LOOK: Duration = Duration::from_secs(1);
/// The page says again and again that an answer is on its way. Without that word its work is over: a
/// page that hangs must not keep the Mac awake.
const PAGE: Duration = Duration::from_secs(300);
/// A terminal that said nothing for so long waits for the person.
const TERMINAL: Duration = Duration::from_secs(60);
/// The service of the CLI is asked this often, and its answer is good for a little longer.
const ASK: Duration = Duration::from_secs(10);
const ANSWER: Duration = Duration::from_secs(25);

/// The request against the sleep. Dropping it gives the sleep back.
type Hold = Box<dyn Send>;
type Take = fn() -> Option<Hold>;

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Now {
    Off,
    /// On, but nothing runs: the Mac sleeps as always.
    Idle,
    Awake,
    /// Work runs, and the system did not take the request.
    Failed,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
pub struct View {
    supported: bool,
    state: Now,
    battery: bool,
}

#[derive(Default)]
struct Inner {
    on: bool,
    ended: bool,
    thread: bool,
    held: Option<Hold>,
    failed: bool,
    page: Option<Instant>,
    service: Option<Instant>,
}

impl Inner {
    fn now(&self) -> Now {
        match (self.on, &self.held, self.failed) {
            (false, ..) => Now::Off,
            (true, Some(_), _) => Now::Awake,
            (true, None, true) => Now::Failed,
            (true, None, false) => Now::Idle,
        }
    }
    fn settle(&mut self, work: bool, take: Take) {
        if !(work && self.on && !self.ended) {
            self.held = None;
            self.failed = false;
        } else if self.held.is_none() {
            self.held = take();
            self.failed = self.held.is_none();
        }
    }
    fn leased(&self, at: Instant) -> bool {
        [self.page, self.service].iter().flatten().any(|until| at < *until)
    }
}

#[derive(Clone, Default)]
pub struct Awake(Arc<(Mutex<Inner>, Condvar)>);

impl Awake {
    fn inner(&self) -> MutexGuard<'_, Inner> {
        lock(&self.0 .0)
    }
    /// The word of the page about its own work: an answer that is being written.
    fn page(&self, busy: bool) {
        self.inner().page = busy.then(|| Instant::now() + PAGE);
        self.0 .1.notify_all();
    }
    /// A page that is loaded anew has no work and has not said the setting yet.
    pub fn page_gone(&self) {
        self.page(false);
    }
    /// The app ends.
    pub fn close(&self) {
        let mut inner = self.inner();
        inner.ended = true;
        inner.settle(false, || None);
        self.0 .1.notify_all();
    }
    /// True when the caller has to start the thread.
    fn set(&self, on: bool) -> bool {
        let mut inner = self.inner();
        inner.on = on;
        if !on {
            inner.settle(false, || None);
            (inner.page, inner.service) = (None, None);
        }
        self.0 .1.notify_all();
        let start = on && !inner.ended && !inner.thread;
        inner.thread |= start;
        start
    }
    /// Whether the thread has to end; then it no longer counts.
    fn over(&self) -> bool {
        let mut inner = self.inner();
        let over = !inner.on || inner.ended;
        if over {
            inner.thread = false; // under the same lock as the look at `on`: a new start needs a new thread
        }
        over
    }
    /// Looks until the setting is off or the app ends. `work` is asked without the lock.
    fn run(&self, take: Take, battery: fn() -> bool, mut work: impl FnMut() -> bool, mut changed: impl FnMut(View)) {
        let _end = Ended(self);
        let mut said = None;
        loop {
            // Before the look, so that nothing is asked any more, and after it.
            if self.over() {
                return;
            }
            let work = work();
            if self.over() {
                return;
            }
            let mut inner = self.inner();
            let leased = inner.leased(Instant::now());
            inner.settle(work || leased, take);
            let state = inner.now();
            drop(inner);
            // Asked only while it is shown, and never under the lock: the end of the app waits for that one.
            let now = View { supported: host::SUPPORTED, state, battery: state == Now::Awake && battery() };
            if said != Some(now) {
                said = Some(now);
                changed(now);
            }
            // A change that came while the lock was open is seen by the next look, a second later at most.
            drop(self.0 .1.wait_timeout(self.inner(), LOOK));
        }
    }
    /// What the service said. No answer is not "no work": what it said before holds until it runs out.
    fn answered(&self, works: Option<bool>) {
        let mut inner = self.inner();
        if let Some(works) = works.filter(|_| inner.on) {
            inner.service = works.then(|| Instant::now() + ANSWER);
        }
    }
}

/// A look that breaks off leaves nothing held behind.
struct Ended<'a>(&'a Awake);
impl Drop for Ended<'_> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            let mut inner = self.0.inner();
            inner.settle(false, || None);
            inner.thread = false;
        }
    }
}

impl ExecutorState {
    /// A claimed step that is not over.
    fn working(&self) -> bool {
        self.current().is_some_and(|turn| !turn.over())
    }
}

/// What runs in this app now, apart from the page and the service.
fn works(app: &AppHandle) -> bool {
    app.state::<ExecutorState>().working()
        || app.state::<daemon::DaemonStreams>().0.lock().is_ok_and(|turns| !turns.is_empty())
        || app.state::<crate::Governance>().0.lock().is_ok_and(|gate| gate.active.iter().any(|run| run.strong_count() > 0))
        || app.state::<crate::pty::PtyHostState>().printed_within(TERMINAL)
}

/// Whether the service of the CLI works on a routine or on a task of a company.
async fn service_works(app: &AppHandle) -> Option<bool> {
    let ep = daemon::endpoint_for(app).ok()?;
    // After a crash the service keeps the mark "running" on a task that was cut off: only one that began
    // since its last start counts.
    let since = daemon::running_since(app)?;
    let since = stamp(&since)?;
    let get = |path: String| {
        let ep = &ep;
        async move { daemon::request(ep, "GET", &path, None).await.ok().filter(|r| r.status == 200).map(|r| r.body) }
    };
    if get("/v1/health".into()).await?["running"].as_array().is_some_and(|all| !all.is_empty()) {
        return Some(true);
    }
    let companies = get("/v1/companies".into()).await?;
    let mut said = Vec::new();
    for id in companies["companies"].as_array()?.iter().filter_map(|c| c["id"].as_str()) {
        let tasks = get(format!("/v1/companies/{id}/tasks?status=RUNNING")).await;
        said.push(tasks.and_then(|t| Some(t["tasks"].as_array()?.iter().any(|t| began_since(t["started_at"].as_str(), since)))));
        if said.last() == Some(&Some(true)) {
            break;
        }
    }
    together(&said)
}

/// What all companies said together. One that did not answer is not one without work.
fn together(said: &[Option<bool>]) -> Option<bool> {
    if said.contains(&Some(true)) {
        return Some(true);
    }
    (!said.contains(&None)).then_some(false)
}

fn began_since(started: Option<&str>, since: &str) -> bool {
    started.and_then(stamp).is_some_and(|at| at >= since)
}

/// A time as the service writes it, `2026-12-24T15:04:05.678Z`, without its end. All of them have this one
/// form and this one zone, so the later one is also the greater text.
fn stamp(iso: &str) -> Option<&str> {
    let at = iso.strip_suffix('Z')?;
    let form = |(b, want): (u8, u8)| if want == b'0' { b.is_ascii_digit() } else { b == want };
    (at.len() == 23 && at.bytes().zip(*b"0000-00-00T00:00:00.000").all(form)).then_some(at)
}

fn start(app: AppHandle, awake: Awake) -> bool {
    let me = awake.clone();
    let mut asked: Option<Instant> = None;
    let asking = Arc::new(AtomicBool::new(false));
    let look = move |app: &AppHandle| {
        if asked.map_or(true, |at| at.elapsed() >= ASK) && !asking.swap(true, SeqCst) {
            asked = Some(Instant::now());
            let (app, me, asking) = (app.clone(), me.clone(), asking.clone());
            // On its own: a service that does not answer must not hold up the look every second.
            tauri::async_runtime::spawn(async move {
                me.answered(tokio::time::timeout(ASK, service_works(&app)).await.ok().flatten());
                asking.store(false, SeqCst);
            });
        }
        works(app)
    };
    let run = {
        let (awake, mut look) = (awake.clone(), look);
        move || awake.run(host::take, host::on_battery, || look(&app), |now| drop(app.emit_to(crate::MAIN_WINDOW_LABEL, "keep-awake://state", now)))
    };
    let started = std::thread::Builder::new().name("keep-awake".into()).spawn(run).is_ok();
    if !started {
        awake.inner().thread = false;
    }
    started
}

/// The setting: `Some` sets it, `None` only asks.
#[tauri::command]
pub fn keep_awake(app: AppHandle, window: WebviewWindow, awake: State<'_, Awake>, on: Option<bool>) -> Result<View, String> {
    if window.label() != crate::MAIN_WINDOW_LABEL {
        return Err("main window required".into());
    }
    if let Some(on) = on.filter(|_| host::SUPPORTED) {
        if awake.set(on) && !start(app, Awake::clone(&awake)) {
            awake.set(false);
            return Err("keep awake unavailable".into());
        }
    }
    let now = Awake::inner(&awake).now();
    Ok(View { supported: host::SUPPORTED, state: now, battery: now == Now::Awake && host::on_battery() })
}

/// The page has an answer on its way, or no longer.
#[tauri::command]
pub fn keep_awake_page(window: WebviewWindow, awake: State<'_, Awake>, busy: bool) -> Result<(), String> {
    if window.label() != crate::MAIN_WINDOW_LABEL {
        return Err("main window required".into());
    }
    awake.page(busy);
    Ok(())
}

#[cfg(not(target_os = "macos"))]
mod host {
    pub const SUPPORTED: bool = false;
    pub fn take() -> Option<super::Hold> {
        None
    }
    pub fn on_battery() -> bool {
        false
    }
}

#[cfg(target_os = "macos")]
mod host {
    use core_foundation::base::{CFRelease, CFTypeRef, TCFType};
    use core_foundation::string::{CFString, CFStringRef};

    pub const SUPPORTED: bool = true;

    // IOKit/pwr_mgt/IOPMLib.h and IOKit/ps/IOPowerSources.h
    const LEVEL_ON: u32 = 255;
    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithName(kind: CFStringRef, level: u32, name: CFStringRef, id: *mut u32) -> i32;
        fn IOPMAssertionRelease(id: u32) -> i32;
        fn IOPSCopyPowerSourcesInfo() -> CFTypeRef;
        fn IOPSGetProvidingPowerSourceType(snapshot: CFTypeRef) -> CFStringRef;
    }

    struct Assertion(u32);
    impl Drop for Assertion {
        fn drop(&mut self) {
            // SAFETY: a number this process got from the call below, given back once.
            unsafe { IOPMAssertionRelease(self.0) };
        }
    }

    /// Against the idle sleep of the system only. The screen is left alone.
    pub fn take() -> Option<super::Hold> {
        let (kind, name) = (CFString::from_static_string("PreventUserIdleSystemSleep"), CFString::from_static_string("Braavolabs: work is running"));
        let mut id = 0;
        // SAFETY: both strings and the out pointer live through the call.
        let done = unsafe { IOPMAssertionCreateWithName(kind.as_concrete_TypeRef(), LEVEL_ON, name.as_concrete_TypeRef(), &mut id) };
        (done == 0).then(|| Box::new(Assertion(id)) as super::Hold)
    }

    pub fn on_battery() -> bool {
        // SAFETY: the snapshot is ours to release; the type belongs to it and is copied before that.
        unsafe {
            let snapshot = IOPSCopyPowerSourcesInfo();
            if snapshot.is_null() {
                return false;
            }
            let kind = IOPSGetProvidingPowerSourceType(snapshot);
            let battery = !kind.is_null() && CFString::wrap_under_get_rule(kind) == "Battery Power";
            CFRelease(snapshot);
            battery
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicI32;

    use super::*;

    /// How many requests are held; each test has its own, because they run side by side.
    macro_rules! counted {
        ($count:ident, $take:ident) => {
            static $count: AtomicI32 = AtomicI32::new(0);
            fn $take() -> Option<Hold> {
                struct One;
                impl Drop for One {
                    fn drop(&mut self) {
                        $count.fetch_sub(1, SeqCst);
                    }
                }
                $count.fetch_add(1, SeqCst);
                Some(Box::new(One))
            }
        };
    }

    fn until(what: &str, mut ask: impl FnMut() -> bool) {
        let end = Instant::now() + Duration::from_secs(10);
        while !ask() {
            assert!(Instant::now() < end, "not in time: {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn nothing_is_held_without_the_setting_or_without_work() {
        counted!(HELD, take);
        let mut inner = Inner::default();
        inner.settle(true, take);
        assert_eq!((inner.now(), HELD.load(SeqCst)), (Now::Off, 0), "off until the person turns it on");
        inner.on = true;
        inner.settle(false, take);
        assert_eq!((inner.now(), HELD.load(SeqCst)), (Now::Idle, 0), "an open window is no work");
        inner.settle(true, take);
        inner.settle(true, take);
        assert_eq!((inner.now(), HELD.load(SeqCst)), (Now::Awake, 1), "one request, however long the work");
        inner.settle(false, take);
        assert_eq!((inner.now(), HELD.load(SeqCst)), (Now::Idle, 0), "given back with the end of the work");
        inner.settle(true, || None);
        assert_eq!(inner.now(), Now::Failed, "the system said no: never shown as awake");
        inner.settle(true, take);
        assert_eq!(inner.now(), Now::Awake);
        inner.ended = true;
        inner.settle(true, take);
        assert_eq!(HELD.load(SeqCst), 0);
    }

    #[test]
    fn the_word_of_the_page_runs_out() {
        let awake = Awake::default();
        awake.page(true);
        let now = Instant::now();
        assert!(awake.inner().leased(now));
        assert!(!awake.inner().leased(now + PAGE + LOOK), "a page that hangs");
        awake.page_gone();
        assert!(!awake.inner().leased(now), "a page that was loaded anew");
        awake.set(true);
        awake.page(true);
        awake.set(false);
        assert!(!awake.inner().leased(now), "turned off: an old word does not count when it is on again");
    }

    #[test]
    fn a_service_without_an_answer_takes_nothing_back() {
        let awake = Awake::default();
        let leased = || awake.inner().leased(Instant::now());
        awake.answered(Some(true));
        assert!(!leased(), "off");
        awake.set(true);
        awake.answered(Some(true));
        awake.answered(None);
        assert!(leased());
        assert!(!awake.inner().leased(Instant::now() + ANSWER + LOOK));
        awake.answered(Some(false));
        assert!(!leased());
    }

    #[test]
    fn a_look_that_breaks_off_holds_nothing() {
        counted!(HELD, take);
        let awake = Awake::default();
        awake.set(true);
        awake.page(true);
        let me = awake.clone();
        assert!(std::thread::spawn(move || me.run(take, || false, || true, |_| panic!("on purpose"))).join().is_err());
        assert_eq!(HELD.load(SeqCst), 0);
        assert!(awake.set(true), "it can be started again");
    }

    #[test]
    fn the_setting_and_the_end_of_the_app_release_at_once() {
        counted!(HELD, take);
        for end in [|a: &Awake| { a.set(false); }, Awake::close] {
            let awake = Awake::default();
            assert!(awake.set(true));
            assert!(!awake.set(true), "one thread");
            let me = awake.clone();
            let thread = std::thread::spawn(move || me.run(take, || false, || true, |_| {}));
            until("the request", || HELD.load(SeqCst) == 1);
            end(&awake);
            assert_eq!(HELD.load(SeqCst), 0, "without waiting for the thread");
            thread.join().unwrap();
            assert_eq!(HELD.load(SeqCst), 0);
        }
    }

    #[test]
    fn the_page_wakes_the_look_and_every_change_is_said_once() {
        counted!(HELD, take);
        let awake = Awake::default();
        awake.set(true);
        let said = Arc::new(Mutex::new(Vec::new()));
        let (me, heard) = (awake.clone(), said.clone());
        let thread = std::thread::spawn(move || me.run(take, || false, || false, |now| lock(&heard).push(now.state)));
        until("idle", || lock(&said).as_slice() == [Now::Idle]);
        awake.page(true);
        until("awake", || lock(&said).as_slice() == [Now::Idle, Now::Awake]);
        awake.page(false);
        until("idle again", || lock(&said).as_slice() == [Now::Idle, Now::Awake, Now::Idle]);
        assert_eq!(HELD.load(SeqCst), 0);
        awake.close();
        thread.join().unwrap();
        assert!(!awake.set(true), "the app ends: nothing starts any more");
    }

    #[test]
    fn a_task_that_was_cut_off_does_not_count() {
        for wrong in ["", "2026-12-24", "2026-12-24T15:04:05Z", "2026-12-24T15:04:05.678", "2026-12-24T15:04:05+03:00", "yesterday, late, in nightZ", "2026-12-24T15:04:05.67éZ"] {
            assert_eq!(stamp(wrong), None, "{wrong}");
        }
        let since = stamp("2026-12-24T15:04:25.678Z").unwrap();
        assert!(began_since(Some("2026-12-24T15:04:25.678Z"), since));
        assert!(began_since(Some("2026-12-24T15:04:30.000Z"), since));
        assert!(began_since(Some("2027-01-01T00:00:00.000Z"), since));
        assert!(!began_since(Some("2026-12-24T15:03:59.000Z"), since), "from before the last start");
        assert!(!began_since(Some("2026-12-24T15:04:05.000Z"), since), "cut off in the minute of the last start");
        assert!(!began_since(None, since));
    }

    #[test]
    fn a_company_that_does_not_answer_is_not_one_without_work() {
        assert_eq!(together(&[]), Some(false));
        assert_eq!(together(&[Some(false), Some(false)]), Some(false));
        assert_eq!(together(&[Some(false), None]), None);
        assert_eq!(together(&[None, Some(true)]), Some(true));
    }

    #[test]
    fn nothing_is_asked_once_the_setting_is_off() {
        let awake = Awake::default();
        assert!(awake.set(true));
        awake.set(false);
        awake.run(|| None, || false, || panic!("asked"), |_| {});
        assert!(awake.set(true), "a new start needs a new thread");
    }

    /// The real request of the system: `pmset -g assertions` names it. Nothing else is touched.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_system_takes_the_request_and_gets_it_back() {
        let mine = || {
            let said = std::process::Command::new("/usr/bin/pmset").args(["-g", "assertions"]).output().unwrap().stdout;
            let me = format!("pid {}(", std::process::id());
            String::from_utf8_lossy(&said).lines().any(|l| l.contains(&me) && l.contains("PreventUserIdleSystemSleep"))
        };
        assert!(!mine());
        let held = host::take().expect("the system takes it");
        assert!(mine());
        drop(held);
        assert!(!mine());
        host::on_battery();
    }
}
