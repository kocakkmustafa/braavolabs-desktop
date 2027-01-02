//! One native step and its way out. A stop does not wait for a call that macOS has not answered: the
//! caller is told at once, and a late answer is thrown away and never leads to an act.
//!
//! The rule that carries it: `go` is asked directly before every input, and between its yes and the input
//! no question to the system is asked. `close` and `go` exclude each other, so after `close` it is certain
//! whether an input began, and none begins later.

use crate::computer_review::{SLOW, STOPPED};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// How long a step may be without a sign of life: from its start to its first input, and between two inputs.
pub const LIMIT: Duration = Duration::from_secs(20);
/// How soon a stop is seen while a call hangs. The stop itself holds from the moment it was pressed.
const LOOK: Duration = Duration::from_millis(50);

struct Inner {
    begun: bool,
    over: bool,
    sign: Instant,
}

pub struct Step(Mutex<Inner>);

impl Default for Step {
    fn default() -> Self {
        Step(Mutex::new(Inner { begun: false, over: false, sign: Instant::now() }))
    }
}

impl Step {
    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The last question before an input. `still` is told whether an input began before, and reads only
    /// what this process knows: it never asks the system. After a yes the input counts as begun.
    pub fn go(&self, still: impl FnOnce(bool) -> Result<(), String>) -> Result<(), String> {
        let mut inner = self.inner();
        if inner.over { return Err(STOPPED.into()); }
        still(inner.begun)?;
        inner.begun = true;
        inner.sign = Instant::now();
        Ok(())
    }

    /// The same question before something that is no input, such as bringing an app to the front.
    pub fn may(&self, still: impl FnOnce(bool) -> Result<(), String>) -> Result<(), String> {
        let inner = self.inner();
        if inner.over { return Err(STOPPED.into()); }
        still(inner.begun)
    }

    /// Something may have been sent.
    pub fn begun(&self) -> bool {
        self.inner().begun
    }

    /// From here on nothing is sent.
    pub fn close(&self) {
        self.inner().over = true;
    }

    fn silent(&self) -> Duration {
        self.inner().sign.elapsed()
    }
}

/// The answer of `work`, or an end without it: as soon as nobody wants the step any more, or when it gave
/// no sign of life for `limit`. Then the step is closed first, and the thread is left to itself.
pub async fn watched<T>(step: &Step, work: impl std::future::Future<Output = Result<T, String>>, wanted: impl Fn() -> bool, limit: Duration) -> Result<T, String> {
    let mut work = std::pin::pin!(work);
    loop {
        if let Ok(done) = tokio::time::timeout(LOOK, &mut work).await { return done; }
        let why = if !wanted() { STOPPED } else if step.silent() >= limit { SLOW } else { continue };
        step.close();
        return Err(why.into());
    }
}

/// What `ask` answers within `limit`. It runs on a thread of its own, which is left behind when it hangs.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn within<T: Send + 'static>(limit: Duration, ask: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (answer, found) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new().name("computer-ask".into()).spawn(move || { let _ = answer.send(ask()); }).ok()?;
    found.recv_timeout(limit).ok()
}

