//! BIL-02 d: the desktop executor client. Contract: platform
//! `packages/api/src/modules/run/executor-contract.md`, "Daemon client duties" and "HTTP transport".
//!
//! Everything that carries authority is native: the computer key, the signed statements, the read of
//! the released work and its clock, the outcome and the signed settlement. The webview only names the
//! run step the user started here and drives the turn; it never supplies the work or an outcome.
//!
//! Rule for every doubt: before the input, do nothing and do not settle; after it may have started,
//! settle only what is known. An effect id is written to disk before the input
//! ([`crate::computer_dispatch::spend_once`]) and a lost settlement reply is resolved by resending or
//! reading back, never by a second input.
//!
//! OFF: no dispatch key is pinned, so the commands refuse before they read a key or send anything.
//! With the switch of [`caller`] (EK1-06) this computer's key can be made and forgotten even then.

pub mod awake;
pub mod caller;
pub mod key;
#[cfg_attr(not(any(test, target_os = "macos")), allow(dead_code))] // only macOS says that it goes to sleep
pub mod sleep;

use std::fs;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::computer_dispatch::{self as dispatch, Deadline, Executor, Pin as DispatchPin, Work};
use crate::computer_frame::Picture;
use crate::computer_look::{Look, Sight, Why};
use crate::computer_review::{Place, Review, NOT_BEHIND, TOO_LONG, UNSHOWN};
use key::Identity;

pub type Later<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The answer to one ask for the phone grant.
#[derive(Clone, Debug, PartialEq)]
pub enum Ask {
    /// The phone was asked: never ask again for this effect. With the review it shows, unless the
    /// step is a click.
    Sent(Option<Box<Review>>),
    /// Not asked, or the server refused, for a reason it does not name.
    Refused,
    /// The server says that the review is longer than a phone may be shown: asking again is no use.
    TooLong,
    /// Nobody knows. Only the same request may be repeated: the server takes a request id once.
    Unknown,
}

/// The capture this computer holds of an app, as the platform names it (`POST /assignments/:id/click`).
/// The picture itself is not sent with it: it goes its own way, and is never written anywhere.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Shown {
    pub computer_session_id: String,
    pub window_id: u32,
    pub window_title: String,
    pub revision: u64,
    pub png_sha256: String,
    pub points_width: u32,
    pub points_height: u32,
    pub age_ms: u64,
    /// BIL-07: the click will not take the focus. The phone says so, and the yes is for that only.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub background: bool,
    #[serde(skip)]
    pub picture: Option<Picture>,
}

/// The phone was asked about a point: its question, and the point for the person here.
#[derive(Clone, Debug, PartialEq)]
pub struct Asked {
    pub approval_id: String,
    pub point: Point,
}

/// Whether this is the id of a phone question. It becomes part of what is sent and compared.
fn is_approval(id: &str) -> bool {
    id.strip_prefix("p16_").is_some_and(dispatch::is_uuid)
}

/// The point the phone is asked about, for the person at this computer.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Point {
    pub app: String,
    pub x: u32,
    pub y: u32,
}

/// The network, the clocks and the live control session. Tests bring their own.
pub trait Port: Send + Sync {
    /// One request below `/executor/v1`. `None` = no answer.
    fn call<'a>(&'a self, method: &'static str, path: String, body: Option<Value>, limit: Duration) -> Later<'a, Option<(u16, Value)>>;
    /// The same, but nothing leaves once `wanted` is false, also when the request has to be sent again.
    fn call_while<'a>(&'a self, method: &'static str, path: String, body: Option<Value>, limit: Duration, wanted: &'a (dyn Fn() -> bool + Send + Sync)) -> Later<'a, Option<(u16, Value)>> {
        Box::pin(async move { if wanted() { self.call(method, path, body, limit).await } else { None } })
    }
    /// Ask the owner's phone for the execution grant of this assignment's effect. `place`: where a
    /// text, keys or a scroll would go; none for a click.
    fn ask<'a>(&'a self, assignment: &'a str, request: &'a str, place: Option<&'a Place>) -> Later<'a, Ask>;
    /// Ask the owner's phone whether the point an agent named is the one to click, on this capture.
    /// `Err(true)`: refused before the phone was asked. `Err(false)`: nobody knows.
    fn ask_click<'a>(&'a self, assignment: &'a str, request: &'a str, shown: &'a Shown) -> Later<'a, Result<Asked, bool>>;
    /// Give the phone the picture its question is about. `Some(true)`: it can open it. `Some(false)`:
    /// not taken, for example because the phone has not opened the question. `None`: nobody knows.
    fn deposit<'a>(&'a self, approval: &'a str, picture: &'a Picture) -> Later<'a, Option<bool>>;
    /// Take the picture back. `false`: nobody confirmed it.
    fn revoke<'a>(&'a self, approval: &'a str) -> Later<'a, bool>;
    /// The phone has the picture: say so on this screen.
    fn seen(&self) {}
    /// The supervised capture of `app` that a click could still use.
    fn capture(&self, app: &str) -> Result<Shown, &'static str>;
    /// Where an input for `app` would go now, read from the system.
    fn place(&self, app: &str, op: &str) -> Result<Place, &'static str>;
    /// Show the user here what the phone shows. `false`: it could not be shown.
    fn show(&self, review: &Review) -> bool;
    /// The same account is signed in and the user's control session still runs.
    fn live(&self) -> bool;
    /// A phone is connected that could be asked. Without one a claim would only use the attempt up.
    fn phone(&self) -> bool {
        true
    }
    /// EK1-06: this build proves to the server which app is calling.
    fn caller(&self) -> bool {
        false
    }
    /// Something other than a step uses the key in this build.
    fn uses_key(&self) -> bool {
        self.caller()
    }
    /// The agent's own look: ask the person here where that is needed, then take the picture or have the
    /// app opened. `follow`: nobody pressed start, so only a yes that still holds counts. `wanted`: false
    /// once the answer is no use any more.
    fn sight<'a>(&'a self, _ask: &'a LookAsk, _follow: bool, _wanted: &'a (dyn Fn() -> bool + Send + Sync)) -> Later<'a, Sight> {
        Box::pin(async { Sight::NotShown })
    }
    /// A yes the person gave here covers this look too.
    fn may_follow(&self, _ask: &LookAsk) -> bool {
        false
    }
    /// The yes this picture was taken under still holds.
    fn still(&self, _ask: &LookAsk) -> bool {
        false
    }
    /// The server has the picture, or without `sure` it may have it: keep the same bytes for the report
    /// on this computer.
    fn keep(&self, _ask: &LookAsk, _look: &Look, _sure: bool) {}
    /// The key counts from now on, or signs nothing any more: whoever holds a copy reads it again.
    fn key_changed(&self) {}
    fn wall_ms(&self) -> u64 {
        dispatch::wall_ms()
    }
    fn mono(&self) -> Instant {
        tokio::time::Instant::now().into_std()
    }
}

