//! BIL-04: does the main thread of Braavolabs still answer? Every button of the window goes through it.
//! While it hangs, "Stop the app" cannot reach native at all, so the trial must not wait for it: the
//! thread that watches the app asks this pulse and ends the app by itself.

use core_foundation::runloop::{kCFRunLoopCommonModes, CFRunLoopAddSource, CFRunLoopGetMain, CFRunLoopSourceContext, CFRunLoopSourceCreate, CFRunLoopSourceSignal, CFRunLoopWakeUp};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

/// With the end of the process this stays below the 5 s that a stop may take.
pub const LIMIT: Duration = Duration::from_secs(3);
/// One look counts at most this much: when all of Braavolabs stood still, the main thread gets its time too.
const LOOK: Duration = Duration::from_millis(500);

pub struct Pulse {
    ask: Box<dyn Fn() + Send>,
    answered: Arc<AtomicBool>,
    waited: Duration,
    last: Option<Instant>,
}

impl Pulse {
    /// `ask` puts a question; whoever answers it sets `answered`.
    pub fn new(ask: impl Fn() + Send + 'static, answered: Arc<AtomicBool>) -> Self {
        answered.store(true, SeqCst);
        Pulse { ask: Box::new(ask), answered, waited: Duration::ZERO, last: None }
    }

    /// `true` once a question stayed without an answer for `LIMIT`.
    pub fn lost(&mut self, now: Instant) -> bool {
        let step = self.last.map_or(Duration::ZERO, |last| now.saturating_duration_since(last).min(LOOK));
        self.last = Some(now);
        if self.answered.swap(false, SeqCst) {
            self.waited = Duration::ZERO;
            (self.ask)();
            return false;
        }
        self.waited += step;
        self.waited >= LIMIT
    }

    /// Of the main thread. A source of its run loop, in the modes that also run under a menu, a dialog
    /// or a window being resized; a timer would be slowed down when Braavolabs is in the background.
    pub fn of_main_thread() -> Self {
        static ANSWERED: OnceLock<Arc<AtomicBool>> = OnceLock::new();
        static SOURCE: OnceLock<usize> = OnceLock::new();
        extern "C" fn answer(_: *const c_void) {
            if let Some(answered) = ANSWERED.get() { answered.store(true, SeqCst); }
        }
        let answered = ANSWERED.get_or_init(Default::default).clone();
        let source = *SOURCE.get_or_init(|| {
            // SAFETY: the context is copied by the call and holds nothing but a function. The source is
            // made once and never freed.
            unsafe {
                let mut context = CFRunLoopSourceContext {
                    version: 0, info: std::ptr::null_mut(), retain: None, release: None, copyDescription: None, equal: None, hash: None,
                    schedule: None, cancel: None, perform: answer,
                };
                let source = CFRunLoopSourceCreate(std::ptr::null(), 0, &mut context);
                if !source.is_null() { CFRunLoopAddSource(CFRunLoopGetMain(), source, kCFRunLoopCommonModes); }
                source as usize
            }
        });
        Pulse::new(move || {
            // SAFETY: both calls may come from any thread, and the source lives for ever. Without a source
            // nobody answers, and the trial ends: it never runs unwatched.
            unsafe {
                if source != 0 { CFRunLoopSourceSignal(source as _); }
                CFRunLoopWakeUp(CFRunLoopGetMain());
            }
        }, answered)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked() -> (Pulse, Arc<AtomicBool>, Arc<AtomicBool>) {
        let (question, answer) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
        let put = question.clone();
        (Pulse::new(move || put.store(true, SeqCst), answer.clone()), question, answer)
    }

    #[test]
    fn it_is_lost_only_after_three_seconds_without_an_answer() {
        let (mut pulse, question, answer) = asked();
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        for round in 0..100 {
            assert!(!pulse.lost(at(round * 100)), "{round}");
            assert!(question.swap(false, SeqCst), "asked again after each answer");
            answer.store(true, SeqCst);
        }
        assert!(!pulse.lost(at(10_000)));
        for round in 1..30 { assert!(!pulse.lost(at(10_000 + round * 100)), "{round}"); }
        assert!(pulse.lost(at(13_000)));
        answer.store(true, SeqCst);
        assert!(!pulse.lost(at(13_100)), "it came back");
    }

    #[test]
    fn a_pause_of_all_of_braavolabs_is_not_a_hanging_main_thread() {
        let (mut pulse, _, answer) = asked();
        let start = Instant::now();
        assert!(!pulse.lost(start));
        assert!(!pulse.lost(start + Duration::from_secs(60)), "nobody could answer meanwhile");
        answer.store(true, SeqCst);
        assert!(!pulse.lost(start + Duration::from_secs(61)));
    }

    /// In a test nobody runs the loop of the main thread, so its real source gets no answer.
    #[test]
    fn a_main_thread_that_does_not_run_its_loop_is_lost() {
        let mut pulse = Pulse::of_main_thread();
        let start = Instant::now();
        assert!((0..100).any(|round| pulse.lost(start + Duration::from_millis(round * 100))));
    }
}
