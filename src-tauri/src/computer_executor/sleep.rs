//! MOB-05: this computer goes to sleep, or is awake again. Contract: platform `executor-contract.md`,
//! "Sleep and wake".
//!
//! Before the sleep the turn is stopped, as with Stop: work nobody began is dropped here, whatever
//! the network does. Then the server is told, signed by the computer's key for the assignment of that
//! turn, so that the phone does not say "working". After it the server is told that the computer is
//! awake; that revives nothing. Without a turn nothing is sent.
//!
//! OFF with the rest of the executor: without a pinned dispatch key nothing listens to the system.

use tokio::task::JoinHandle;

use super::*;

/// How long the sleep waits for the server. The system allows 30 s.
const SAY: Duration = Duration::from_secs(3);
/// After waking the network needs a while.
const WAKE_TRIES: u32 = 20;
const WAKE_APART: Duration = Duration::from_secs(3);

/// The turn the last sleep was told about, until the wake is told.
#[derive(Clone, Default)]
pub struct Power(Arc<Mutex<Option<Told>>>, Arc<AtomicU64>);

struct Told {
    turn: Arc<Turn>,
    /// Still on its way when the computer fell asleep. `false`: the server refused it.
    pending: Option<JoinHandle<bool>>,
}

impl Turn {
    async fn power(&self, event: &str, limit: Duration) -> Option<u16> {
        let first = self.power_once(event, limit).await;
        // A lost race with a heartbeat in the server's database is the same 409 as a refusal: send once more.
        if first != Some(409) {
            return first;
        }
        tokio::time::sleep(RETRY).await;
        self.power_once(event, limit).await
    }
    async fn power_once(&self, event: &str, limit: Duration) -> Option<u16> {
        let assignment = self.assignment();
        let body = self.signed(&self.connection, "power", &[json!(1), json!(assignment), json!(event)], json!({ "v": 1, "assignmentId": assignment, "event": event }))?;
        call(&*self.port, "POST", "/power".into(), Some(body), limit).await.map(|(status, _)| status)
    }
}

impl ExecutorState {
    /// Stop the turn, then say that this computer goes to sleep. Returns within [`SAY`].
    pub async fn sleeping(&self, power: &Power) {
        power.1.fetch_add(1, SeqCst); // a wake that is still being told is no longer true
        let turn = self.current().filter(|t| !t.over() && !t.lost.load(SeqCst) && !t.assignment().is_empty());
        self.stop();
        let Some(turn) = turn else { return };
        let telling = turn.clone();
        // On its own: a request that is cut off here could lose a sign-in token that was just renewed.
        // No answer proves nothing, so only a refusal means that the server knows of no sleep.
        let mut sent = tokio::spawn(async move { telling.power("sleep", SAY).await.map_or(true, |status| status == 200) });
        let pending = match tokio::time::timeout(SAY, &mut sent).await {
            Ok(Ok(true)) => None,
            Ok(_) => return,
            Err(_) => Some(sent),
        };
        *lock(&power.0) = Some(Told { turn, pending });
    }
}

impl Power {
    /// Say that this computer is awake again, if it said that it sleeps.
    pub async fn woke(&self) {
        let since = self.1.load(SeqCst);
        let Some(Told { turn, pending }) = lock(&self.0).take() else { return };
        // The wake must not overtake the sleep.
        if let Some(sent) = pending {
            if !sent.await.unwrap_or(true) {
                return;
            }
        }
        for _ in 0..WAKE_TRIES {
            if self.1.load(SeqCst) != since {
                lock(&self.0).get_or_insert(Told { turn, pending: None }); // asleep again: told at the next wake
                return;
            }
            if turn.power("wake", NORMAL).await.is_some() {
                return;
            }
            tokio::time::sleep(WAKE_APART).await;
        }
    }
}

/// Listen to the system's sleep and wake for as long as the app runs. `sleeps`: done first, right
/// before the computer sleeps. `false`: it cannot be done here.
#[cfg(target_os = "macos")]
pub fn listen(executor: ExecutorState, sleeps: impl Fn() + Send + 'static) -> bool {
    std::thread::Builder::new().name("power".into()).spawn(move || host::run(executor, Power::default(), Box::new(sleeps))).is_ok()
}

#[cfg(target_os = "macos")]
mod host {
    use std::ffi::c_void;

    use core_foundation::base::TCFType;
    use core_foundation::runloop::{kCFRunLoopDefaultMode, CFRunLoop, CFRunLoopSource, CFRunLoopSourceRef};

    use super::*;

    // IOKit/pwr_mgt/IOPMLib.h and IOKit/IOMessage.h
    const CAN_SLEEP: u32 = 0xe000_0270;
    const WILL_SLEEP: u32 = 0xe000_0280;
    const POWERED_ON: u32 = 0xe000_0300;
    type Callback = extern "C" fn(*mut c_void, u32, u32, *mut c_void);

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IORegisterForSystemPower(refcon: *mut c_void, port: *mut *mut c_void, callback: Callback, notifier: *mut u32) -> u32;
        fn IONotificationPortGetRunLoopSource(port: *mut c_void) -> CFRunLoopSourceRef;
        fn IOAllowPowerChange(root: u32, id: isize) -> i32;
    }

    struct Listener {
        executor: ExecutorState,
        power: Power,
        sleeps: Box<dyn Fn() + Send>,
        root: u32,
    }

    /// Called on the thread of [`run`] only, one message after the other.
    extern "C" fn message(refcon: *mut c_void, _service: u32, kind: u32, argument: *mut c_void) {
        // SAFETY: `refcon` is the listener that `run` leaked; it is only read once registered.
        let me = unsafe { &*(refcon as *const Listener) };
        match kind {
            WILL_SLEEP => {
                (me.sleeps)();
                tauri::async_runtime::block_on(me.executor.sleeping(&me.power));
                (me.sleeps)(); // and what was allowed in the moment before the turn was stopped
                allow(me.root, argument);
            }
            // Never a reason to keep the computer awake.
            CAN_SLEEP => allow(me.root, argument),
            POWERED_ON => {
                let power = me.power.clone();
                tauri::async_runtime::spawn(async move { power.woke().await });
            }
            _ => {}
        }
    }

    fn allow(root: u32, argument: *mut c_void) {
        // SAFETY: the id is the one of the message being answered; it is a number, not an address.
        unsafe { IOAllowPowerChange(root, argument as isize) };
    }

    pub fn run(executor: ExecutorState, power: Power, sleeps: Box<dyn Fn() + Send>) {
        let me = Box::into_raw(Box::new(Listener { executor, power, sleeps, root: 0 }));
        let (mut port, mut notifier) = (std::ptr::null_mut(), 0u32);
        // SAFETY: the out pointers live through the call, and the listener is never freed. Messages
        // come only from the run loop below, so `root` is written before anybody reads it.
        unsafe {
            let root = IORegisterForSystemPower(me.cast(), &mut port, message, &mut notifier);
            if root == 0 || port.is_null() {
                return;
            }
            (*me).root = root;
            let source = CFRunLoopSource::wrap_under_get_rule(IONotificationPortGetRunLoopSource(port));
            CFRunLoop::get_current().add_source(&source, kCFRunLoopDefaultMode);
        }
        CFRunLoop::run_current();
    }
}