const NORMAL: Duration = Duration::from_secs(10);
/// Leaves time for another try when one stalls: a report within the lease, or the read within the
/// 15 s in which the server repeats released work.
const REPORT_LIMIT: Duration = Duration::from_millis(4_500);
const RETRY: Duration = Duration::from_millis(500);
const BEATS_APART: u32 = 10; // × RETRY = 5 s
const LEASE_MS: u64 = 15_000;
/// How long to wait for the dispatch and the phone. The server's grant ends after 5 min.
const WAIT: Duration = Duration::from_secs(360);
/// A click needs a preview younger than this (`Session::take_preview`): a later yes is no use.
const CLICK_WAIT: Duration = Duration::from_secs(60);

/// How often the picture is offered. The phone cannot have it before it has opened the question.
const OFFER_EVERY: u32 = 6; // × RETRY = 3 s
pub const NO_PICTURE: &str = "the phone did not have the picture of this window";

/// An answer, or `None` when there was none or it proves nothing.
async fn call(port: &dyn Port, method: &'static str, path: String, body: Option<Value>, limit: Duration) -> Option<(u16, Value)> {
    port.call(method, path, body, limit).await.filter(answered)
}

fn answered((status, _): &(u16, Value)) -> bool {
    *status < 500 && *status != 408 && *status != 429
}

fn uuid_text(b: &[u8]) -> String {
    let h = dispatch::hex(b);
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

fn random_uuid() -> Result<String, &'static str> {
    use ring::rand::SecureRandom;
    let mut b = [0u8; 16];
    ring::rand::SystemRandom::new().fill(&mut b).map_err(|_| "no random numbers")?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    Ok(uuid_text(&b))
}

pub(crate) fn row_id(s: &str) -> bool {
    (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Offer {
    run_id: String,
    step_id: String,
    attempt: String,
    session_id: String,
    revision: u64,
    about: About,
}

/// What the server says about an offer, for the user to read. Not signed: it decides nothing, and
/// the work that is released later is checked on its own.
#[derive(Deserialize, Clone, PartialEq, Debug)]
#[serde(deny_unknown_fields)]
struct About {
    task: String,
    step: String,
    effect: Option<AboutEffect>,
    #[serde(default)]
    look: Option<AboutLook>,
}

/// Which look the agent asks for. The server says it; the question here shows it to the person.
#[derive(Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AboutLook {
    run_id: String,
    attempt: String,
    window: Option<String>,
    number: Option<u32>,
    provider: Option<String>,
}

/// One look, or the wish to have an app opened, in words that can be shown in full.
#[derive(Clone, Debug, PartialEq)]
pub struct LookAsk {
    /// The run and the attempt of the step that asks.
    pub run_id: String,
    pub attempt: String,
    pub step: String,
    pub app: String,
    /// The number of the picture and the company it goes to. `None`: have the app opened.
    pub picture: Option<(u32, String)>,
    pub window: Option<String>,
}

impl Offer {
    /// `None`: this is not the look the start screen showed, or it could not be shown in full.
    fn look(&self, want: &Chosen) -> Option<LookAsk> {
        let (effect, look) = (self.about.effect.as_ref()?, self.about.look.as_ref()?);
        let shown = |s: &str, most: usize| crate::shown_whole(s) && s.chars().count() <= most;
        let picture = match (effect.op.as_str(), look.number, &look.provider) {
            (PICTURE, Some(n), Some(to)) if (1..=100).contains(&n) && shown(to, 40) => Some((n, to.clone())),
            (OPEN, None, None) => None,
            _ => return None,
        };
        let same = effect.op == want.op && effect.app == want.app && dispatch::short(&self.about.step) == want.step;
        let attempt = (20..=40).contains(&look.attempt.len()) && look.attempt.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b':' | b'.'));
        let fits = same && attempt && row_id(&look.run_id) && shown(&effect.app, 200) && look.window.as_ref().map_or(true, |w| shown(w, 500));
        fits.then(|| LookAsk { run_id: look.run_id.clone(), attempt: look.attempt.clone(), step: want.step.clone(), app: effect.app.clone(), picture, window: look.window.clone() })
    }
}

#[derive(Deserialize, Clone, PartialEq, Debug)]
#[serde(deny_unknown_fields)]
struct AboutEffect {
    app: String,
    op: String,
}