/// How a small program of the system ended. `None`: it did not start, or not end in time; then it is ended.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn ran(command: &mut Command, limit: Duration) -> Option<ExitStatus> {
    ended(command.stdin(Stdio::null()).spawn().ok()?, limit).map(|(status, _)| status)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn ended(mut child: Child, limit: Duration) -> Option<(ExitStatus, Child)> {
    let until = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some((status, child)),
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
            _ => break,
        }
    }
    let _ = child.kill();
    // Collected beside: a process that does not go would hold up the caller after all.
    std::thread::spawn(move || { let _ = child.wait(); });
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};
    use std::sync::{mpsc, Arc};

    /// A step as `native_action` does it: a slow question to the system, then the last question, then the act.
    #[allow(clippy::type_complexity)]
    fn step_behind(step: &Arc<Step>, inputs: u32) -> (mpsc::Sender<()>, Arc<AtomicU32>, std::thread::JoinHandle<Result<(), String>>, tokio::sync::oneshot::Receiver<Result<(), String>>) {
        let (answer, system) = mpsc::channel::<()>();
        let (tell, told) = tokio::sync::oneshot::channel();
        let (sent, worker, count) = (Arc::new(AtomicU32::new(0)), step.clone(), inputs);
        let acts = sent.clone();
        let thread = std::thread::spawn(move || {
            let out = (0..count).try_for_each(|_| {
                let _ = system.recv(); // hangs until the system answers
                worker.go(|_| Ok(()))?;
                acts.fetch_add(1, SeqCst);
                Ok(())
            });
            let _ = tell.send(out.clone());
            out
        });
        (answer, sent, thread, told)
    }
    async fn answer(told: tokio::sync::oneshot::Receiver<Result<(), String>>) -> Result<(), String> {
        told.await.unwrap()
    }

    #[test]
    fn a_stop_does_not_wait_for_a_call_that_never_answers_and_a_late_answer_does_nothing() {
        tauri::async_runtime::block_on(async {
            let step = Arc::new(Step::default());
            let (system, sent, thread, told) = step_behind(&step, 1);
            let wanted = Arc::new(AtomicBool::new(true));
            let stop = wanted.clone();
            std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(100)); stop.store(false, SeqCst); });
            let began = Instant::now();
            let out = watched(&step, answer(told), || wanted.load(SeqCst), Duration::from_secs(60)).await;
            assert_eq!(out, Err(STOPPED.to_string()));
            assert!(began.elapsed() < Duration::from_secs(5) && !step.begun(), "nothing was sent, and that is certain");
            system.send(()).unwrap(); // now it answers
            assert_eq!(thread.join().unwrap(), Err(STOPPED.to_string()));
            assert!(sent.load(SeqCst) == 0 && !step.begun());
        });
    }

    #[test]
    fn a_stop_in_the_middle_ends_the_rest_and_says_that_something_was_sent() {
        tauri::async_runtime::block_on(async {
            let step = Arc::new(Step::default());
            let (system, sent, thread, told) = step_behind(&step, 3);
            system.send(()).unwrap();
            while sent.load(SeqCst) == 0 { std::thread::sleep(Duration::from_millis(5)); }
            assert_eq!(watched(&step, answer(told), || false, Duration::from_secs(60)).await, Err(STOPPED.to_string()));
            assert!(step.begun());
            for _ in 0..2 { let _ = system.send(()); }
            assert!(thread.join().unwrap().is_err());
            assert_eq!(sent.load(SeqCst), 1);
        });
    }

    #[test]
    fn a_call_that_never_answers_has_a_limit_and_each_input_begins_it_anew() {
        tauri::async_runtime::block_on(async {
            let step = Arc::new(Step::default());
            let (system, sent, thread, told) = step_behind(&step, 1);
            assert_eq!(watched(&step, answer(told), || true, Duration::from_millis(150)).await, Err(SLOW.to_string()));
            system.send(()).unwrap();
            assert!(thread.join().unwrap().is_err() && sent.load(SeqCst) == 0);
            let step = Step::default();
            std::thread::sleep(Duration::from_millis(60));
            step.go(|begun| { assert!(!begun); Ok(()) }).unwrap();
            assert!(step.silent() < Duration::from_millis(50));
            step.go(|begun| { assert!(begun); Ok(()) }).unwrap();
            let step = Step::default();
            assert!(step.go(|_| Err("no".into())).is_err() && !step.begun(), "a no is no input");
            assert!(step.may(|_| Ok(())).is_ok() && !step.begun(), "nor is an app that comes to the front");
            step.close();
            assert_eq!(step.may(|_| Ok(())), Err(STOPPED.to_string()));
        });
    }

    #[test]
    fn an_answer_in_time_is_the_answer() {
        tauri::async_runtime::block_on(async {
            assert_eq!(watched(&Step::default(), async { Ok(7) }, || false, Duration::ZERO).await, Ok(7));
        });
    }

    #[test]
    fn a_question_that_hangs_is_left_behind() {
        let (hold, held) = mpsc::channel::<()>();
        assert_eq!(within(Duration::from_millis(50), move || { let _ = held.recv(); 1 }), None);
        assert_eq!(within(Duration::from_secs(5), || 2), Some(2));
        drop(hold);
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_hangs_is_ended() {
        let began = Instant::now();
        assert!(ran(Command::new("/bin/sleep").arg("30"), Duration::from_millis(100)).is_none());
        assert!(began.elapsed() < Duration::from_secs(5));
        assert!(ran(&mut Command::new("/usr/bin/true"), Duration::from_secs(10)).is_some_and(|s| s.success()));
    }

    /// Input needs a real screen, so what stands directly before each one is pinned in the source.
    #[test]
    fn nothing_is_asked_of_the_system_between_the_last_question_and_an_input() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        let native = lib.split_once("\nfn native_action(").unwrap().1.split_once("\nasync fn computer_dispatch(").unwrap().0;
        let go = native.split_once("let known = |begun: bool| -> Result<(), String> {").unwrap().1.split_once("\n            };\n").unwrap().0;
        for needed in ["in_time(until)?", "may_go_on()?", "is_open(&o.call)", "in_session(&session_id", "pid_of(&target) != started.tried", ".now() != since"] {
            assert!(go.contains(needed), "{needed}");
        }
        assert!(!go.contains("host::") && !go.contains("computer_allow") && !go.replace("computer_review::STOPPED", "").contains("computer_review"), "it never asks the system");
        assert!(native.contains("let go = || step.go(known);") && native.contains("let may = || step.may(known);"));
        // Nor before an app is brought to the front, and a thread that was left behind is refused everywhere.
        assert!(native.split_once("let current = || -> Result<(), String> {").unwrap().1.trim_start().starts_with("step.may(|_| Ok(()))?;"));
        assert!(native.contains("host::bring_forward_pid(open, started.asked, may)") && native.contains("host::bring_forward(&target, may)"));
        let host = include_str!("computer.rs").replace("\r\n", "\n");
        let body = host.split_once("pub fn bring_forward(").unwrap().1.split_once("\n    }\n").unwrap().0;
        assert!(body.split_once("if !ran(").unwrap().0.trim_end().ends_with("may()?;"));
        // One process: the way there asks before each of its steps, see its own test.
        assert!(host.split_once("pub fn bring_forward_pid(").unwrap().1.split_once("\n    }\n").unwrap().0.contains("super::forward_through(asked, &may, || front(pid),"));
        // This app comes forward itself only in a step with a yes of its own: a token, or a signed effect.
        let (tokens, signed) = lib.split_once("\nasync fn dispatch_checked(").unwrap().1.split_once("\nasync fn computer_effect_apply(").unwrap();
        assert_eq!((tokens.matches("asked: token.is_some(),").count(), signed.matches("asked: true,").count(), lib.matches("asked: true,").count()), (1, 1, 1));
        for input in ["deliver.click(", "deliver.type_text(", "deliver.key(", "deliver.scroll("] {
            assert_eq!(native.matches(input).count(), 1, "{input}");
            assert!(native.split_once(input).unwrap().1.split_once(")?;\n                    Ok(ComputerOut").unwrap().0.ends_with(", go"), "{input}");
        }
        let focus = include_str!("computer_focus.rs").replace("\r\n", "\n");
        let mac = focus.split_once("\nmod mac {").unwrap().1.split_once("\n#[cfg(test)]\nmod tests {").unwrap().0;
        assert!(mac.contains("Deliver::Hid(_) => host::click(x, y, kind, || { current()?; go() }),"));
        assert!(mac.contains("return host::type_text(text, current, |s| {") && mac.contains(" go() });"));
        assert!(mac.contains("go()?;\n                    host::key(press)\n"));
        assert!(mac.contains("Deliver::Hid(_) => { go()?; host::scroll(x, y, dx, dy) }"));
        assert_eq!(mac.matches("post_to_pid(").count(), 1);
        // Both ways to act wait for the answer of the system only under `watched`.
        assert_eq!(lib.matches("computer_step::watched(").count(), 2);
    }

    /// The other two systems do ask something before every part of a text; the last question comes behind that.
    #[test]
    fn a_text_on_windows_and_linux_asks_last_right_before_it_is_sent() {
        let body = |source: &str| source.replace("\r\n", "\n").split_once("\npub fn type_text(").unwrap().1.split_once("\n}\n").unwrap().0.to_string();
        let linux = body(include_str!("computer_x11.rs"));
        let (before, after) = linux.split_once("go().map_err(|why| rest_refused(sent.get(), &why))?;\n").expect("asked for every character");
        assert!(before.split_once("for c in part.chars() {").unwrap().1.contains("here.still()"));
        assert!(after.trim_start().starts_with("x.alone(|| {"));
        // `type_each` asks for every character: still, the window in front, go, send (its own tests, computer.rs).
        let windows = body(include_str!("computer_windows.rs"));
        assert!(windows.contains("super::type_each(text, front_window, focused, current, still_at, go, |c| {"));
        assert_eq!((windows.matches("send(&events)?;").count(), windows.matches("SendInput").count()), (1, 0));
        let asks = include_str!("computer_windows.rs").replace("\r\n", "\n").split_once("\nfn still_at(").unwrap().1.split_once("\n}\n").unwrap().0.to_string();
        let order = ["may_send()?;", "focused().ok_or(MOVED)?;", "Err(PASSWORD.into())", "now.element != was.element", "nothing_held()"].map(|s| asks.find(s).expect(s));
        assert!(order.windows(2).all(|two| two[0] < two[1]), "{order:?}");
    }

    /// The trial app is noted before anything that can be slow, in both ways to act.
    #[test]
    fn an_app_that_is_stopped_before_its_step_begins_is_not_the_app_of_that_step() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        for command in ["\nasync fn dispatch_checked(", "\nasync fn computer_effect_apply("] {
            let body = lib.split_once(command).unwrap().1.split_once("\n}\n").unwrap().0;
            let noted = body.find(".pid_of(&input.app)").expect(command);
            for slow in ["computer_allow(&app)", "host::accessibility_granted()", "background_line(&app"] {
                assert!(noted < body.find(slow).expect(slow), "{command} {slow}");
            }
        }
    }
}