/// One step waiting for a computer, as the start screen shows it.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Waiting {
    pub(crate) run_id: String,
    pub(crate) step_id: String,
    pub(crate) task: String,
    pub(crate) step: String,
    /// `None`: a step this app cannot carry out.
    pub(crate) app: Option<String>,
    pub(crate) op: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Offers {
    offers: Vec<Offer>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Claimed {
    assignment_id: String,
}

/// Work the server released and native verified, waiting for its one attempt.
struct Held {
    work: Work,
    until: Deadline,
    /// Where the person was shown that it goes. None for a click.
    place: Option<Place>,
    /// Approved for the background. Read from what the phone was asked, not from the start screen.
    background: bool,
}

/// The last question about a click. The click of that run is done only when it was approved with this
/// very question and the phone had the picture. A new capture, Stop or a new question ends it.
#[derive(Clone, Debug)]
struct Question {
    run_id: String,
    approval_id: String,
    background: bool,
    seen: bool,
}

enum Phase {
    Waiting,
    /// The step of this run only waits for the phone's yes to a point on a capture that is good until
    /// then. No work is ever released under it.
    Looking(String, Instant),
    Held(Box<Held>),
    /// The one attempt was begun: Stop no longer ends the reporting.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))] // only the macOS input path reports an outcome
    Running(Box<Work>),
    Over,
}

/// One claimed step attempt.
struct Turn {
    me: Identity,
    port: Arc<dyn Port>,
    connection: String,
    assignment: Mutex<String>,
    phase: Mutex<Phase>,
    lost: AtomicBool,
    /// Stop: the turn belongs to generation `mine` of `generation`.
    generation: Arc<AtomicU64>,
    mine: u64,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Turn {
    fn assignment(&self) -> String {
        lock(&self.assignment).clone()
    }
    fn cancelled(&self) -> bool {
        self.generation.load(SeqCst) != self.mine || !self.port.live()
    }
    /// Why the effect may not begin any more.
    fn blocked(&self) -> Option<&'static str> {
        if self.lost.load(SeqCst) {
            Some("the assignment was lost")
        } else if self.cancelled() {
            Some("stopped")
        } else {
            None
        }
    }
    /// Whether the assignment is still worth a heartbeat. Work nobody began in time ends here.
    fn over(&self) -> bool {
        let mut phase = lock(&self.phase);
        let end = match &*phase {
            Phase::Over => true,
            Phase::Running(_) => false,
            Phase::Waiting => self.blocked().is_some(),
            Phase::Looking(_, until) => self.blocked().is_some() || self.port.mono() >= *until,
            Phase::Held(h) => self.blocked().is_some() || h.until.left_ms(self.port.mono(), self.port.wall_ms()) == 0,
        };
        if end {
            *phase = Phase::Over;
        }
        end
    }
    fn signed(&self, connection: &str, op: &str, fields: &[Value], mut body: Value) -> Option<Value> {
        let at = self.port.wall_ms();
        let mut all = vec![json!(connection)];
        all.extend_from_slice(fields);
        all.push(json!(at));
        let signature = self.me.sign(op, &all)?;
        let map = body.as_object_mut()?;
        for (k, v) in [("computerId", json!(self.me.computer_id)), ("keyId", json!(self.me.key_id)), ("connectionId", json!(connection)), ("issuedAtMs", json!(at)), ("signature", json!(signature))] {
            map.insert(k.into(), v);
        }
        Some(body)
    }

    async fn claim(&self, o: &Offer) -> Option<(u16, Value)> {
        let fields = [json!(o.run_id), json!(o.step_id), json!(o.attempt), json!(o.session_id), json!(o.revision)];
        let body = self.signed(&self.connection, "claim", &fields, json!({ "runId": o.run_id, "stepId": o.step_id }))?;
        call(&*self.port, "POST", "/claims".into(), Some(body), NORMAL).await
    }

    /// Say how a look ended. The signature covers the hash, and the hash the picture.
    /// `Err(true)`: it never left, because Stop came or the yes ended first. `Err(false)`: no answer.
    async fn seen(&self, ask: &LookAsk, sight: &Sight) -> Result<(u16, Value), bool> {
        use base64::Engine;
        let assignment = self.assignment();
        let look = if let Sight::Picture(look) = sight { Some(look) } else { None };
        let [w, h, pw, ph, hidden] = look.map_or([0; 5], |l| [l.width, l.height, l.points_width, l.points_height, l.hidden]);
        let sha = look.map_or("", |l| &l.sha256);
        let mut body = json!({ "outcome": sight.word(), "width": w, "height": h, "pointsWidth": pw, "pointsHeight": ph, "hidden": hidden, "pngSha256": sha });
        if let Some(look) = look {
            body["pngBase64"] = json!(base64::engine::general_purpose::STANDARD.encode(&look.png));
        }
        let fields = [json!(assignment), json!(sight.word()), json!(w), json!(h), json!(pw), json!(ph), json!(hidden), json!(sha)];
        let body = self.signed(&self.connection, "seen", &fields, body).ok_or(true)?;
        let held = AtomicBool::new(false);
        let wanted = || {
            let go = !self.over() && (look.is_none() || self.port.still(ask));
            held.store(!go, SeqCst);
            go
        };
        self.port.call_while("POST", format!("/assignments/{assignment}/seen"), Some(body), NORMAL, &wanted).await.filter(answered).ok_or_else(|| held.load(SeqCst))
    }

    /// One accepted report, or `false` when the lease is in doubt or lost.
    async fn beat(&self, sequence: &mut u64, doubt: &mut bool) -> bool {
        let mut resent = false;
        loop {
            let assignment = self.assignment();
            let Some(body) = self.signed(&self.connection, "report", &[json!(assignment), json!(*sequence), json!("running")],
                json!({ "assignmentId": assignment, "sequence": *sequence, "event": "running" })) else { return false };
            // Nothing can run before the first report, so it gets the normal limit.
            let limit = if *sequence == 1 { NORMAL } else { REPORT_LIMIT };
            match call(&*self.port, "POST", "/reports".into(), Some(body), limit).await {
                None => {
                    *doubt = true;
                    return false;
                }
                Some((200, _)) => {
                    *sequence += 1;
                    *doubt = false;
                    return true;
                }
                // A lost race in the server's database is the same 409 as a refusal: send once more.
                Some((409, _)) if !resent => {
                    resent = true;
                    tokio::time::sleep(RETRY).await;
                }
                // After a lost reply the server may already hold this sequence.
                Some((409, _)) if *doubt => {
                    *doubt = false;
                    resent = false;
                    *sequence += 1;
                }
                Some(_) => {
                    self.lost.store(true, SeqCst);
                    return false;
                }
            }
        }
    }

    /// Acknowledge the claim, then keep the lease alive until the turn is over.
    async fn start_beating(self: &Arc<Self>) -> Result<(), &'static str> {
        let (mut sequence, mut doubt) = (1u64, false);
        for _ in 0..3 {
            if self.over() || self.beat(&mut sequence, &mut doubt).await || sequence > 1 {
                break;
            }
            tokio::time::sleep(RETRY).await;
        }
        if let Some(reason) = self.blocked() {
            return Err(reason);
        }
        if sequence == 1 {
            return Err("the server did not confirm the assignment");
        }
        let turn = self.clone();
        tokio::spawn(async move {
            loop {
                for _ in 0..if doubt { 1 } else { BEATS_APART } {
                    tokio::time::sleep(RETRY).await;
                    if turn.over() || turn.lost.load(SeqCst) {
                        return;
                    }
                }
                turn.beat(&mut sequence, &mut doubt).await;
            }
        });
        Ok(())
    }

    /// Poll with a fresh signature until the server releases the work under a consumed grant.
    async fn release(&self, pins: &[DispatchPin<'_>], effects: &Path, offer: &Offer, want: &Chosen, place: Option<Place>, question: Option<Question>) -> Result<Held, &'static str> {
        let assignment = self.assignment();
        let mut shown: Option<Review> = None;
        let begun = self.port.mono();
        let limit = if want.op == "click" { CLICK_WAIT } else { WAIT };
        let (mut asked, mut ask_after) = (false, Duration::from_secs(2));
        let mut unclear: Option<String> = None;
        loop {
            if let Some(reason) = self.blocked() {
                return Err(reason);
            }
            let waited = self.port.mono().saturating_duration_since(begun);
            if waited > limit {
                return Err("nothing was released in time");
            }
            let at = self.port.wall_ms();
            let signature = self.me.sign("fetch", &[json!(self.connection), json!(assignment), json!(at)]).ok_or("signing failed")?;
            let path = format!("/assignments/{assignment}/effect?computerId={}&keyId={}&connectionId={}&issuedAtMs={at}&signature={signature}", self.me.computer_id, self.me.key_id, self.connection);
            // The start window counts from the moment the request was sent.
            let (sent, sent_wall) = (self.port.mono(), self.port.wall_ms());
            match call(&*self.port, "GET", path, None, REPORT_LIMIT).await {
                Some((200, body)) => {
                    let work: Work = serde_json::from_value(body).map_err(|_| "the released work could not be read")?;
                    let me = self.executor();
                    let proof_ms = dispatch::authentic(pins, &me, &work, self.port.wall_ms())?;
                    if !work.is_attempt(&offer.run_id, &offer.step_id, &offer.attempt, &offer.session_id) {
                        return Err("the dispatch is for another attempt");
                    }
                    if !work.is_shown(&want.app, &want.op, &want.step) {
                        return Err("the work is not the step that was shown");
                    }
                    // Nothing is typed, pressed or scrolled that was not read here, to the character.
                    // After a lost answer to the ask the phone may have said yes to what nobody saw here.
                    if place.is_some() && !shown.as_ref().ok_or(UNSHOWN).map(|review| work.is_read(review))? {
                        return Err("the work is not the step that was shown");
                    }
                    // Another approval is a yes to another picture.
                    if question.as_ref().is_some_and(|q| !work.is_approved_by(&q.approval_id)) {
                        return Err(NO_PICTURE);
                    }
                    let window = work.start_within_ms().ok_or(dispatch::NO_GRANT)?.min(LEASE_MS);
                    let until = Deadline::after(sent, sent_wall, window);
                    if proof_ms == 0 || until.left_ms(self.port.mono(), self.port.wall_ms()) == 0 {
                        return Err("the dispatch expired");
                    }
                    if dispatch::was_attempted(effects, work.effect_id()) {
                        return Err("this effect was already attempted");
                    }
                    let background = question.as_ref().map(|q| q.background).or(place.as_ref().map(|p| p.background)).unwrap_or(false);
                    return Ok(Held { work, until, place, background });
                }
                answer @ (None | Some((204, _))) => {
                    if answer.is_some() && !asked && waited >= ask_after {
                        let request = unclear.clone().map_or_else(random_uuid, Ok)?;
                        match tokio::time::timeout(NORMAL, self.port.ask(&assignment, &request, place.as_ref())).await {
                            Ok(Ask::Sent(review)) => {
                                asked = true;
                                if let Some(place) = &place {
                                    let review = review.filter(|r| r.is_for(&want.app, &want.op, place)).ok_or(UNSHOWN)?;
                                    if !self.port.show(&review) {
                                        return Err(UNSHOWN);
                                    }
                                    shown = Some(*review);
                                }
                            }
                            // A refusal names no reason: it may be the repeat of an ask that did arrive, or
                            // anything else. So it proves nothing. After an ask without a reply only that
                            // same id is ever sent, and the server takes an id once: no second prompt.
                            Ok(Ask::Refused) => {}
                            Ok(Ask::TooLong) => return Err(TOO_LONG),
                            Ok(Ask::Unknown) | Err(_) => unclear = Some(request),
                        }
                        ask_after = waited + Duration::from_secs(5);
                    }
                    tokio::time::sleep(RETRY * 2).await;
                }
                Some(_) => return Err("the server refused the read"),
            }
        }
    }

    fn executor(&self) -> Executor {
        Executor { tenant_id: self.me.owner.tenant_id.clone(), user_id: self.me.owner.user_id.clone(), computer_id: self.me.computer_id.clone(), claimed: vec![self.assignment()] }
    }
}

/// What the webview may show and use to drive the turn. Native keeps its own copy of the work.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Released {
    pub computer_id: String,
    pub connection_id: String,
    pub start_within_ms: u64,
    pub work: Work,
}

/// The one executor turn of this app, and Stop for it.
#[derive(Clone, Default)]
pub struct ExecutorState {
    turn: Arc<Mutex<Option<Arc<Turn>>>>,
    generation: Arc<AtomicU64>,
    busy: Arc<tokio::sync::Mutex<()>>,
    recovering: Arc<tokio::sync::Mutex<()>>,
    beginning: Arc<Mutex<()>>,
    question: Arc<Mutex<Option<Question>>>,
}

/// The offered step the user started here, as the start screen showed it.
#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Chosen {
    pub run_id: String,
    pub step_id: String,
    pub app: String,
    pub op: String,
    pub step: String,
    /// BIL-07: do it without taking the focus. The person chose it on the start screen; the phone is
    /// asked for exactly that.
    #[serde(default)]
    pub background: bool,
}

impl Chosen {
    /// BIL-07: a step that does not work in the background is refused before it is claimed and before
    /// the phone is asked. So it still waits, and the person can start it in front.
    fn can_run(&self) -> Result<(), &'static str> {
        if self.background && !crate::computer_focus::works_behind(&self.op, None) { Err(NOT_BEHIND) } else { Ok(()) }
    }
}

pub struct Wanted {
    pub chosen: Chosen,
    /// [`ExecutorState::now`] when the user started it: a Stop since then counts.
    pub since: u64,
}

impl ExecutorState {
    fn current(&self) -> Option<Arc<Turn>> {
        lock(&self.turn).clone()
    }

    pub fn now(&self) -> u64 {
        self.generation.load(SeqCst)
    }

    /// Stop waiting and drop released work nobody began. An attempt that has begun is still reported.
    pub fn stop(&self) {
        *lock(&self.question) = None;
        self.generation.fetch_add(1, SeqCst);
    }

    /// This computer took another capture: a yes to the picture before it is good for nothing, and
    /// that picture is taken back.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))] // only macOS captures
    pub fn new_capture(&self) {
        if let Some(turn) = self.current() {
            let mut phase = lock(&turn.phase);
            if matches!(&*phase, Phase::Looking(..)) {
                *phase = Phase::Over;
            }
        }
        *lock(&self.question) = None; // last: `look` writes it only while the turn still looks
    }

    /// The attempt ended before any input: there is nothing to report and nothing is settled.
    pub fn give_up(&self) {
        if let Some(turn) = self.current() {
            let mut phase = lock(&turn.phase);
            // A second, refused request must neither silence nor stop an attempt that has begun.
            if matches!(&*phase, Phase::Running(_)) {
                return;
            }
            *phase = Phase::Over;
        }
        self.stop();
    }

    /// Take the permit and begin, one request at a time; a refusal gives the work up. A second request
    /// that is refused thus finds the first either not begun or running, never in between.
    pub fn attempt<T>(&self, begin: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let _one = lock(&self.beginning);
        begin().inspect_err(|_| self.give_up())
    }

    /// Claim the wanted step and wait for its released work.
    pub async fn acquire(&self, pins: &[DispatchPin<'_>], backend: &dyn crate::SecretBackend, owner: key::Owner, port: Arc<dyn Port>, folder: &Path, want: Wanted) -> Result<Released, &'static str> {
        if want.chosen.op == LOOK || is_sight(&want.chosen.op) {
            return Err("bad step");
        }
        if pins.is_empty() {
            return Err(dispatch::NO_PIN);
        }
        want.chosen.can_run()?;
        // A click is never claimed on a yes to something the phone could not see.
        let question = if want.chosen.op == "click" {
            // What ends every step is said first: it is the reason the person can do something about.
            if !row_id(&want.chosen.run_id) || !row_id(&want.chosen.step_id) {
                return Err("bad step");
            }
            if self.now() != want.since {
                return Err("stopped");
            }
            let looking = |t: &Turn| matches!(&*lock(&t.phase), Phase::Looking(run, _) if *run == want.chosen.run_id);
            if self.busy.try_lock().is_err() || self.current().is_some_and(|t| !t.over() && !looking(&t)) {
                return Err(BUSY);
            }
            let q = lock(&self.question).clone().filter(|q| q.run_id == want.chosen.run_id && q.seen);
            Some(q.ok_or(NO_PICTURE)?)
        } else {
            None
        };
        // The phone's yes to the point ended the look on the server: the click of that run follows it.
        if let Some(turn) = self.current() {
            let mut phase = lock(&turn.phase);
            if matches!(&*phase, Phase::Looking(run, _) if *run == want.chosen.run_id) {
                *phase = Phase::Over;
            }
        }
        let (_busy, turn) = self.open(pins, backend, owner, port, &want, Phase::Waiting).await?;
        let out = Self::run(&turn, pins, folder, &want.chosen, question).await;
        if out.is_err() {
            *lock(&turn.phase) = Phase::Over;
        }
        out
    }

    /// A click an agent asked for waits first for a capture of this computer. Claim that step, name the
    /// capture, and return the point the phone is asked about. The yes to it is no click: the platform
    /// then offers the click as the next step of the run, with an approval of its own.
    pub async fn look(&self, pins: &[DispatchPin<'_>], backend: &dyn crate::SecretBackend, owner: key::Owner, port: Arc<dyn Port>, want: Wanted) -> Result<Point, &'static str> {
        if want.chosen.op != LOOK {
            return Err("bad step");
        }
        if pins.is_empty() {
            return Err(dispatch::NO_PIN);
        }
        want.chosen.can_run()?;
        *lock(&self.question) = None;
        let shown = port.capture(&want.chosen.app)?; // before the claim: without one there is nothing to ask
        let until = port.mono() + CLICK_WAIT.saturating_sub(Duration::from_millis(shown.age_ms));
        let (_busy, turn) = self.open(pins, backend, owner, port, &want, Phase::Looking(want.chosen.run_id.clone(), until)).await?;
        match Self::ask_point(&turn, &want.chosen).await {
            Ok((asked, picture)) => {
                let phase = lock(&turn.phase);
                if !matches!(&*phase, Phase::Looking(..)) {
                    return Err(NO_CAPTURE); // another capture came while the phone was asked
                }
                *lock(&self.question) = Some(Question { run_id: want.chosen.run_id, approval_id: asked.approval_id.clone(), background: want.chosen.background, seen: false });
                drop(phase);
                tokio::spawn(Self::show_the_phone(self.question.clone(), turn, asked.approval_id, picture));
                Ok(asked.point)
            }
            Err(reason) => {
                *lock(&turn.phase) = Phase::Over;
                Err(reason)
            }
        }
    }

    /// The agent's own look at an app that runs here as a trial, or its wish to have one opened. Nothing is
    /// released, approved on a phone or settled: the person says yes on this computer, and the answer ends
    /// the step. `follow`: nobody pressed start, so without a yes that still holds nothing is claimed.
    #[allow(clippy::too_many_arguments)]
    pub async fn see(&self, pins: &[DispatchPin<'_>], backend: &dyn crate::SecretBackend, owner: key::Owner, port: Arc<dyn Port>, want: Wanted, follow: bool) -> Result<&'static str, &'static str> {
        if !is_sight(&want.chosen.op) || want.chosen.background || !row_id(&want.chosen.run_id) || !row_id(&want.chosen.step_id) {
            return Err("bad step");
        }
        if pins.is_empty() {
            return Err(dispatch::NO_PIN);
        }
        let ask = offered(&*port, &want.chosen).await?.and_then(|o| o.look(&want.chosen)).ok_or(NOT_OFFERED)?;
        if follow && !port.may_follow(&ask) {
            return Err(NOT_ASKED);
        }
        let (_busy, turn) = self.open(pins, backend, owner, port, &want, Phase::Waiting).await?;
        let out = Self::answer(&turn, &want.chosen, follow).await;
        *lock(&turn.phase) = Phase::Over;
        out
    }

    async fn answer(turn: &Arc<Turn>, want: &Chosen, follow: bool) -> Result<&'static str, &'static str> {
        let ask = Self::claim(turn, want).await?.look(want).ok_or("the work is not the step that was shown")?;
        let mut sight = turn.port.sight(&ask, follow, &|| !turn.over()).await;
        for tries in 0..3 {
            if let Some(reason) = turn.blocked() {
                // An app that was opened may run: that is not "nothing happened".
                return Err(if sight == Sight::Opened { "the server did not answer" } else { reason });
            }
            // The app was closed or the time ran out since: what was seen stays here.
            if matches!(sight, Sight::Picture(_)) && !turn.port.still(&ask) {
                sight = Sight::NoPicture(Why::Ended);
            }
            match turn.seen(&ask, &sight).await {
                Ok((201, _)) => {
                    if let Sight::Picture(look) = &sight {
                        turn.port.keep(&ask, look, true);
                    }
                    return Ok(sight.told());
                }
                // Nothing was taken: it may only have met a report in the server's database.
                Ok((409, _)) if tries < 2 => tokio::time::sleep(RETRY).await,
                Ok(_) => return Err("the server refused the answer"),
                Err(true) => {} // the next round says why, or sends the word without the picture
                // It may have it: never sent again.
                Err(false) => {
                    if let Sight::Picture(look) = &sight {
                        turn.port.keep(&ask, look, false);
                    }
                    return Err("the server did not answer");
                }
            }
        }
        Err("the server refused the answer")
    }

    /// The phone gets the picture as soon as it has opened the question, and only while the question is
    /// open: a yes, a no, Stop, a new capture and the end of the capture take it back. What cannot be
    /// taken back ends on the server within 60 s.
    async fn show_the_phone(question: Arc<Mutex<Option<Question>>>, turn: Arc<Turn>, approval: String, picture: Picture) {
        let (mut there, mut maybe, mut lost, mut round) = (false, false, false, 0);
        while !turn.over() {
            // After a lost answer at once: the phone may show the picture, and a yes would find it missing here.
            if !there && (lost || round % OFFER_EVERY == 0) {
                if maybe {
                    // The server takes a picture once: free the place, then offer it again. A lost offer may
                    // still arrive later, so from now on this is done before every offer, and at the end.
                    let _ = tokio::time::timeout(NORMAL, turn.port.revoke(&approval)).await;
                }
                lost = false;
                match tokio::time::timeout(NORMAL, turn.port.deposit(&approval, &picture)).await {
                    Ok(Some(true)) => {
                        there = true;
                        if let Some(q) = lock(&question).as_mut().filter(|q| q.approval_id == approval) {
                            q.seen = true;
                        }
                        turn.port.seen();
                    }
                    Ok(Some(false)) => {}
                    Ok(None) | Err(_) => (lost, maybe) = (!maybe, true), // at once only the first time
                }
            }
            round += 1;
            tokio::time::sleep(RETRY).await;
        }
        for _ in 0..if there || maybe { 3 } else { 0 } {
            if matches!(tokio::time::timeout(NORMAL, turn.port.revoke(&approval)).await, Ok(true)) {
                return;
            }
            tokio::time::sleep(RETRY).await;
        }
    }

    async fn ask_point(turn: &Arc<Turn>, want: &Chosen) -> Result<(Asked, Picture), &'static str> {
        Self::claim(turn, want).await?;
        let assignment = turn.assignment();
        for tries in 0..3 {
            tokio::time::sleep(RETRY * 4 * tries).await;
            if let Some(reason) = turn.blocked() {
                return Err(reason);
            }
            if turn.over() {
                return Err(NO_CAPTURE); // too old, or another one was made
            }
            // Read again for its age and for the window it shows. The server binds the click to it.
            let shown = Shown { background: want.background, ..turn.port.capture(&want.app)? };
            let picture = shown.picture.clone().filter(|p| p.sha256 == shown.png_sha256).ok_or(NO_CAPTURE)?;
            match tokio::time::timeout(NORMAL, turn.port.ask_click(&assignment, &random_uuid()?, &shown)).await {
                Ok(Ok(asked)) if asked.point.app == want.app && is_approval(&asked.approval_id) => return Ok((asked, picture)),
                // Nothing was asked: a lost race in the server's database looks the same as a refusal.
                Ok(Err(true)) => {}
                // The phone may ask about a point nobody here can read: a yes to it leads to nothing.
                _ => return Err(UNSHOWN),
            }
        }
        Err("the server refused the question")
    }

    /// One turn at a time, for an enrolled computer with a phone to ask.
    async fn open(&self, pins: &[DispatchPin<'_>], backend: &dyn crate::SecretBackend, owner: key::Owner, port: Arc<dyn Port>, want: &Wanted, phase: Phase) -> Result<(tokio::sync::MutexGuard<'_, ()>, Arc<Turn>), &'static str> {
        if pins.is_empty() {
            return Err(dispatch::NO_PIN); // could never verify: do not take the attempt
        }
        if !row_id(&want.chosen.run_id) || !row_id(&want.chosen.step_id) {
            return Err("bad step");
        }
        let busy = self.busy.try_lock().map_err(|_| BUSY)?;
        if self.current().is_some_and(|t| !t.over()) {
            return Err(BUSY);
        }
        if !is_sight(&want.chosen.op) && !port.phone() {
            return Err(NO_PHONE);
        }
        let me = key::enroll(backend, &owner, &*port).await?;
        let turn = Arc::new(Turn { me, port, connection: random_uuid()?, assignment: Default::default(), phase: Mutex::new(phase), lost: AtomicBool::new(false), generation: self.generation.clone(), mine: want.since });
        *lock(&self.turn) = Some(turn.clone());
        Ok((busy, turn))
    }

    /// This computer's identity, for a decision the person made here. Enrolls a key when there is none,
    /// never beside a turn or a forget: two enrollments at once would close each other's key.
    /// Where more than a step uses the key (EK1-06, ONY-15), only [`ExecutorState::connect`] makes one,
    /// behind its own question. A yes to something else is no yes to that.
    pub async fn identity(&self, backend: &dyn crate::SecretBackend, owner: &key::Owner, port: &dyn Port) -> Result<key::Identity, &'static str> {
        let _one = self.busy.try_lock().map_err(|_| BUSY)?;
        if port.uses_key() {
            return key::enrolled(backend, owner)?.ok_or(key::NOT_CONNECTED);
        }
        key::enroll(backend, owner, port).await
    }

    async fn run(turn: &Arc<Turn>, pins: &[DispatchPin<'_>], folder: &Path, want: &Chosen, question: Option<Question>) -> Result<Released, &'static str> {
        // Read before the claim: a step that has nowhere to go must not use the attempt up.
        let place = if want.op == "click" { None } else { Some(Place { background: want.background, ..turn.port.place(&want.app, &want.op)? }) };
        let offer = Self::claim(turn, want).await?;
        let held = turn.release(pins, &folder.join(EFFECTS), &offer, want, place, question).await?;
        let released = Released { computer_id: turn.me.computer_id.clone(), connection_id: turn.connection.clone(), start_within_ms: held.until.left_ms(turn.port.mono(), turn.port.wall_ms()), work: held.work.clone() };
        let mut phase = lock(&turn.phase);
        if !matches!(&*phase, Phase::Waiting) {
            return Err("stopped"); // the lease is no longer kept alive
        }
        *phase = Phase::Held(Box::new(held));
        Ok(released)
    }

    /// Claim the offered attempt and keep its lease.
    async fn claim(turn: &Arc<Turn>, want: &Chosen) -> Result<Offer, &'static str> {
        let mut offer = offered(&*turn.port, want).await?.ok_or(NOT_OFFERED)?;
        let mut answer = None;
        for tries in 0..3 {
            if let Some(reason) = turn.blocked() {
                return Err(reason);
            }
            answer = turn.claim(&offer).await;
            // 409 claimed nothing. The session may only have moved on since the offer was read: sign
            // the current values, for the same attempt only.
            if tries == 2 || !matches!(answer, Some((409, _))) {
                break;
            }
            match offered(&*turn.port, want).await {
                Ok(Some(next)) if next.attempt == offer.attempt => offer = next,
                _ => break,
            }
        }
        let (status, body) = answer.ok_or("the claim was not answered")?; // a second claim could only be refused
        let claimed = (status == 201).then(|| serde_json::from_value::<Claimed>(body).ok()).flatten().filter(|c| dispatch::is_uuid(&c.assignment_id));
        *lock(&turn.assignment) = claimed.ok_or("the server refused the claim")?.assignment_id;
        turn.start_beating().await?;
        Ok(offer)
    }

    /// The held work, where it goes, whether it stays in the background and what is left of its window, for the native check before arming.
    pub fn held(&self) -> Option<(Executor, Work, Option<Place>, bool, u64)> {
        let turn = self.current().filter(|t| !t.over())?;
        let phase = lock(&turn.phase);
        let Phase::Held(h) = &*phase else { return None };
        Some((turn.executor(), h.work.clone(), h.place.clone(), h.background, h.until.left_ms(turn.port.mono(), turn.port.wall_ms())))
    }

    /// Last check of the claim, then `spend` records the effect id. From here on it counts as attempted.
    pub fn begin(&self, effect_id: &str, spend: &dyn Fn() -> Result<(), String>) -> Result<(), String> {
        let turn = self.current().filter(|t| !t.over()).ok_or("the released work is gone")?;
        let mut phase = lock(&turn.phase);
        match std::mem::replace(&mut *phase, Phase::Over) {
            Phase::Held(h) if h.work.effect_id() == effect_id => {
                spend()?;
                *phase = Phase::Running(Box::new(h.work));
                Ok(())
            }
            running @ Phase::Running(_) => {
                *phase = running;
                Err("this effect was already attempted".into())
            }
            _ => Err("the released work is gone".into()),
        }
    }

    /// Whether an attempt that has begun may send its next input: not after Stop, a sign-out or another
    /// account, the end of the control session, or once the server no longer gives us the assignment.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))] // only the macOS input path asks
    pub fn may_go_on(&self) -> Result<(), &'static str> {
        self.current().and_then(|t| t.blocked()).map_or(Ok(()), Err)
    }

    /// Record how the attempt ended and return the settlement still to be sent. `None`: it is not
    /// known whether the input happened (or it was too late), and the effect stays unknown.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))] // only the macOS input path reports an outcome
    pub fn finish(&self, folder: &Path, effect_id: &str, outcome: &str) -> Option<impl Future<Output = Settled> + Send + 'static> {
        let turn = self.current()?;
        let work = {
            let mut phase = lock(&turn.phase);
            let Phase::Running(work) = std::mem::replace(&mut *phase, Phase::Over) else { return None };
            if work.effect_id() != effect_id || !matches!(outcome, "applied" | "failed") {
                return None;
            }
            *phase = Phase::Running(work.clone()); // the lease is kept until it is settled
            work
        };
        let outcome = if outcome == "applied" { "succeeded" } else { "failed" };
        let result = json!(["braavo.computer-effect.result", 1, effect_id, work.effect_hash(), outcome]).to_string();
        let mut record = Record {
            seal: String::new(),
            effect_id: effect_id.into(), effect_hash: work.effect_hash().into(), assignment_id: turn.assignment(), connection_id: turn.connection.clone(),
            computer_id: turn.me.computer_id.clone(), outcome: outcome.into(), result_hash: dispatch::hex(&Sha256::digest(result.as_bytes())),
        };
        record.seal = turn.me.sign(SEAL, &record.sealed()).unwrap_or_default();
        let folder = folder.to_owned();
        // If the disk fails it is still settled now; after a crash it would stay unknown.
        let _ = record.save(&folder);
        Some(async move {
            let seen = settle(&turn, &record, &folder, 3).await;
            *lock(&turn.phase) = Phase::Over;
            seen
        })
    }

    /// Send outcomes that could not be delivered. Never runs an effect, never enrolls, and may run
    /// beside a turn: the server settles an effect once.
    pub async fn recover(&self, pins: &[DispatchPin<'_>], backend: &dyn crate::SecretBackend, owner: key::Owner, port: Arc<dyn Port>, folder: &Path) -> Result<(), &'static str> {
        if pins.is_empty() {
            return Err(dispatch::NO_PIN);
        }
        self.deliver(backend, owner, port, folder).await
    }

    async fn deliver(&self, backend: &dyn crate::SecretBackend, owner: key::Owner, port: Arc<dyn Port>, folder: &Path) -> Result<(), &'static str> {
        let Ok(_one) = self.recovering.try_lock() else { return Ok(()) };
        let Some(me) = key::enrolled(backend, &owner)? else { return Ok(()) };
        let turn = Turn { me, port, connection: String::new(), assignment: Default::default(), phase: Mutex::new(Phase::Over), lost: AtomicBool::new(false), generation: Default::default(), mine: 0 };
        recover_all(&turn, folder).await;
        Ok(())
    }

    /// EK1-06: enroll this computer because the user asked for it here, with the code from the e-mail
    /// when the server wants one. The other way to a key is the first step a user starts.
    pub async fn connect(&self, pins: &[DispatchPin<'_>], backend: &dyn crate::SecretBackend, owner: key::Owner, port: Arc<dyn Port>, code: Option<&str>) -> Result<(), &'static str> {
        let _busy = self.ready(pins, &*port)?;
        key::enroll_with(backend, &owner, &*port, code).await.map(drop)
    }

    /// Have the code for [`ExecutorState::connect`] e-mailed.
    pub async fn send_code(&self, pins: &[DispatchPin<'_>], backend: &dyn crate::SecretBackend, owner: key::Owner, port: Arc<dyn Port>) -> Result<(), &'static str> {
        let _busy = self.ready(pins, &*port)?;
        key::send_code(backend, &owner, &*port).await
    }

    /// One change of the key at a time, only for the signed-in account and only when something uses it.
    fn ready(&self, pins: &[DispatchPin<'_>], port: &dyn Port) -> Result<tokio::sync::MutexGuard<'_, ()>, &'static str> {
        if pins.is_empty() && !port.uses_key() {
            return Err(dispatch::NO_PIN);
        }
        let busy = self.busy.try_lock().map_err(|_| BUSY)?;
        if self.current().is_some_and(|t| !t.over()) {
            return Err(BUSY);
        }
        if !port.live() {
            return Err("not signed in");
        }
        Ok(busy)
    }

    /// Forget this account's computer key. Not while a step is in progress: Stop comes first. What
    /// could not be delivered is tried once more, because without the key it never can be.
    pub async fn forget(&self, pins: &[DispatchPin<'_>], backend: &dyn crate::SecretBackend, owner: key::Owner, port: Arc<dyn Port>, folder: &Path) -> Result<key::Forgotten, &'static str> {
        let _busy = self.ready(pins, &*port)?;
        // A damaged key delivers nothing, but it can be forgotten. A delivery that runs already is waited for.
        let _ = self.deliver(backend, owner.clone(), port.clone(), folder).await;
        let _one = self.recovering.lock().await;
        let out = key::forget(backend, &owner, &*port).await;
        *lock(&self.turn) = None; // the ended turn still had the key
        let (left, computer) = out?;
        if let Some(computer) = computer {
            drop_outcomes(folder, &computer);
        }
        Ok(left)
    }
}

impl Waiting {
    /// `step` is this offer, in every word the user was shown.
    pub fn is(&self, step: &Chosen) -> bool {
        self.run_id == step.run_id && self.step_id == step.step_id && self.app.as_ref() == Some(&step.app) && self.op.as_ref() == Some(&step.op) && self.step == step.step
    }
}

/// What the question before giving an effect up names.
pub struct Stuck {
    /// To the minute, UTC.
    pub since: String,
    pub computer_id: String,
}

/// The effect as the server lists it now, if its owner may give it up. The question shows this, not
/// what the page says of it.
pub async fn stuck(port: &dyn Port, effect: &str, hash: &str) -> Result<Option<Stuck>, &'static str> {
    if !dispatch::is_uuid(effect) || !dispatch::is_sha256(hash) {
        return Err("no such effect");
    }
    if !port.live() {
        return Err("not signed in");
    }
    let Some((200, body)) = call(port, "GET", "/stalls".into(), None, NORMAL).await else { return Err("no answer") };
    let found = body["stalls"].as_array().ok_or("no answer")?.iter().find(|s| s["effectId"] == effect && s["effectHash"] == hash && s["abandonable"] == true);
    let Some(s) = found else { return Ok(None) };
    let (since, computer) = (s["since"].as_str().unwrap_or(""), s["computerId"].as_str().unwrap_or(""));
    let instant = since.len() >= 20 && since.bytes().zip(b"0000-00-00T00:00:".iter()).all(|(c, p)| if *p == b'0' { c.is_ascii_digit() } else { c == *p });
    if !instant || !dispatch::is_uuid(computer) {
        return Err("no answer");
    }
    Ok(Some(Stuck { since: format!("{} {} UTC", &since[..10], &since[11..16]), computer_id: computer.into() }))
}

/// The owner gives up waiting for one effect. `Ok(false)`: the server refused, for example because the
/// computer reported meanwhile or can still report.
pub async fn give_up(port: &dyn Port, effect: &str, hash: &str) -> Result<bool, &'static str> {
    if !dispatch::is_uuid(effect) || !dispatch::is_sha256(hash) {
        return Err("no such effect");
    }
    if !port.live() {
        return Err("not signed in");
    }
    match call(port, "POST", format!("/effects/{effect}/abandon"), Some(serde_json::json!({ "effectHash": hash })), NORMAL).await {
        Some((200, _)) => Ok(true),
        Some((409, _)) => Ok(false),
        _ => Err("no answer"),
    }
}

/// The owner's steps that wait for a computer. Claims nothing and needs no computer key. `looks`: also
/// the looks agents ask for; without it the server lists none.
pub async fn waiting(pins: &[DispatchPin<'_>], port: &dyn Port, looks: bool) -> Result<Vec<Waiting>, &'static str> {
    if pins.is_empty() {
        return Err(dispatch::NO_PIN);
    }
    let path = if looks { "/offers?looks=1" } else { "/offers" };
    Ok(offers(port, path.into()).await?.into_iter().map(|o| {
        let effect = o.about.effect.filter(|e| matches!(e.op.as_str(), "click" | "type" | "key" | "scroll" | LOOK) || (looks && is_sight(&e.op)));
        let (app, op) = effect.map(|e| (e.app, e.op)).unzip();
        Waiting { run_id: o.run_id, step_id: o.step_id, task: dispatch::short(&o.about.task), step: dispatch::short(&o.about.step), app, op }
    }).collect())
}

/// A click an agent asked for, before anybody saw where it goes.
const LOOK: &str = "look";
/// The agent's own look, and its wish to have the app opened first.
const PICTURE: &str = "picture";
const OPEN: &str = "open";
fn is_sight(op: &str) -> bool {
    matches!(op, PICTURE | OPEN)
}
pub const NOT_ASKED: &str = "this look needs a yes on this computer first";
const NOT_OFFERED: &str = "this step is not offered to a computer";
/// No capture of the app that a click could still use.
pub const NO_CAPTURE: &str = "there is no fresh picture of the app";
const NO_PHONE: &str = "no phone is connected to approve the step";
const BUSY: &str = "another step is in progress on this computer";
/// Effect ids that were attempted (computer_dispatch::spend_once), and outcomes not yet confirmed.
pub const EFFECTS: &str = "computer-effects";
const SETTLEMENTS: &str = "computer-settlements";

async fn offered(port: &dyn Port, want: &Chosen) -> Result<Option<Offer>, &'static str> {
    let looks = if is_sight(&want.op) { "looks=1&" } else { "" };
    Ok(offers(port, format!("/offers?{looks}runId={}", want.run_id)).await?.into_iter().find(|o| o.run_id == want.run_id && o.step_id == want.step_id))
}

async fn offers(port: &dyn Port, path: String) -> Result<Vec<Offer>, &'static str> {
    let (status, body) = call(port, "GET", path, None, NORMAL).await.ok_or("the server did not answer")?;
    if status != 200 {
        return Err("computer execution is not available on this server");
    }
    serde_json::from_value::<Offers>(body).map(|list| list.offers).map_err(|_| "the server's answer could not be read")
}

/// A known outcome on disk until the server confirms it.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    effect_id: String,
    effect_hash: String,
    assignment_id: String,
    connection_id: String,
    computer_id: String,
    outcome: String,
    result_hash: String,
    /// Signed by this computer's key: only the app itself can have written this outcome.
    seal: String,
}

/// Not an operation of the contract, so no server accepts this signature for anything.
const SEAL: &str = "desktop-outcome";

impl Record {
    fn sealed(&self) -> [Value; 5] {
        [json!(self.effect_id), json!(self.effect_hash), json!(self.assignment_id), json!(self.connection_id), json!([self.outcome, self.result_hash])]
    }
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))] // only the macOS input path reports an outcome
    fn save(&self, folder: &Path) -> std::io::Result<()> {
        let dir = folder.join(SETTLEMENTS);
        fs::create_dir_all(&dir)?;
        // Whole or not at all: a half-written outcome must not be read after a crash.
        let mut file = tempfile::NamedTempFile::new_in(&dir)?;
        std::io::Write::write_all(&mut file, &serde_json::to_vec(self)?)?;
        file.as_file().sync_all()?;
        file.persist(dir.join(format!("{}.json", self.effect_id)))?;
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Settled {
    Confirmed,
    /// The server already holds another result, or the owner abandoned the effect.
    Superseded,
    /// Not confirmed: kept on disk and sent again later.
    Unknown,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Readback {
    status: String,
    effect_id: String,
    effect_hash: String,
    assignment_id: String,
    computer_id: String,
    outcome: Option<String>,
    result_hash: Option<String>,
}

fn read(answer: Option<(u16, Value)>, r: &Record) -> Option<Settled> {
    let (200, body) = answer? else { return None };
    let b: Readback = serde_json::from_value(body).ok()?;
    if b.effect_id != r.effect_id || b.effect_hash != r.effect_hash || b.assignment_id != r.assignment_id || b.computer_id != r.computer_id {
        return None;
    }
    match b.status.as_str() {
        "settled" if b.outcome.as_ref() == Some(&r.outcome) && b.result_hash.as_ref() == Some(&r.result_hash) => Some(Settled::Confirmed),
        "settled" | "abandoned" => Some(Settled::Superseded),
        _ => None,
    }
}

/// Resending is safe: the server settles an effect once. The input is never involved.
async fn settle(turn: &Turn, r: &Record, folder: &Path, times: u32) -> Settled {
    for tries in 0..times {
        tokio::time::sleep(Duration::from_secs(tries.into())).await;
        let fields = [json!(r.assignment_id), json!(r.effect_id), json!(r.effect_hash), json!(r.outcome), json!(r.result_hash)];
        let Some(body) = turn.signed(&r.connection_id, "settle", &fields, json!({ "effectId": r.effect_id, "outcome": r.outcome, "resultHash": r.result_hash })) else { break };
        let mut seen = read(call(&*turn.port, "POST", "/settlements".into(), Some(body), NORMAL).await, r);
        if seen.is_none() {
            seen = read(call(&*turn.port, "GET", format!("/effects/{}", r.effect_id), None, NORMAL).await, r);
        }
        if let Some(seen) = seen {
            let _ = fs::remove_file(folder.join(SETTLEMENTS).join(format!("{}.json", r.effect_id)));
            return seen;
        }
    }
    Settled::Unknown
}

async fn recover_all(turn: &Turn, folder: &Path) {
    let Ok(dir) = fs::read_dir(folder.join(SETTLEMENTS)) else { return };
    for entry in dir.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".json")).filter(|id| dispatch::is_uuid(id)) else { continue };
        let Some(r) = fs::read(entry.path()).ok().and_then(|b| serde_json::from_slice::<Record>(&b).ok()) else { continue };
        // Another account's outcome waits for that account. One this app did not write is never signed.
        if r.effect_id == id && r.computer_id == turn.me.computer_id && turn.me.signed(SEAL, &r.sealed(), &r.seal) {
            settle(turn, &r, folder, 1).await;
        }
    }
}

/// Outcomes of a computer whose key is gone can never be sent: the server keeps those effects unknown.
fn drop_outcomes(folder: &Path, computer: &str) {
    let Ok(dir) = fs::read_dir(folder.join(SETTLEMENTS)) else { return };
    for entry in dir.flatten() {
        let ours = fs::read(entry.path()).ok().and_then(|b| serde_json::from_slice::<Record>(&b).ok()).is_some_and(|r| r.computer_id == computer);
        if ours {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests;
