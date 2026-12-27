//! The executor client against a server made for the test: it checks every signature with the key
//! that was enrolled, keeps one claim, one lease and one settlement, and can lose any reply.
//! Keys are generated here, the credential store is in memory, time is virtual, nothing is clicked.
use std::collections::BTreeMap;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

use super::*;
use crate::computer_dispatch::tests::{effect, signed, TestKey, EFFECT, NOW};
use crate::computer_review::{self as review, tests::note};
use key::Owner;

mod seen;
mod sleep;
mod whole_path;

/// The entries; true for a store that is not a safe one; true while it keeps what it should delete;
/// true while the first read of a key marked as not enrolled will get no answer.
#[derive(Default)]
struct Store(Mutex<BTreeMap<String, String>>, bool, AtomicBool, AtomicBool);
#[cfg(test)]
impl crate::SecretBackend for Store {
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        lock(&self.0).insert(account.into(), secret.into());
        Ok(())
    }
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        let kept = lock(&self.0).get(account).cloned();
        if kept.as_ref().is_some_and(|k| k.contains(r#""enrolled":false"#)) && self.3.swap(false, SeqCst) {
            return Err("locked".into());
        }
        Ok(kept)
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        if self.2.load(SeqCst) {
            return Err("locked".into());
        }
        lock(&self.0).remove(account);
        Ok(())
    }
    fn secure(&self) -> bool {
        !self.1
    }
}

/// What happens to the next call of one kind instead of the normal answer.
#[derive(Clone, Copy, PartialEq)]
enum Fault {
    /// Carried out, but the reply never arrives.
    Lost,
    /// Never arrives at the server.
    Dropped,
    Status(u16),
    /// Carried out, but the reply takes this long.
    Slow(u64),
}
use Fault::*;

const RUN: &str = "run_1";
const STEP: &str = "step_1";
const ATTEMPT: &str = "2025-12-22T00:00:00.000Z";
const SESSION: &str = "44444444-4444-4444-8444-444444444444";
const ASSIGNMENT: &str = "22222222-2222-4222-8222-222222222222";
/// The phone's question about the point of a click, and the approval of a click nobody looked at first.
const LOOKED: &str = "p16_55555555-5555-4555-8555-555555555555";
const APPROVED: &str = "ap1";

struct Book {
    calls: Vec<(&'static str, Value)>,
    faults: Vec<(&'static str, Fault)>,
    enrolled: Option<(String, String, String)>, // computer, key id, public key
    revision: u64,
    attempt: String,
    connection: Option<String>,
    sequence: u64,
    lease: u64,
    slept: bool,
    granted: bool,
    /// When the released work was first read: the server repeats it for 15 s.
    consumed: Option<u64>,
    /// The phone answers an ask with yes.
    yes: bool,
    ask: Ask,
    asks: u32,
    /// Every request id in the order it was sent.
    requests: Vec<String>,
    /// The ids the server took: each only once.
    used: Vec<String>,
    /// Answers to the first asks, which the server never took: a lost one, or refused for another reason.
    before: Vec<Ask>,
    window: u64,
    edit: Box<dyn Fn(&mut Value) + Send>,
    settled: Option<(String, String)>,
    abandoned: bool,
    /// Where an input would go now, as the system says.
    place: Result<Place, &'static str>,
    /// Changes the review in the answer to an ask. `None`: the answer has none.
    reviewed: Box<dyn Fn(Review) -> Option<Review> + Send>,
    /// What the user here was shown, and whether it could be.
    shown: Vec<Review>,
    can_show: bool,
    /// The kind of the offered step, the capture held here, and what the server says to a click's question.
    op: &'static str,
    capture: Result<Shown, &'static str>,
    point: Result<Point, bool>,
    pointed: Vec<Shown>,
    /// What was done with the picture for the phone, whether the server holds one, and its next answers.
    /// `None` = it was stored, but the answer is lost.
    pictures: Vec<&'static str>,
    stored: bool,
    expects: Option<String>,
    answers: Vec<Option<bool>>,
    /// How often this screen was told that the phone has the picture.
    told: u32,
    /// The code the server wants for a new computer: none, or empty until one was e-mailed.
    code: Option<String>,
    /// How often whoever holds a copy of the key was told to read it again.
    changed: u32,
    /// What the server says of an agent's own look, how it ends here, whether the yes covers it and still
    /// holds, and how long the question stands.
    look: Value,
    sight: Sight,
    follow: bool,
    still: bool,
    question_ms: u64,
    /// Every look that came to the person or the capture, with `follow`, and every picture that was kept.
    looked: Vec<(LookAsk, bool)>,
    /// The last value: the server said that it has the picture.
    kept: Vec<(LookAsk, Look, bool)>,
}

struct Server {
    /// The switch of EK1-06 in this build.
    caller: AtomicBool,
    /// The switch of ONY-15 in this build.
    sealed: AtomicBool,
    key: TestKey,
    started: tokio::time::Instant,
    live: AtomicBool,
    phone: AtomicBool,
    book: Mutex<Book>,
}

fn digits(n: u32) -> String {
    n.to_string().repeat(8)
}

fn owner() -> Owner {
    Owner { api: "https://api.example".into(), tenant_id: "tenant_1".into(), user_id: "user_1".into() }
}

impl Server {
    fn kinds(&self) -> Vec<&'static str> {
        lock(&self.book).calls.iter().map(|(k, _)| *k).collect()
    }
    fn count(&self, kind: &str) -> usize {
        self.kinds().iter().filter(|k| **k == kind).count()
    }
    fn fault(&self, kind: &'static str, fault: Fault) {
        lock(&self.book).faults.push((kind, fault));
    }

    /// The signature is the enrolled key's, over the contract's statement for this account.
    fn checks(&self, b: &Book, op: &str, fields: &[Value], v: &Value) -> bool {
        let Some((computer, key_id, public)) = &b.enrolled else { return false };
        let mut all = vec![json!("braavo.executor"), json!(1), json!("ES256"), json!(op), json!("tenant_1"), json!("user_1"), json!(computer), json!(key_id)];
        all.extend_from_slice(fields);
        all.push(v["issuedAtMs"].clone());
        all.extend(v.get("app").cloned()); // only an enrollment names it, as its last field
        let public: Vec<u8> = (0..public.len()).step_by(2).map(|i| u8::from_str_radix(&public[i..i + 2], 16).unwrap()).collect();
        let signature = URL_SAFE_NO_PAD.decode(v["signature"].as_str().unwrap()).unwrap();
        v["computerId"] == json!(computer) && v["keyId"] == json!(key_id) && (self.wall_ms() - 30_000..=self.wall_ms() + 5_000).contains(&v["issuedAtMs"].as_u64().unwrap())
            && ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, public).verify(Value::Array(all).to_string().as_bytes(), &signature).is_ok()
    }

    fn effect_row(&self, b: &Book) -> Value {
        let (outcome, hash) = b.settled.clone().map_or((Value::Null, Value::Null), |(o, h)| (json!(o), json!(h)));
        let status = if b.abandoned { "abandoned" } else if b.settled.is_some() { "settled" } else { "unknown" };
        json!({ "status": status, "effectId": EFFECT, "effectHash": "b".repeat(64), "assignmentId": ASSIGNMENT, "computerId": b.enrolled.as_ref().map(|e| e.0.clone()), "outcome": outcome, "resultHash": hash })
    }

    fn answer(&self, kind: &str, v: &Value) -> (u16, Value) {
        let mut guard = lock(&self.book);
        let b = &mut *guard;
        let now = self.wall_ms();
        let no = (409, Value::Null);
        match kind {
            "enroll" => {
                let public = v["publicKey"].as_str().unwrap().to_owned();
                let ids = (v["computerId"].as_str().unwrap().to_owned(), v["keyId"].as_str().unwrap().to_owned());
                assert_eq!(ids.0, key::computer_id_for(&owner(), &public));
                let before = b.enrolled.replace((ids.0.clone(), ids.1.clone(), public.clone()));
                if !self.checks(b, "enroll", &[json!(public)], v) {
                    b.enrolled = before;
                    return no;
                }
                if let Some(wanted) = &b.code {
                    let sent = v.get("code").map(|c| c.as_str().unwrap());
                    if sent != Some(wanted.as_str()) || wanted.is_empty() {
                        b.enrolled = before;
                        return (409, json!({ "error": if sent.is_none() { "code_required" } else { "code_invalid" } }));
                    }
                }
                (201, json!({ "computerId": ids.0, "keyId": ids.1 }))
            }
            "code" => match &mut b.code {
                Some(code) => {
                    *code = digits(7);
                    (202, json!({ "expiresInSeconds": 600 }))
                }
                None => (404, Value::Null),
            },
            "close" => match b.enrolled.take_if(|e| json!(e.0) == v["computerId"]) {
                Some(_) => (200, Value::Null),
                None => no,
            },
            // Without `looks=1` the real server lists no look.
            "offers" if is_sight(b.op) && v.get("looks").is_none() => (200, json!({ "offers": [] })),
            "offers" if is_sight(b.op) => (200, json!({ "offers": [{ "runId": RUN, "stepId": STEP, "attempt": b.attempt, "sessionId": SESSION, "revision": b.revision,
                "about": { "task": "Weekly notes", "step": "Write", "effect": { "app": "com.apple.Notes", "op": b.op }, "look": b.look } }] })),
            "seen" => {
                let hash = v.get("pngBase64").map_or(String::new(), |p| dispatch::hex(&Sha256::digest(base64::engine::general_purpose::STANDARD.decode(p.as_str().unwrap()).unwrap())));
                let mut fields = vec![json!(b.connection), json!(ASSIGNMENT)];
                fields.extend(["outcome", "width", "height", "pointsWidth", "pointsHeight", "hidden", "pngSha256"].map(|f| v[f].clone()));
                if b.sequence == 0 || now > b.lease || v["connectionId"] != json!(b.connection) || v["pngSha256"] != json!(hash) || !self.checks(b, "seen", &fields, v) {
                    return no;
                }
                b.lease = 0; // the step is over
                (201, json!({ "ok": true }))
            }
            "offers" => (200, json!({ "offers": [{ "runId": v.get("runId").cloned().unwrap_or(json!(RUN)), "stepId": STEP, "attempt": b.attempt, "sessionId": SESSION, "revision": b.revision,
                "about": { "task": "Weekly notes", "step": "Write", "effect": { "app": "com.apple.Notes", "op": b.op } } }] })),
            "claim" => {
                let c = v["connectionId"].clone();
                if b.connection.is_some() || !self.checks(b, "claim", &[c.clone(), json!(RUN), json!(STEP), json!(b.attempt), json!(SESSION), json!(b.revision)], v) {
                    return no;
                }
                b.connection = c.as_str().map(String::from);
                b.lease = now + LEASE_MS;
                (201, json!({ "assignmentId": ASSIGNMENT }))
            }
            "report" => {
                let c = json!(b.connection);
                if v["sequence"] != json!(b.sequence + 1) || now > b.lease || !self.checks(b, "report", &[c, json!(ASSIGNMENT), v["sequence"].clone(), json!("running")], v) {
                    return no;
                }
                b.sequence += 1;
                b.lease = now + LEASE_MS;
                (200, json!({}))
            }
            // The rule of the platform: a sleep needs the live lease and ends it, a wake needs that sleep.
            "power" => {
                let slept = b.slept;
                let live = v["event"] == json!("sleep") && b.sequence > 0 && now <= b.lease;
                if !(live || v["event"] == json!("wake") && slept) || !self.checks(b, "power", &[json!(b.connection), json!(1), json!(ASSIGNMENT), v["event"].clone()], v) {
                    return no;
                }
                b.slept = true;
                b.lease = b.lease.min(now);
                (200, json!({ "ok": true }))
            }
            "fetch" => {
                if b.sequence == 0 || now > b.lease || !self.checks(b, "fetch", &[json!(b.connection), json!(ASSIGNMENT)], v) || !b.granted {
                    return (204, Value::Null); // the real server names no reason either
                }
                let left = (*b.consumed.get_or_insert(now) + LEASE_MS).saturating_sub(now);
                if left == 0 {
                    return (204, Value::Null);
                }
                let (computer, window, edit, attempt) = (b.enrolled.clone().unwrap().0, b.window.min(left), &b.edit, b.attempt.clone());
                let me = Executor { tenant_id: "tenant_1".into(), user_id: "user_1".into(), computer_id: String::new(), claimed: vec![] };
                let work = signed(&self.key, &me, &effect(), now, |w| {
                    w["computerId"] = json!(computer);
                    w["attempt"] = json!(attempt);
                    w["grant"]["startWithinMs"] = json!(window);
                    edit(w);
                });
                (200, serde_json::to_value(work).unwrap())
            }
            "settle" => {
                let c = v["connectionId"].clone();
                let fields = [c, json!(ASSIGNMENT), json!(EFFECT), json!("b".repeat(64)), v["outcome"].clone(), v["resultHash"].clone()];
                if v["connectionId"] != json!(b.connection) || !self.checks(b, "settle", &fields, v) || b.abandoned || b.settled.is_some() {
                    return no;
                }
                b.settled = Some((v["outcome"].as_str().unwrap().to_owned(), v["resultHash"].as_str().unwrap().to_owned()));
                (200, self.effect_row(b))
            }
            "stalls" => {
                let row = |id: String, open: bool| json!({ "effectId": id, "effectHash": "b".repeat(64), "abandonable": open, "since": "2026-12-21T11:59:30.000Z", "computerId": SESSION });
                let ours = (b.settled.is_none() && !b.abandoned).then(|| row(EFFECT.into(), true));
                (200, json!({ "truncated": false, "stalls": ours.into_iter().chain([row(RUN.into(), false)]).collect::<Vec<_>>() }))
            }
            "abandon" => {
                if v["effectHash"] != json!("b".repeat(64)) || b.settled.is_some() || b.abandoned {
                    return no;
                }
                b.abandoned = true;
                (200, self.effect_row(b))
            }
            _ => (200, self.effect_row(b)),
        }
    }
}

impl Port for Server {
    fn call<'a>(&'a self, method: &'static str, path: String, body: Option<Value>, limit: Duration) -> Later<'a, Option<(u16, Value)>> {
        Box::pin(async move {
            let (route, query) = path.split_once('?').unwrap_or((&path, ""));
            let mut v = body.unwrap_or_else(|| json!({}));
            for (k, x) in query.split('&').filter_map(|p| p.split_once('=')) {
                v[k] = x.parse::<u64>().map_or(json!(x), |n| json!(n));
            }
            let kind = match (method, route) {
                ("POST", "/enroll") => "enroll",
                ("POST", "/enroll/code") => "code",
                ("GET", "/offers") => "offers",
                ("POST", "/claims") => "claim",
                ("POST", "/reports") => "report",
                ("POST", "/settlements") => "settle",
                ("POST", "/power") => "power",
                ("DELETE", r) => {
                    v["computerId"] = json!(r.strip_prefix("/computers/").unwrap());
                    "close"
                }
                ("GET", r) if r == format!("/effects/{EFFECT}") => "readback",
                ("POST", r) if r == format!("/effects/{EFFECT}/abandon") => "abandon",
                ("GET", "/stalls") => "stalls",
                ("POST", r) if r == format!("/assignments/{ASSIGNMENT}/seen") => "seen",
                ("GET", r) if r == format!("/assignments/{ASSIGNMENT}/effect") => "fetch",
                other => panic!("not in the contract: {other:?}"),
            };
            // The server's schemas are strict: exactly these fields.
            let want: &[&str] = match kind {
                // The app is named exactly while the switch is on, a code only once the server wants one.
                "enroll" => match (self.caller.load(SeqCst), v.get("code").is_some() && lock(&self.book).code.is_some()) {
                    (false, false) => &["computerId", "issuedAtMs", "keyId", "publicKey", "signature"],
                    (false, true) => &["code", "computerId", "issuedAtMs", "keyId", "publicKey", "signature"],
                    (true, false) => &["app", "computerId", "issuedAtMs", "keyId", "publicKey", "signature"],
                    (true, true) => &["app", "code", "computerId", "issuedAtMs", "keyId", "publicKey", "signature"],
                },
                "code" => &["computerId", "publicKey"],
                "claim" => &["computerId", "connectionId", "issuedAtMs", "keyId", "runId", "signature", "stepId"],
                "report" => &["assignmentId", "computerId", "connectionId", "event", "issuedAtMs", "keyId", "sequence", "signature"],
                "power" => &["assignmentId", "computerId", "connectionId", "event", "issuedAtMs", "keyId", "signature", "v"],
                "fetch" => &["computerId", "connectionId", "issuedAtMs", "keyId", "signature"],
                "settle" => &["computerId", "connectionId", "effectId", "issuedAtMs", "keyId", "outcome", "resultHash", "signature"],
                "seen" if v["outcome"] == json!("picture") => &["computerId", "connectionId", "height", "hidden", "issuedAtMs", "keyId", "outcome", "pngBase64", "pngSha256", "pointsHeight", "pointsWidth", "signature", "width"],
                "seen" => &["computerId", "connectionId", "height", "hidden", "issuedAtMs", "keyId", "outcome", "pngSha256", "pointsHeight", "pointsWidth", "signature", "width"],
                "offers" if v.get("looks").is_some() => if v.get("runId").is_some() { &["looks", "runId"] } else { &["looks"] },
                "offers" if v.get("runId").is_none() => &[], // the list for the start screen
                "offers" => &["runId"],
                "close" => &["computerId"],
                "abandon" => &["effectHash"],
                _ => &[],
            };
            let mut sent: Vec<_> = v.as_object().unwrap().keys().map(String::as_str).collect();
            sent.sort_unstable();
            assert_eq!(sent, want, "{kind}");
            let fault = {
                let mut b = lock(&self.book);
                b.calls.push((kind, v.clone()));
                b.faults.iter().position(|(k, _)| *k == kind).map(|i| b.faults.remove(i).1)
            };
            match fault {
                Some(Dropped) => {
                    tokio::time::sleep(limit).await;
                    None
                }
                Some(Status(s)) => Some((s, Value::Null)),
                Some(Lost) => {
                    self.answer(kind, &v);
                    tokio::time::sleep(limit).await;
                    None
                }
                Some(Slow(ms)) => {
                    let out = self.answer(kind, &v);
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    Some(out)
                }
                None => Some(self.answer(kind, &v)),
            }
        })
    }
    fn ask<'a>(&'a self, assignment: &'a str, request: &'a str, place: Option<&'a Place>) -> Later<'a, Ask> {
        assert_eq!(assignment, ASSIGNMENT);
        let now = self.wall_ms();
        let mut b = lock(&self.book);
        assert!(dispatch::is_uuid(request));
        b.asks += 1;
        b.requests.push(request.into());
        if !b.before.is_empty() {
            return match b.before.remove(0) {
                Ask::Unknown => Box::pin(std::future::pending()),
                other => Box::pin(async move { other }),
            };
        }
        let repeat = b.used.contains(&request.to_owned());
        b.used.push(request.into());
        if repeat {
            return Box::pin(async { Ask::Refused });
        }
        if b.ask == Ask::Unknown {
            return Box::pin(std::future::pending()); // arrived, but no reply ever comes
        }
        b.granted |= matches!(b.ask, Ask::Sent(_)) && b.yes;
        let mut out = b.ask.clone();
        // The server builds the review from its own step and the place it was sent.
        if let (Ask::Sent(sent), Some(place)) = (&mut out, place) {
            let me = Executor { tenant_id: String::new(), user_id: String::new(), computer_id: String::new(), claimed: vec![] };
            let work = serde_json::to_value(signed(&self.key, &me, &effect(), now, &b.edit)).unwrap();
            let step = &work["step"]["input"];
            let review = json!({ "kind": review::KIND, "app": step["app"], "op": step["op"], "value": step["value"], "x": step["x"], "y": step["y"], "target": place });
            *sent = (b.reviewed)(serde_json::from_value(review).unwrap()).map(Box::new);
        }
        Box::pin(async move { out })
    }
    fn ask_click<'a>(&'a self, assignment: &'a str, request: &'a str, shown: &'a Shown) -> Later<'a, Result<Asked, bool>> {
        assert_eq!(assignment, ASSIGNMENT);
        let mut b = lock(&self.book);
        assert!(dispatch::is_uuid(request) && !b.used.contains(&request.to_owned()) && b.sequence > 0);
        b.used.push(request.into());
        b.pointed.push(shown.clone());
        let out = b.point.clone().map(|point| Asked { approval_id: LOOKED.into(), point });
        Box::pin(async move { out })
    }
    fn deposit<'a>(&'a self, approval: &'a str, picture: &'a Picture) -> Later<'a, Option<bool>> {
        let mut b = lock(&self.book);
        assert_eq!((approval, &picture.sha256), (LOOKED, b.expects.as_ref().unwrap_or(&"c".repeat(64))));
        b.pictures.push("deposit");
        let out = if b.answers.is_empty() { Some(!b.stored) } else { b.answers.remove(0) };
        b.stored |= out != Some(false);
        Box::pin(async move { out })
    }
    fn revoke<'a>(&'a self, approval: &'a str) -> Later<'a, bool> {
        assert_eq!(approval, LOOKED);
        let mut b = lock(&self.book);
        b.pictures.push("revoke");
        b.stored = false;
        Box::pin(async { true })
    }
    fn seen(&self) {
        lock(&self.book).told += 1;
    }
    fn caller(&self) -> bool {
        self.caller.load(SeqCst)
    }
    fn uses_key(&self) -> bool {
        self.caller() || self.sealed.load(SeqCst)
    }
    fn sight<'a>(&'a self, ask: &'a LookAsk, follow: bool, wanted: &'a (dyn Fn() -> bool + Send + Sync)) -> Later<'a, Sight> {
        Box::pin(async move {
            let (ms, sight) = {
                let mut b = lock(&self.book);
                b.looked.push((ask.clone(), follow));
                (b.question_ms, b.sight.clone())
            };
            tokio::time::sleep(Duration::from_millis(ms)).await;
            if wanted() { sight } else { Sight::NoPicture(crate::computer_look::Why::NoAnswer) }
        })
    }
    fn may_follow(&self, _ask: &LookAsk) -> bool {
        lock(&self.book).follow
    }
    fn still(&self, _ask: &LookAsk) -> bool {
        lock(&self.book).still
    }
    fn keep(&self, ask: &LookAsk, look: &Look, sure: bool) {
        lock(&self.book).kept.push((ask.clone(), look.clone(), sure));
    }
    fn key_changed(&self) {
        lock(&self.book).changed += 1;
    }
    fn capture(&self, _app: &str) -> Result<Shown, &'static str> {
        lock(&self.book).capture.clone()
    }
    fn place(&self, _app: &str, op: &str) -> Result<Place, &'static str> {
        lock(&self.book).place.clone().and_then(|p| Place { field: p.field.filter(|_| op != "scroll"), ..p }.fits(op))
    }
    fn show(&self, review: &Review) -> bool {
        let mut b = lock(&self.book);
        b.shown.push(review.clone());
        b.can_show
    }
    fn live(&self) -> bool {
        self.live.load(SeqCst)
    }
    fn phone(&self) -> bool {
        self.phone.load(SeqCst)
    }
    fn wall_ms(&self) -> u64 {
        NOW + self.started.elapsed().as_millis() as u64
    }
}

/// What the start screen showed for the server's one offer.
fn chosen() -> Chosen {
    Chosen { run_id: RUN.into(), step_id: STEP.into(), app: "com.apple.Notes".into(), op: "click".into(), step: "Write".into(), background: false }
}

fn captured() -> Shown {
    Shown { computer_session_id: "control".into(), window_id: 3, window_title: "Shopping list".into(), revision: 7, png_sha256: "c".repeat(64), points_width: 64, points_height: 48, age_ms: 5_000, background: false, picture: Some(Picture { png_base64: "AAAA".into(), sha256: "c".repeat(64) }) }
}

/// A line end, a tab and a character nobody sees.
const TEXT: &str = "Merhaba\r\n\tson\u{200b}";

impl ExecutorState {
    /// The phone opened the picture of this question.
    fn phone_saw(&self, run: &str, approval: &str, background: bool) {
        *lock(&self.question) = Some(Question { run_id: run.into(), approval_id: approval.into(), background, seen: true });
    }
}

struct Desk {
    server: Arc<Server>,
    state: ExecutorState,
    store: Store,
    dir: tempfile::TempDir,
}

impl Desk {
    fn new() -> Self {
        let book = Book {
            calls: vec![], faults: vec![], enrolled: None, revision: 3, attempt: ATTEMPT.into(), connection: None, sequence: 0, lease: 0, slept: false, granted: false, consumed: None, yes: true,
            place: Ok(note()), reviewed: Box::new(Some), shown: vec![], can_show: true,
            op: "click", capture: Ok(captured()), point: Ok(Point { app: "com.apple.Notes".into(), x: 3, y: 4 }), pointed: vec![], pictures: vec![], stored: false, expects: None, answers: vec![], told: 0, code: None, changed: 0,
            look: Value::Null, sight: Sight::NotShown, follow: false, still: true, question_ms: 0, looked: vec![], kept: vec![],
            ask: Ask::Sent(None), asks: 0, requests: vec![], used: vec![], before: vec![], window: 60_000, edit: Box::new(|_| ()), settled: None, abandoned: false,
        };
        let server = Server { caller: AtomicBool::new(false), sealed: AtomicBool::new(false), key: TestKey::new(), started: tokio::time::Instant::now(), live: AtomicBool::new(true), phone: AtomicBool::new(true), book: Mutex::new(book) };
        Desk { server: Arc::new(server), state: Default::default(), store: Default::default(), dir: tempfile::tempdir().unwrap() }
    }
    async fn start(&self, chosen: Chosen) -> Result<Released, &'static str> {
        // Most tests are about what follows the yes to a point.
        if chosen.op == "click" && lock(&self.state.question).is_none() {
            self.state.phone_saw(&chosen.run_id, APPROVED, chosen.background);
        }
        self.state.acquire(&[self.server.key.pin()], &self.store, owner(), self.server.clone(), self.dir.path(), Wanted { chosen, since: self.state.now() }).await
    }
    /// The step an agent asked for: a click whose point nobody has seen yet.
    async fn look(&self) -> Result<Point, &'static str> {
        lock(&self.server.book).op = LOOK;
        let want = Wanted { chosen: Chosen { op: LOOK.into(), ..chosen() }, since: self.state.now() };
        self.state.look(&[self.server.key.pin()], &self.store, owner(), self.server.clone(), want).await
    }
    async fn next(&self) -> Result<Released, &'static str> {
        self.start(chosen()).await
    }
    /// The work is typing, which may wait for the phone longer than a click.
    async fn typing(&self) -> Result<Released, &'static str> {
        self.other_than_a_click("type", TEXT, None);
        self.start(Chosen { op: "type".into(), ..chosen() }).await
    }
    /// The step is a text, keys or a scroll: read in the grant, with no approval of its own.
    fn other_than_a_click(&self, op: &'static str, value: &'static str, at: Option<i64>) {
        lock(&self.server.book).edit = Box::new(move |w| {
            for (field, value) in [("op", json!(op)), ("value", json!(value)), ("x", json!(at)), ("y", json!(at)), ("pngSha256", Value::Null), ("approvalId", Value::Null), ("actionHash", Value::Null)] {
                w["step"]["input"][field] = value;
            }
        });
    }
    fn spend(&self) -> Result<(), String> {
        dispatch::spend_once(&self.dir.path().join(EFFECTS), EFFECT)
    }
    fn begin(&self) -> Result<(), String> {
        self.state.begin(EFFECT, &|| self.spend())
    }
    async fn finish(&self, outcome: &str) -> Option<Settled> {
        match self.state.finish(self.dir.path(), EFFECT, outcome) {
            Some(report) => Some(report.await),
            None => None,
        }
    }
    async fn recover(&self, state: &ExecutorState, who: Owner) -> Result<(), &'static str> {
        state.recover(&[self.server.key.pin()], &self.store, who, self.server.clone(), self.dir.path()).await
    }
    fn pending(&self) -> usize {
        fs::read_dir(self.dir.path().join(SETTLEMENTS)).map_or(0, |d| d.count())
    }
}

/// Virtual time: waits cost nothing and every clock in the test moves together.
fn run<F: Future<Output = ()>>(test: impl FnOnce() -> F) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
    rt.block_on(async { test().await });
}
async fn wait(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

#[test]
fn one_step_from_enrollment_to_a_confirmed_settlement() {
    run(|| async {
        let d = Desk::new();
        let got = d.next().await.unwrap();
        assert_eq!((got.computer_id.clone(), got.start_within_ms), (lock(&d.server.book).enrolled.clone().unwrap().0, LEASE_MS));
        assert_eq!(lock(&d.server.book).asks, 1);
        let (me, work, _, _, left) = d.state.held().unwrap();
        // What is held passes the BIL-02 c verifier for exactly this effect.
        let input = crate::EffectInput { dispatch: Some(work), ttl_ms: left, ..effect() };
        assert_eq!(dispatch::verify(&[d.server.key.pin()], Some(&me), &input, d.server.wall_ms()).unwrap().effect_id, EFFECT);
        d.begin().unwrap();
        assert_eq!(d.finish("applied").await, Some(Settled::Confirmed));
        assert_eq!(lock(&d.server.book).settled.clone().unwrap().0, "succeeded");
        assert_eq!((d.pending(), d.server.count("enroll"), d.server.count("claim"), d.server.count("settle")), (0, 1, 1, 1));
        // Settled: the lease is no longer kept.
        let beats = d.server.count("report");
        wait(20_000).await;
        assert_eq!(d.server.count("report"), beats);
    });
}

#[test]
fn without_a_pinned_key_nothing_is_read_or_sent() {
    run(|| async {
        let d = Desk::new();
        let want = Wanted { chosen: chosen(), since: 0 };
        assert_eq!(d.state.acquire(&[], &d.store, owner(), d.server.clone(), d.dir.path(), want).await.unwrap_err(), dispatch::NO_PIN);
        assert_eq!(d.state.recover(&[], &d.store, owner(), d.server.clone(), d.dir.path()).await.unwrap_err(), dispatch::NO_PIN);
        assert!(d.server.kinds().is_empty() && lock(&d.store.0).is_empty());
    });
}

#[test]
fn the_computer_id_is_the_contracts() {
    // sha256 of the exact text, with the version and variant bits of a UUID v8 set.
    let public = format!("04{}", "ab".repeat(64));
    let digest = dispatch::hex(&Sha256::digest(format!(r#"["braavo.executor",1,"computer-id","tenant_1","user_1","{public}"]"#).as_bytes()));
    let id = key::computer_id_for(&owner(), &public);
    assert!(dispatch::is_uuid(&id) && &id[14..15] == "8" && "89ab".contains(&id[19..20]));
    assert_eq!((&id[..8], &id[9..13], &id[15..18], &id[24..36]), (&digest[..8], &digest[8..12], &digest[13..16], &digest[20..32]));
}

#[test]
fn a_key_is_kept_only_in_a_safe_store_and_enrolled_once_per_account() {
    run(|| async {
        let d = Desk::new();
        let plain = Store(Default::default(), true, Default::default(), Default::default());
        assert!(key::enroll(&plain, &owner(), &*d.server).await.is_err());
        assert!(d.server.kinds().is_empty() && lock(&plain.0).is_empty());

        let first = key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
        let again = key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
        assert_eq!((first.computer_id, first.key_id, d.server.count("enroll")), (again.computer_id, again.key_id, 1));
        for other in [Owner { api: "https://b.example".into(), ..owner() }, Owner { tenant_id: "tenant_2".into(), ..owner() }, Owner { user_id: "user_2".into(), ..owner() }] {
            assert!(key::enrolled(&d.store, &other).unwrap().is_none());
        }
        // A record that names another account is refused, not adopted.
        let mut all = lock(&d.store.0);
        let text = all.values().next().unwrap().replace("user_1", "user_2");
        all.values_mut().for_each(|v| *v = text.clone());
        drop(all);
        assert!(key::enrolled(&d.store, &owner()).is_err());
    });
}

#[test]
fn a_key_in_doubt_is_closed_before_another_is_enrolled() {
    run(|| async {
        let d = Desk::new();
        d.server.fault("enroll", Lost);
        assert!(d.next().await.is_err());
        let doubtful = lock(&d.server.book).enrolled.clone().unwrap().0;
        assert!(key::enrolled(&d.store, &owner()).unwrap().is_none());
        // Closing it is itself in doubt: no second key.
        d.server.fault("close", Dropped);
        assert!(d.next().await.is_err());
        assert_eq!((d.server.count("enroll"), d.server.count("claim")), (1, 0));
        let got = d.next().await.unwrap();
        assert_ne!(got.computer_id, doubtful);
        assert_eq!((d.server.count("enroll"), d.server.count("close")), (2, 2));

        // A refusal leaves no key behind.
        let d = Desk::new();
        d.server.fault("enroll", Status(403));
        assert!(d.next().await.is_err());
        assert!(lock(&d.store.0).is_empty());
    });
}

#[test]
fn only_the_wanted_step_and_only_the_offered_attempt_is_claimed() {
    run(|| async {
        let d = Desk::new();
        assert_eq!(d.start(Chosen { step_id: "step_2".into(), ..chosen() }).await.unwrap_err(), "this step is not offered to a computer");
        assert_eq!(d.start(Chosen { step_id: "../x".into(), ..chosen() }).await.unwrap_err(), "bad step");
        assert_eq!(d.start(Chosen { run_id: "run_1&stepId=x".into(), ..chosen() }).await.unwrap_err(), "bad step");
        assert_eq!(d.server.count("claim"), 0);
        // The session moved on after the offer was read: same attempt, current revision.
        d.server.fault("claim", Status(409));
        assert!(d.next().await.is_ok());
        assert_eq!((d.server.count("offers"), d.server.count("claim")), (3, 2));

        let d = Desk::new();
        d.server.fault("claim", Lost);
        assert_eq!(d.next().await.unwrap_err(), "the claim was not answered");
        assert_eq!((d.server.count("claim"), d.server.count("fetch")), (1, 0));
    });
}

#[test]
fn a_new_attempt_is_not_claimed_in_place_of_the_offered_one() {
    run(|| async {
        let d = Desk::new();
        d.server.fault("claim", Slow(1_000));
        lock(&d.server.book).connection = Some("someone".into());
        let turn = d.next();
        tokio::pin!(turn);
        assert!(tokio::time::timeout(Duration::from_millis(500), &mut turn).await.is_err());
        lock(&d.server.book).attempt = "2025-12-22T00:09:00.000Z".into();
        assert_eq!(turn.await.unwrap_err(), "the server refused the claim");
        assert_eq!(d.server.count("claim"), 1);
    });
}

#[test]
fn the_lease_is_kept_while_the_phone_decides() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).yes = false;
        let turn = d.typing();
        tokio::pin!(turn);
        assert!(tokio::time::timeout(Duration::from_secs(120), &mut turn).await.is_err());
        assert_eq!(lock(&d.server.book).asks, 1, "one prompt on the phone");
        lock(&d.server.book).granted = true;
        assert!(turn.await.is_ok());

        // Never granted: it ends by itself, and with it the lease.
        let d = Desk::new();
        lock(&d.server.book).yes = false;
        assert_eq!(d.typing().await.unwrap_err(), "nothing was released in time");
        let beats = d.server.count("report");
        wait(20_000).await;
        assert_eq!(d.server.count("report"), beats);
    });
}

#[test]
fn a_click_does_not_wait_longer_than_its_preview_lives() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).yes = false;
        let begun = d.server.started.elapsed();
        assert_eq!(d.next().await.unwrap_err(), "nothing was released in time");
        let waited = d.server.started.elapsed() - begun;
        assert!((60..66).contains(&waited.as_secs()), "{waited:?}");
    });
}

#[test]
fn without_a_phone_to_ask_nothing_is_claimed() {
    run(|| async {
        let d = Desk::new();
        d.server.phone.store(false, SeqCst);
        assert_eq!(d.next().await.unwrap_err(), "no phone is connected to approve the step");
        assert!(d.server.kinds().is_empty() && lock(&d.store.0).is_empty(), "the attempt is still free");
        d.server.phone.store(true, SeqCst);
        assert!(d.next().await.is_ok());
    });
}

#[test]
fn work_other_than_the_shown_step_is_never_held() {
    let other_step = "the work is not the step that was shown";
    let others = [(Chosen { app: "com.apple.Mail".into(), ..chosen() }, other_step), (Chosen { op: "key".into(), ..chosen() }, review::UNSHOWN), (Chosen { step: "Write twice".into(), ..chosen() }, other_step)];
    for (other, why) in others {
        run(|| async {
            let d = Desk::new();
            assert_eq!(d.start(other).await.unwrap_err(), why);
            assert!(d.state.held().is_none() && d.begin().is_err());
            assert_eq!(d.server.count("settle"), 0);
        });
    }
    // The screen shows the first 200 characters of a name.
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).edit = Box::new(|w| w["step"]["name"] = json!("é".repeat(300)));
        assert!(d.start(Chosen { step: "é".repeat(200), ..chosen() }).await.is_ok());
    });
}

#[test]
fn a_text_is_released_only_after_it_was_read_here() {
    run(|| async {
        let d = Desk::new();
        d.typing().await.unwrap();
        let b = lock(&d.server.book);
        assert_eq!(b.shown.len(), 1);
        assert_eq!((b.shown[0].value.as_str(), &b.shown[0].target), (TEXT, &note()));
        drop(b);
        let (_, _, place, _, _) = d.state.held().unwrap();
        assert_eq!(place, Some(note()));
    });
    // Every way the text could not be read here, or is another one than was read.
    type Change = fn(&mut Book);
    let cases: [(&str, Change, &str); 7] = [
        ("no review in the answer", |b| b.reviewed = Box::new(|_| None), review::UNSHOWN),
        ("another place", |b| b.reviewed = Box::new(|r| Some(Review { target: Place { window_id: 9, ..r.target.clone() }, ..r })), review::UNSHOWN),
        ("another app", |b| b.reviewed = Box::new(|r| Some(Review { app: "com.apple.Mail".into(), ..r })), review::UNSHOWN),
        ("another kind", |b| b.reviewed = Box::new(|r| Some(Review { op: "key".into(), ..r })), review::UNSHOWN),
        ("no screen", |b| b.can_show = false, review::UNSHOWN),
        ("other line ends", |b| b.reviewed = Box::new(|r| Some(Review { value: r.value.replace('\r', ""), ..r })), "the work is not the step that was shown"),
        ("without the character nobody sees", |b| b.reviewed = Box::new(|r| Some(Review { value: r.value.replace('\u{200b}', ""), ..r })), "the work is not the step that was shown"),
    ];
    for (name, change, why) in cases {
        run(|| async {
            let d = Desk::new();
            change(&mut lock(&d.server.book));
            assert_eq!(d.typing().await.unwrap_err(), why, "{name}");
            assert!(d.state.held().is_none() && d.begin().is_err() && d.server.count("settle") == 0, "{name}");
        });
    }
}

#[test]
fn a_text_with_nowhere_to_go_claims_nothing() {
    for why in [review::NO_WINDOW, review::NO_FIELD, review::PASSWORD, review::TOO_LONG] {
        run(|| async {
            let d = Desk::new();
            lock(&d.server.book).place = Err(why);
            assert_eq!(d.typing().await.unwrap_err(), why);
            assert_eq!((d.server.count("claim"), lock(&d.server.book).asks), (0, 0), "the attempt is still free");
            // A click has its picture and asks for no place.
            assert!(Desk::new().next().await.is_ok());
        });
    }
}

#[test]
fn a_yes_after_a_lost_answer_does_not_type_what_nobody_saw_here() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).ask = Ask::Unknown;
        let turn = d.typing();
        tokio::pin!(turn);
        assert!(tokio::time::timeout(Duration::from_secs(20), &mut turn).await.is_err());
        lock(&d.server.book).granted = true; // the phone got it and said yes
        assert_eq!(turn.await.unwrap_err(), review::UNSHOWN);
        assert!(lock(&d.server.book).shown.is_empty() && d.begin().is_err());
    });
}

#[test]
fn an_ask_that_did_not_arrive_is_repeated_a_sent_one_never() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).ask = Ask::Refused;
        let turn = d.next();
        tokio::pin!(turn);
        assert!(tokio::time::timeout(Duration::from_secs(12), &mut turn).await.is_err());
        assert!(lock(&d.server.book).asks >= 2);
        lock(&d.server.book).ask = Ask::Sent(None);
        assert!(turn.await.is_ok());
    });
}

#[test]
fn an_ask_without_a_reply_never_becomes_a_second_prompt() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).ask = Ask::Unknown;
        lock(&d.server.book).yes = false;
        let turn = d.typing();
        tokio::pin!(turn);
        assert!(tokio::time::timeout(Duration::from_secs(90), &mut turn).await.is_err());
        let requests = lock(&d.server.book).requests.clone();
        assert!(requests.len() >= 2 && requests.iter().all(|r| *r == requests[0]), "{requests:?}");
        d.state.stop();
        assert_eq!(turn.await.unwrap_err(), "stopped");
    });
}

#[test]
fn a_refusal_after_a_lost_ask_does_not_end_the_asking() {
    run(|| async {
        let d = Desk::new();
        // The first never arrived, the second was refused for another reason, the third is possible.
        lock(&d.server.book).before = vec![Ask::Unknown, Ask::Refused];
        assert!(d.next().await.is_ok());
        let b = lock(&d.server.book);
        assert!(b.requests.len() == 3 && b.requests.iter().all(|r| *r == b.requests[0]), "{:?}", b.requests);
        assert_eq!(b.used.len(), 1, "one prompt on the phone");
    });
}

#[test]
fn a_lost_lease_ends_the_turn_and_a_lost_reply_does_not() {
    run(|| async {
        let d = Desk::new();
        d.server.fault("report", Lost);
        d.next().await.unwrap();
        d.server.fault("report", Dropped);
        d.begin().unwrap();
        wait(60_000).await; // a long effect: the lease is kept through both
        assert!(d.server.wall_ms() <= lock(&d.server.book).lease);
        assert_eq!(d.finish("applied").await, Some(Settled::Confirmed));

        let d = Desk::new();
        d.next().await.unwrap();
        d.server.fault("report", Status(409));
        d.server.fault("report", Status(409));
        wait(6_000).await;
        assert!(d.state.held().is_none());
        assert!(d.begin().is_err());
        assert!(!dispatch::was_attempted(&d.dir.path().join(EFFECTS), EFFECT));
    });
}

#[test]
fn work_that_is_not_exactly_ours_is_never_held() {
    type Tamper = fn(&mut Value);
    let cases: [(&str, Tamper); 7] = [
        ("the dispatch is for another attempt", |w| w["attempt"] = json!("2025-12-22T00:09:00.000Z")),
        ("the dispatch is for another attempt", |w| w["runId"] = json!("run_2")),
        ("the dispatch is for another computer", |w| w["computerId"] = json!("11111111-1111-8111-8111-111111111111")),
        ("the dispatch is for an assignment this computer did not claim", |w| w["assignmentId"] = json!(EFFECT)),
        ("the dispatch carries no phone grant", |w| w["grant"] = Value::Null),
        ("the dispatch expired", |w| w["grant"]["startWithinMs"] = json!(0)),
        ("bad dispatch", |w| w["status"] = json!("settled")),
    ];
    for (want, edit) in cases {
        run(|| async move {
            let d = Desk::new();
            lock(&d.server.book).edit = Box::new(edit);
            assert_eq!(d.next().await.unwrap_err(), want);
            assert!(d.state.held().is_none() && d.begin().is_err());
            assert_eq!(d.server.count("settle"), 0);
        });
    }
    run(|| async {
        // Signed by a key this build does not trust.
        let (d, other) = (Desk::new(), TestKey::new());
        let want = Wanted { chosen: chosen(), since: 0 };
        d.state.phone_saw(RUN, APPROVED, false);
        assert_eq!(d.state.acquire(&[other.pin()], &d.store, owner(), d.server.clone(), d.dir.path(), want).await.unwrap_err(), "bad dispatch signature");
    });
}

#[test]
fn the_grant_counts_from_the_moment_the_read_was_sent() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).window = 5_000;
        lock(&d.server.book).granted = true;
        d.server.fault("fetch", Slow(3_000));
        assert_eq!(d.next().await.unwrap().start_within_ms, 2_000);
        wait(1_999).await;
        assert_eq!(d.state.held().unwrap().4, 1);
        wait(1).await;
        assert!(d.state.held().is_none());
        assert!(d.begin().is_err());

        let d = Desk::new();
        lock(&d.server.book).window = 3_000;
        lock(&d.server.book).granted = true;
        d.server.fault("fetch", Slow(3_000));
        assert_eq!(d.next().await.unwrap_err(), "the dispatch expired");
    });
}

#[test]
fn a_lost_reply_to_the_read_leaves_time_to_read_again() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).granted = true;
        d.server.fault("fetch", Lost);
        let got = d.next().await.unwrap();
        assert!((9_000..LEASE_MS).contains(&got.start_within_ms), "{}", got.start_within_ms);
        assert!(d.begin().is_ok());
    });
}

#[test]
fn stop_ends_everything_that_has_not_begun() {
    run(|| async {
        // While waiting.
        let d = Desk::new();
        lock(&d.server.book).yes = false;
        let turn = d.next();
        tokio::pin!(turn);
        assert!(tokio::time::timeout(Duration::from_secs(5), &mut turn).await.is_err());
        d.state.stop();
        assert_eq!(turn.await.unwrap_err(), "stopped");
        // Between the user's click and the first request.
        let d = Desk::new();
        let since = d.state.now();
        d.state.stop();
        let want = Wanted { chosen: chosen(), since };
        assert_eq!(d.state.acquire(&[d.server.key.pin()], &d.store, owner(), d.server.clone(), d.dir.path(), want).await.unwrap_err(), "stopped");
        assert_eq!(d.server.count("claim"), 0);
        // While held.
        let d = Desk::new();
        d.next().await.unwrap();
        d.state.stop();
        assert!(d.state.held().is_none() && d.begin().is_err());
        // The control session ended or another account signed in.
        let d = Desk::new();
        d.next().await.unwrap();
        d.server.live.store(false, SeqCst);
        assert!(d.state.held().is_none() && d.begin().is_err());
        assert!(!dispatch::was_attempted(&d.dir.path().join(EFFECTS), EFFECT));
        // After it began: it is reported as it ended.
        let d = Desk::new();
        d.next().await.unwrap();
        d.begin().unwrap();
        d.state.stop();
        wait(20_000).await;
        assert_eq!(d.finish("applied").await, Some(Settled::Confirmed));
    });
}

#[test]
fn a_running_text_stops_at_its_next_part_when_the_turn_is_gone() {
    run(|| async {
        for how in ["nothing", "stop", "signed out or control ended", "assignment lost"] {
            let d = Desk::new();
            d.typing().await.unwrap();
            d.begin().unwrap();
            assert_eq!(d.state.may_go_on(), Ok(()));
            if how == "assignment lost" {
                d.server.fault("report", Status(409));
                d.server.fault("report", Status(409));
                wait(6_000).await;
            }
            let lost = how == "assignment lost";
            let parts = std::cell::Cell::new(0);
            let typed = crate::computer::type_chunks(&"a".repeat(64), || d.state.may_go_on().map_err(String::from), |_| {
                parts.set(parts.get() + 1);
                match how {
                    "stop" => d.state.stop(),
                    "signed out or control ended" => d.server.live.store(false, SeqCst),
                    _ => {}
                }
                Ok(())
            });
            assert_eq!((typed.is_ok(), parts.get()), if how == "nothing" { (true, 4) } else { (false, u32::from(!lost)) }, "{how}");
        }
    });
    // The native action asks before every input, not only before the first.
    let source = include_str!("../lib.rs");
    let action = &source[source.find("fn native_action(").unwrap()..];
    let current = &action[action.find("let current = ||").unwrap()..action.find("current()?;").unwrap()];
    assert!(current.contains(".may_go_on()?"));
}

#[test]
fn an_effect_begins_once_whatever_is_repeated() {
    run(|| async {
        let d = Desk::new();
        d.next().await.unwrap();
        assert!(d.state.begin(ASSIGNMENT, &|| Ok(())).is_err());
        let d = Desk::new();
        d.next().await.unwrap();
        assert_eq!(d.next().await.unwrap_err(), BUSY);
        d.begin().unwrap();
        assert_eq!(d.begin().unwrap_err(), "this effect was already attempted");
        // The refused repeat neither stops nor silences the attempt that runs: a text goes on.
        d.state.give_up();
        assert_eq!(d.state.may_go_on(), Ok(()));
        assert_eq!(d.next().await.unwrap_err(), BUSY);
        assert_eq!(d.finish("applied").await, Some(Settled::Confirmed));
        assert_eq!(d.finish("applied").await, None);

        // Restarted, and the server releases the same effect again.
        lock(&d.server.book).connection = None;
        lock(&d.server.book).sequence = 0;
        lock(&d.server.book).consumed = None;
        let restarted = Desk { server: d.server.clone(), state: Default::default(), ..d };
        assert_eq!(restarted.next().await.unwrap_err(), "this effect was already attempted");
        assert!(restarted.begin().is_err());

        // It cannot be recorded: it does not begin, and nothing is settled.
        let d = Desk::new();
        d.next().await.unwrap();
        assert!(d.state.begin(EFFECT, &|| Err("disk full".into())).is_err());
        assert_eq!(d.finish("failed").await, None);
        assert_eq!(d.server.count("settle"), 0);
    });
}

#[test]
fn a_second_request_that_is_refused_never_ends_the_first_while_it_begins() {
    run(|| async {
        let d = Desk::new();
        d.next().await.unwrap();
        let (inside, entered) = std::sync::mpsc::channel();
        std::thread::scope(|s| {
            let first = s.spawn(|| d.state.attempt(|| {
                inside.send(()).unwrap(); // the permit is taken, the attempt does not run yet
                std::thread::sleep(std::time::Duration::from_millis(100));
                d.begin()
            }));
            entered.recv().unwrap();
            assert_eq!(d.state.attempt(|| Err::<(), _>("no permit".to_string())).unwrap_err(), "no permit");
            assert_eq!(first.join().unwrap(), Ok(()));
        });
        assert_eq!(d.state.may_go_on(), Ok(()));
        assert_eq!(d.finish("applied").await, Some(Settled::Confirmed));
        // Refused with nothing running: the released work is given up.
        let d = Desk::new();
        d.next().await.unwrap();
        assert!(d.state.attempt(|| Err::<(), _>("no permit".to_string())).is_err());
        assert!(d.begin().is_err());
    });
    let source = include_str!("../lib.rs").replace("\r\n", "\n");
    let apply = source.split_once("async fn computer_effect_apply(").unwrap().1.split_once("\n}").unwrap().0;
    assert!(apply.matches("executor.attempt(").count() == 2 && !apply.contains("give_up"), "both ways out of the command use it");
}

#[test]
fn only_a_known_outcome_is_settled() {
    run(|| async {
        for (outcome, want) in [("failed", Some("failed")), ("uncertain", None), ("denied", None), ("", None)] {
            let d = Desk::new();
            d.next().await.unwrap();
            d.begin().unwrap();
            assert_eq!(d.finish(outcome).await.is_some(), want.is_some(), "{outcome}");
            assert_eq!(lock(&d.server.book).settled.clone().map(|s| s.0).as_deref(), want);
            assert_eq!(d.pending(), 0);
            // Unknown stays unknown, and the turn is free again.
            assert!(d.state.current().unwrap().over());
        }
        // Nothing began: there is no outcome to report.
        let d = Desk::new();
        d.next().await.unwrap();
        assert_eq!(d.finish("applied").await, None);
        assert_eq!(d.server.count("settle"), 0);
    });
}

#[test]
fn a_lost_settlement_reply_is_read_back() {
    run(|| async {
        let d = Desk::new();
        d.next().await.unwrap();
        d.begin().unwrap();
        d.server.fault("settle", Lost);
        assert_eq!(d.finish("applied").await, Some(Settled::Confirmed));
        assert_eq!((d.server.count("settle"), d.server.count("readback"), d.pending()), (1, 1, 0));

        // The owner decided meanwhile.
        let d = Desk::new();
        d.next().await.unwrap();
        d.begin().unwrap();
        lock(&d.server.book).abandoned = true;
        assert_eq!(d.finish("applied").await, Some(Settled::Superseded));
        assert_eq!(d.pending(), 0);
    });
}

#[test]
fn an_undelivered_outcome_survives_a_restart_and_is_sent_by_its_own_account() {
    run(|| async {
        let d = Desk::new();
        d.next().await.unwrap();
        d.begin().unwrap();
        for _ in 0..3 {
            d.server.fault("settle", Dropped);
            d.server.fault("readback", Dropped);
        }
        assert_eq!(d.finish("applied").await, Some(Settled::Unknown));
        assert_eq!(d.pending(), 1);

        // Changed on disk by something that does not hold the key: never signed.
        let file = d.dir.path().join(SETTLEMENTS).join(format!("{EFFECT}.json"));
        let genuine = fs::read_to_string(&file).unwrap();
        let calls = d.server.count("settle");
        for forged in [genuine.replace("succeeded", "failed"), genuine.replace(&"b".repeat(64), &"c".repeat(64))] {
            assert_ne!(forged, genuine);
            fs::write(&file, forged).unwrap();
            d.recover(&d.state, owner()).await.unwrap();
        }
        assert_eq!((d.pending(), d.server.count("settle")), (1, calls));
        fs::write(&file, genuine).unwrap();

        // Another account on this Mac: nothing is enrolled, sent or removed.
        let (restarted, sent) = (ExecutorState::default(), d.server.kinds().len());
        d.recover(&restarted, Owner { user_id: "user_2".into(), ..owner() }).await.unwrap();
        assert_eq!((d.server.kinds().len(), d.pending()), (sent, 1));

        d.recover(&restarted, owner()).await.unwrap();
        assert_eq!(lock(&d.server.book).settled.clone().unwrap().0, "succeeded");
        assert_eq!((d.pending(), d.server.count("claim"), d.server.count("enroll")), (0, 1, 1));
    });
}

#[test]
fn an_outcome_of_another_computer_stays_on_disk() {
    run(|| async {
        let d = Desk::new();
        d.next().await.unwrap();
        d.state.stop();
        wait(1_000).await;
        let me = key::enrolled(&d.store, &owner()).unwrap().unwrap();
        let mut r = Record { effect_id: EFFECT.into(), effect_hash: "b".repeat(64), assignment_id: ASSIGNMENT.into(), connection_id: "c".into(), computer_id: SESSION.into(), outcome: "succeeded".into(), result_hash: "d".repeat(64), seal: String::new() };
        r.seal = me.sign(SEAL, &r.sealed()).unwrap();
        r.save(d.dir.path()).unwrap();
        d.recover(&d.state, owner()).await.unwrap();
        assert_eq!((d.pending(), d.server.count("settle")), (1, 0));
    });
}

/// The native action needs a running app, so the order around it is pinned in the source.
#[test]
fn the_commands_keep_their_order() {
    let lib = include_str!("../lib.rs").replace("\r\n", "\n");
    let part = |from: &str, to: &str| lib.split_once(from).unwrap().1.split_once(to).unwrap().0.to_owned();
    let start = part("\nfn executor_start(", "\n}\n");
    let order = ["MAIN_WINDOW_LABEL", "PINNED.is_empty()", "accessibility_granted()", "in_control(&control_id)", "make_backend("].map(|s| start.find(s).expect(s));
    assert!(order.windows(2).all(|two| two[0] < two[1]), "{order:?}");
    for command in ["next", "look"] {
        let body = part(&format!("\nasync fn computer_executor_{command}("), "\n}\n");
        assert!(body.find("executor.now()").unwrap() < body.find("executor_start(").unwrap() && !body.contains("make_backend("));
    }
    for (from, to) in [("\nfn executor_start(", "\nfn computer_executor_stop("), ("\nasync fn computer_executor_recover(", "\nfn computer_effect_disarm("),
        ("\nasync fn computer_executor_offers(", "\nasync fn computer_executor_forget("), ("\nasync fn computer_executor_forget(", "\nstruct CallerView "),
        ("\nasync fn computer_executor_connect(", "\nasync fn computer_executor_code("), ("\nasync fn computer_executor_code(", "\nfn computer_executor_stop(")] {
        let body = part(from, to);
        let pins = body.find("PINNED.is_empty()").unwrap();
        assert!(pins < body.find("make_backend(").unwrap() && pins < body.find("executor_port(").unwrap());
    }
    // EK1-06: the switch opens only the way to this computer's own key, never a step. While it is off the
    // settings learn that before a key is read, and a code never gets into the log.
    assert_eq!(lib.matches("PINNED.is_empty() && !uses_key(&app)").count(), 3);
    for (from, to) in [("\nfn executor_start(", "\n}\n"), ("\nasync fn computer_executor_offers(", "\n}\n"), ("\nasync fn computer_executor_recover(", "\n}\n")] {
        assert!(!part(from, to).contains("proves_caller") && !part(from, to).contains("uses_key"), "{from}");
    }
    let view = part("\nasync fn computer_executor_caller(", "\n}\n");
    assert!(view.find("if !proves_caller(&app) { return Ok(None); }").unwrap() < view.find("make_backend(").unwrap());
    let connect = part("\nasync fn computer_executor_connect(", "\n}\n");
    assert_eq!((connect.matches("code").count(), connect.matches("code.as_deref()").count()), (2, 1));
    // Nothing is sent or removed before the native answer.
    assert!(connect.find("native_confirm(").unwrap() < connect.find("executor.connect(").unwrap() && connect.contains(".await { return Ok(false); }"));
    // The real port knows every switch; its default would refuse a yes in a build with Companion's alone,
    // and a yes to a site would connect the computer without its own question.
    assert!(lib.contains("fn uses_key(&self) -> bool {\n        uses_key(&self.app)") && lib.contains("proves_caller(app) || relay_sealed::on() || site_read::ENABLED"));
    // Companion reads the key and never makes one: its page has to go through that question.
    let sealed = include_str!("../relay_sealed.rs");
    assert!(!sealed.contains(concat!("key::", "enroll(")) && !sealed.contains("enroll_with") && !sealed.contains(".identity("));
    let forget = part("\nasync fn computer_executor_forget(", "\nstruct CallerView ");
    assert!(forget.find("native_confirm(").unwrap() < forget.find("executor.forget(").unwrap() && forget.contains(".await { return Ok(None); }"));
    let up = part("\nasync fn computer_effect_give_up(", "\n}\n");
    assert!(up.find("PINNED.is_empty()").unwrap() < up.find("make_backend(").unwrap());
    // A Stop takes the open question away and also ends a yes that came with it.
    assert!(up.find("executor.now();").unwrap() < up.find("make_backend(").unwrap());
    let asked = up.find("asked_while(&app, &window, native_confirm_while(&app, &window, &question), || executor.now() == since).await").unwrap();
    assert!(up.find("computer_executor::stuck(").unwrap() < asked && asked < up.find("computer_executor::give_up(").unwrap());
    assert_eq!((up.matches("native_confirm").count(), up.matches("Some(true) => {}").count()), (1, 1));
    // The plugin's sheet would stay on the screen; this one closes with its future.
    assert!(part("\nasync fn native_confirm_while(", "\n}\n").contains("#[cfg(target_os = \"macos\")]\n    { ask_sheet(app, window, enforced_body, false).await == Some(true) }"));
    assert!(part("\nasync fn ask_sheet(", "\n}\n").contains("let _question = computer_external::question::show("));
    // A look is refused in a build without its switch before anything is read, and no outside program starts one.
    let look = include_str!("../computer_look/app.rs").replace("\r\n", "\n");
    let see = look.split_once("\npub async fn computer_executor_see(").unwrap().1.split_once("\n}\n").unwrap().0;
    let order = ["executor.now()", "super::on()", "executor_start(", "outside_step(&app, None", "executor.see("].map(|s| see.find(s).expect(s));
    assert!(order.windows(2).all(|two| two[0] < two[1]), "{order:?}");
    assert!(part("\nasync fn computer_executor_offers(", "\n}\n").contains("looks == Some(true) && computer_look::on()"));
    assert!(part("\nfn computer_session_stop(", "\n}\n").contains("LookState>().end();"));
    // So does the computer's sleep, and the pane's Stop unless the page only drops a step that ended.
    assert!(lib.contains("sleep::listen(app.state::<computer_executor::ExecutorState>().inner().clone(), move || looks.end());"));
    assert!(part("\nfn computer_executor_stop(", "\n}\n").contains("executor.stop();") && part("\nfn computer_executor_stop(", "\n}\n").contains("if only_step != Some(true) { looks.end(); }"));
    // The pane's Stop and "Stop everything" reach that count also when no step runs.
    assert!(part("\nfn computer_session_stop(", "\n}\n").contains("app.state::<computer_executor::ExecutorState>().stop();"));
    let apply = part("\nasync fn computer_effect_apply(", "\npub fn run()");
    let at = |s: &str| apply.find(s).unwrap_or_else(|| panic!("{s}"));
    assert!(at("executor.begin(id, spend)") < at("native_action(") && at("computer_dispatch::outcome(") < at("executor.finish(&folder, &effect_id, s.outcome)"));
    assert!(part("\nstruct EffectInput {", "\n}").contains("#[serde(skip)]\n    dispatch:"));
}

#[test]
fn only_a_named_effect_is_given_up_and_a_refusal_is_no_success() {
    run(|| async {
        let d = Desk::new();
        let hash = "b".repeat(64);
        for (effect, hash) in [("", hash.as_str()), ("../computers/x", &hash), (&EFFECT.replacen('3', "A", 1), &hash), (EFFECT, "b"), (EFFECT, &"B".repeat(64))] {
            assert_eq!(give_up(&*d.server, effect, hash).await, Err("no such effect"), "{effect} {hash}");
            assert_eq!(stuck(&*d.server, effect, hash).await.err(), Some("no such effect"));
        }
        d.server.live.store(false, SeqCst);
        assert_eq!(give_up(&*d.server, EFFECT, &hash).await, Err("not signed in"));
        d.server.live.store(true, SeqCst);
        assert_eq!(d.server.count("abandon") + d.server.count("stalls"), 0);
        // The question names what the server lists, and there is none for anything else.
        let s = stuck(&*d.server, EFFECT, &hash).await.unwrap().unwrap();
        assert_eq!((s.since.as_str(), s.computer_id.as_str()), ("2026-12-21 11:59 UTC", SESSION));
        assert!(stuck(&*d.server, EFFECT, &"a".repeat(64)).await.unwrap().is_none());
        d.server.fault("stalls", Status(404));
        assert_eq!(stuck(&*d.server, EFFECT, &hash).await.err(), Some("no answer"));
        for fault in [Dropped, Status(500), Status(429), Status(401)] {
            d.server.fault("abandon", fault);
            assert_eq!(give_up(&*d.server, EFFECT, &hash).await, Err("no answer"));
        }
        assert_eq!(give_up(&*d.server, EFFECT, &"a".repeat(64)).await, Ok(false));
        assert_eq!(give_up(&*d.server, EFFECT, &hash).await, Ok(true));
        assert!(stuck(&*d.server, EFFECT, &hash).await.unwrap().is_none());
        assert_eq!(give_up(&*d.server, EFFECT, &hash).await, Ok(false));
    });
}

fn stored(d: &Desk) -> Option<Value> {
    lock(&d.store.0).values().next().map(|t| serde_json::from_str(t).unwrap())
}

impl Desk {
    async fn forget(&self) -> Result<key::Forgotten, &'static str> {
        self.state.forget(&[self.server.key.pin()], &self.store, owner(), self.server.clone(), self.dir.path()).await
    }
}

impl Desk {
    /// The user asks for it in the settings of a build without a pinned dispatch key.
    async fn connect(&self, code: Option<&str>) -> Result<(), &'static str> {
        self.state.connect(&[], &self.store, owner(), self.server.clone(), code).await
    }
    async fn send_code(&self) -> Result<(), &'static str> {
        self.state.send_code(&[], &self.store, owner(), self.server.clone()).await
    }
    fn last(&self, kind: &str) -> Value {
        lock(&self.server.book).calls.iter().rfind(|(k, _)| *k == kind).unwrap().1.clone()
    }
}

#[test]
fn the_switch_names_the_app_and_lets_the_user_connect_and_forget_here() {
    run(|| async {
        let d = Desk::new();
        assert_eq!(d.connect(None).await, Err(dispatch::NO_PIN));
        assert_eq!(d.send_code().await, Err(dispatch::NO_PIN));
        assert!(d.server.kinds().is_empty() && stored(&d).is_none(), "off: nothing is read, made or sent");
        d.server.caller.store(true, SeqCst);
        assert_eq!(d.connect(None).await, Ok(())); // the server checked the signature with the app in it
        assert_eq!(d.last("enroll")["app"], "desktop");
        assert_eq!((d.server.count("enroll"), lock(&d.server.book).changed), (1, 1));
        assert_eq!(d.connect(None).await, Ok(()));
        assert_eq!(d.server.count("enroll"), 1, "connected already");
        assert_eq!(d.state.forget(&[], &d.store, owner(), d.server.clone(), d.dir.path()).await, Ok(key::Forgotten::Removed));
        assert_eq!((lock(&d.server.book).changed, stored(&d)), (2, None));
        // The switch opens nothing else.
        assert_eq!(waiting(&[], &*d.server, false).await, Err(dispatch::NO_PIN));
        assert_eq!(d.state.recover(&[], &d.store, owner(), d.server.clone(), d.dir.path()).await, Err(dispatch::NO_PIN));
        d.server.live.store(false, SeqCst);
        assert_eq!(d.connect(None).await, Err("not signed in"));
    });
}

#[test]
fn the_same_key_waits_for_the_code_from_the_email() {
    for switched in [false, true] {
        run(|| async {
            let d = Desk::new();
            d.server.caller.store(switched, SeqCst);
            lock(&d.server.book).code = Some(String::new());
            // Only the server's switch may be on: then the first step asks for the code.
            let ask = |code: Option<String>| {
                let d = &d;
                async move { key::enroll_with(&d.store, &owner(), &*d.server, code.as_deref()).await.map(|me| me.computer_id) }
            };
            assert_eq!(d.next().await.unwrap_err(), key::CODE_REQUIRED);
            let first = d.last("enroll");
            assert!(key::enrolled(&d.store, &owner()).unwrap().is_none(), "it signs nothing yet");
            assert_eq!(key::send_code(&d.store, &owner(), &*d.server).await, Ok(()));
            assert_eq!(d.last("code"), json!({ "computerId": first["computerId"], "publicKey": first["publicKey"] }));
            wait(1_000).await;
            // Not eight digits: not even sent.
            for bad in [String::new(), digits(7)[1..].into(), "a".repeat(8), "٣".repeat(4)] {
                assert_eq!(ask(Some(bad)).await.unwrap_err(), key::CODE_INVALID);
            }
            assert_eq!(d.server.count("enroll"), 1);
            assert_eq!(ask(Some(digits(3))).await.unwrap_err(), key::CODE_INVALID);
            assert_eq!(ask(Some(digits(7))).await.unwrap(), first["computerId"].as_str().unwrap());
            let last = d.last("enroll");
            assert_eq!((&last["publicKey"], &last["keyId"]), (&first["publicKey"], &first["keyId"]));
            assert!(last["issuedAtMs"].as_u64() > first["issuedAtMs"].as_u64() && last["signature"] != first["signature"]);
            assert_eq!((d.server.count("enroll"), d.server.count("close")), (3, 0));
            assert!(!stored(&d).unwrap().to_string().contains(&digits(7)), "the code is not stored");
        });
    }
}

#[test]
fn a_lost_reply_to_the_code_closes_the_key_and_the_code_goes_with_it() {
    run(|| async {
        let d = Desk::new();
        d.server.caller.store(true, SeqCst);
        lock(&d.server.book).code = Some(String::new());
        assert_eq!(d.connect(None).await, Err(key::CODE_REQUIRED));
        assert_eq!(d.send_code().await, Ok(()));
        d.server.fault("enroll", Lost);
        assert!(d.connect(Some(&digits(7))).await.is_err());
        let doubtful = lock(&d.server.book).enrolled.clone().unwrap().0;
        assert_eq!(d.send_code().await, Err(key::NO_CODE), "no key waits for one now");
        // The code belonged to the key that is closed now: the new one is asked for its own.
        assert_eq!(d.connect(Some(&digits(7))).await, Err(key::CODE_REQUIRED));
        assert_eq!(d.server.count("close"), 1);
        assert_ne!(d.last("enroll")["computerId"], doubtful);
        assert!(d.last("enroll").get("code").is_none());
        for (fault, why) in [(Status(429), key::TOO_OFTEN), (Status(409), key::NO_CODE), (Dropped, key::NO_CODE)] {
            d.server.fault("code", fault);
            assert_eq!(d.send_code().await, Err(why));
        }
        // Any other refusal is about the key itself: none is left.
        d.server.fault("enroll", Status(409));
        assert!(d.connect(Some(&digits(7))).await.is_err());
        assert!(stored(&d).is_none());
    });
}

/// ONY-15: turning Companion on never connects this computer; only the user's yes to the native question does.
#[test]
fn a_sealed_session_connects_nothing_by_itself() {
    use crate::relay_sealed::computer;
    for caller in [false, true] {
        run(|| async {
            let d = Desk::new();
            d.server.caller.store(caller, SeqCst);
            d.server.sealed.store(true, SeqCst);
            assert_eq!(computer(&d.store, &owner()).err(), Some(key::NOT_CONNECTED));
            assert_eq!(d.state.identity(&d.store, &owner(), &*d.server).await.err(), Some(key::NOT_CONNECTED), "a yes to a site is none to this");
            assert!(d.server.kinds().is_empty() && stored(&d).is_none(), "nothing is made or sent");
            // A key that still waits for the code from the e-mail does not count either.
            lock(&d.server.book).code = Some(String::new());
            assert_eq!(d.connect(None).await, Err(key::CODE_REQUIRED));
            assert_eq!(computer(&d.store, &owner()).err(), Some(key::NOT_CONNECTED));
            assert_eq!(d.server.count("enroll"), 1);
            assert_eq!(d.send_code().await, Ok(()));
            assert_eq!(d.connect(Some(&digits(7))).await, Ok(()));
            let me = key::enrolled(&d.store, &owner()).unwrap().unwrap();
            let seen = serde_json::to_value(computer(&d.store, &owner()).unwrap()).unwrap();
            assert_eq!(seen, json!({ "computerId": me.computer_id, "keyId": me.key_id, "publicKey": me.public_hex() }));
            assert_eq!(d.last("enroll").get("app").is_some(), caller, "only the switch of EK1-06 names the app");
            // The user can take it back, and the switch opens no step.
            assert_eq!(waiting(&[], &*d.server, false).await, Err(dispatch::NO_PIN));
            assert_eq!(d.state.forget(&[], &d.store, owner(), d.server.clone(), d.dir.path()).await, Ok(key::Forgotten::Removed));
            assert_eq!(computer(&d.store, &owner()).err(), Some(key::NOT_CONNECTED));
        });
    }
}

/// With the switch the key also proves the app's calls: only the question about that makes one.
#[test]
fn a_decision_made_here_connects_nothing_while_the_app_proves_its_calls() {
    run(|| async {
        let d = Desk::new();
        d.server.caller.store(true, SeqCst);
        assert_eq!(d.state.identity(&d.store, &owner(), &*d.server).await.err(), Some(key::NOT_CONNECTED));
        assert!(d.server.kinds().is_empty() && stored(&d).is_none());
        assert_eq!(d.connect(None).await, Ok(()));
        assert!(d.state.identity(&d.store, &owner(), &*d.server).await.is_ok());
        assert_eq!(d.server.count("enroll"), 1);
    });
}

/// BIL-03: the text is the platform's `decisionClientStatement`, byte for byte.
#[test]
fn a_decision_made_here_is_signed_with_the_enrolled_key_under_its_own_domain() {
    run(|| async {
        let d = Desk::new();
        let me = d.state.identity(&d.store, &owner(), &*d.server).await.unwrap();
        let hash = format!("v1:{}", "a".repeat(64));
        let proof = me.decision_client("ap_1", &hash, 1_766_361_600_000).unwrap();
        let text = format!(r#"["braavo.decision-client",1,"ES256","decide","{}","{}","ap_1","{hash}","APPROVED","desktop","{}","{}",1766361600000]"#, me.owner.tenant_id, me.owner.user_id, me.computer_id, me.key_id);
        let public = lock(&d.server.book).enrolled.clone().unwrap().2;
        let public: Vec<u8> = (0..public.len()).step_by(2).map(|i| u8::from_str_radix(&public[i..i + 2], 16).unwrap()).collect();
        let signature = URL_SAFE_NO_PAD.decode(proof["signature"].as_str().unwrap()).unwrap();
        ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, &public).verify(text.as_bytes(), &signature).unwrap();
        assert_eq!((&proof["channel"], &proof["computerId"], &proof["keyId"]), (&json!("desktop"), &json!(me.computer_id), &json!(me.key_id)));
        assert_eq!(proof.as_object().unwrap().len(), 5);
        // The same key the next time, and never beside a step that is in progress.
        assert_eq!(d.state.identity(&d.store, &owner(), &*d.server).await.unwrap().key_id, me.key_id);
        assert_eq!(d.server.count("enroll"), 1);
        let _turn = d.state.busy.try_lock().unwrap();
        assert!(d.state.identity(&d.store, &owner(), &*d.server).await.is_err());
    });
}

#[test]
fn a_forgotten_key_is_closed_on_the_server_and_gone_here() {
    run(|| async {
        let d = Desk::new();
        assert_eq!(d.forget().await, Ok(key::Forgotten::Nothing));
        assert!(d.server.kinds().is_empty(), "nothing to close");
        let got = d.next().await.unwrap();
        // Not while a step is in progress, and the key is untouched then.
        assert_eq!(d.forget().await, Err(BUSY));
        assert_eq!((d.server.count("close"), stored(&d).unwrap()["enrolled"].clone()), (0, json!(true)));
        d.state.stop();
        assert_eq!(d.forget().await, Ok(key::Forgotten::Removed));
        assert!(lock(&d.server.book).enrolled.is_none() && stored(&d).is_none());
        assert!(d.state.current().is_none(), "no copy is left in memory");
        // Another start is another computer.
        lock(&d.server.book).connection = None;
        lock(&d.server.book).sequence = 0;
        assert_ne!(d.next().await.unwrap().computer_id, got.computer_id);
    });
}

#[test]
fn a_key_the_server_did_not_confirm_is_never_used_again_and_can_be_finished_later() {
    for fault in [Lost, Dropped, Status(503), Status(401), Status(404), Status(429)] {
        run(|| async {
            let d = Desk::new();
            key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
            d.server.fault("close", fault);
            assert_eq!(d.forget().await, Ok(key::Forgotten::Unconfirmed));
            assert_eq!(stored(&d).unwrap()["enrolled"], json!(false));
            assert!(key::enrolled(&d.store, &owner()).unwrap().is_none(), "it signs nothing any more");
            assert_eq!(d.forget().await, Ok(key::Forgotten::Removed));
            assert!(lock(&d.server.book).enrolled.is_none() && stored(&d).is_none());
        });
    }
}

#[test]
fn a_key_that_waits_for_the_code_is_not_enrolled_after_it_was_forgotten() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).code = Some(String::new());
        assert_eq!(key::enroll(&d.store, &owner(), &*d.server).await.err(), Some(key::CODE_REQUIRED));
        let first = d.last("enroll");
        assert_eq!(key::unfinished(&d.store, &owner()), Ok(false));
        d.server.fault("close", Dropped);
        assert_eq!(d.forget().await, Ok(key::Forgotten::Unconfirmed));
        assert_eq!(key::unfinished(&d.store, &owner()), Ok(true), "so the button that finishes it stays");
        assert_eq!(key::enroll(&d.store, &owner(), &*d.server).await.err(), Some(key::CODE_REQUIRED));
        assert_ne!(d.last("enroll")["publicKey"], first["publicKey"]);
        assert_eq!(d.forget().await, Ok(key::Forgotten::Removed));
        assert!(stored(&d).is_none());
    });
}

#[test]
fn no_copy_in_memory_signs_on_when_the_store_does_not_answer() {
    run(|| async {
        let d = Desk::new();
        let silent = Store(Default::default(), true, Default::default(), Default::default());
        let before = lock(&d.server.book).changed;
        assert!(key::forget(&silent, &owner(), &*d.server).await.is_err());
        let changed = lock(&d.server.book).changed;
        assert_eq!((changed, d.server.count("close")), (before + 1, 0));
    });
}

#[test]
fn a_dead_key_whose_copy_stays_here_is_told_as_dead() {
    run(|| async {
        let d = Desk::new();
        key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
        d.store.2.store(true, SeqCst);
        let (left, _) = key::forget(&d.store, &owner(), &*d.server).await.unwrap();
        d.store.2.store(false, SeqCst);
        assert_eq!(left, key::Forgotten::Unconfirmed, "no failure: a session that signs with it has to end");
        assert!(stored(&d).is_some() && key::enrolled(&d.store, &owner()).unwrap().is_none());
        assert_eq!(d.forget().await, Ok(key::Forgotten::Removed));
    });
}

#[test]
fn no_copy_in_memory_signs_on_when_the_store_did_not_confirm_the_mark() {
    run(|| async {
        let d = Desk::new();
        key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
        let before = lock(&d.server.book).changed;
        d.store.3.store(true, SeqCst);
        // The mark stands there all the same: that is no failure, a session that signs with the key has to end.
        d.server.fault("close", Dropped);
        assert_eq!(key::forget(&d.store, &owner(), &*d.server).await.unwrap().0, key::Forgotten::Unconfirmed);
        let changed = lock(&d.server.book).changed;
        assert_eq!(changed, before + 1);
        assert!(!d.store.3.load(SeqCst) && key::enrolled(&d.store, &owner()).unwrap().is_none());
        assert_eq!(key::unfinished(&d.store, &owner()), Ok(true));
        assert_eq!(d.forget().await, Ok(key::Forgotten::Removed));
        assert_eq!(key::unfinished(&d.store, &owner()), Ok(false));
    });
}

#[test]
fn no_copy_in_memory_signs_on_when_the_stored_key_is_damaged_or_gone() {
    for (damaged, stays, told) in [(true, false, Some(key::Forgotten::Removed)), (true, true, None), (false, false, Some(key::Forgotten::Nothing))] {
        run(|| async {
            let d = Desk::new();
            key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
            let before = lock(&d.server.book).changed;
            if damaged {
                lock(&d.store.0).values_mut().for_each(|v| *v = "{".into());
            } else {
                lock(&d.store.0).clear();
            }
            d.store.2.store(stays, SeqCst);
            assert_eq!(key::forget(&d.store, &owner(), &*d.server).await.ok().map(|(left, _)| left), told);
            let changed = lock(&d.server.book).changed;
            assert_eq!(changed, before + 1);
        });
    }
}

#[test]
fn a_crash_while_forgetting_leaves_no_usable_key() {
    run(|| async {
        let d = Desk::new();
        let old = key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
        d.server.fault("close", Slow(5_000));
        // The app ends while the server closes the key.
        assert!(tokio::time::timeout(Duration::from_secs(1), d.forget()).await.is_err());
        assert!(key::enrolled(&d.store, &owner()).unwrap().is_none());
        let next = key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
        assert_ne!(next.computer_id, old.computer_id);
        assert_eq!(d.server.count("close"), 2, "closed for certain before there is another");
    });
}

#[test]
fn a_store_that_does_not_answer_sends_nothing_and_a_damaged_key_can_go() {
    run(|| async {
        let d = Desk::new();
        let plain = Store(Default::default(), true, Default::default(), Default::default());
        assert!(d.state.forget(&[d.server.key.pin()], &plain, owner(), d.server.clone(), d.dir.path()).await.is_err());
        assert!(d.state.forget(&[], &d.store, owner(), d.server.clone(), d.dir.path()).await.is_err(), "off without a pinned key");
        assert!(d.server.kinds().is_empty());
        key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
        lock(&d.store.0).values_mut().for_each(|v| *v = "{".into());
        assert_eq!(d.forget().await, Ok(key::Forgotten::Removed));
        assert!(stored(&d).is_none());
        // Signed out, or another account since the question was asked.
        key::enroll(&d.store, &owner(), &*d.server).await.unwrap();
        d.server.live.store(false, SeqCst);
        let before = d.server.count("close");
        assert!(d.forget().await.is_err());
        assert_eq!((d.server.count("close"), stored(&d).unwrap()["enrolled"].clone()), (before, json!(true)));
    });
}

#[test]
fn forgetting_first_delivers_what_can_be_delivered_and_drops_the_rest() {
    for delivered in [true, false] {
        run(|| async {
            let d = Desk::new();
            d.next().await.unwrap();
            d.begin().unwrap();
            // The outcome is known, but the server cannot be reached.
            for _ in 0..3 {
                d.server.fault("settle", Dropped);
                d.server.fault("readback", Dropped);
            }
            assert_eq!(d.finish("applied").await, Some(Settled::Unknown));
            assert_eq!(d.pending(), 1);
            if !delivered {
                d.server.fault("settle", Dropped);
                d.server.fault("readback", Dropped);
            }
            assert_eq!(d.forget().await, Ok(key::Forgotten::Removed));
            assert_eq!((lock(&d.server.book).settled.is_some(), d.pending()), (delivered, 0));
        });
    }
    // The server does not confirm that the key is closed: it signs nothing again all the same.
    run(|| async {
        let d = Desk::new();
        d.next().await.unwrap();
        d.begin().unwrap();
        for _ in 0..4 {
            d.server.fault("settle", Dropped);
            d.server.fault("readback", Dropped);
        }
        assert_eq!(d.finish("applied").await, Some(Settled::Unknown));
        d.server.fault("close", Dropped);
        assert_eq!((d.forget().await, d.pending()), (Ok(key::Forgotten::Unconfirmed), 0));
    });
}

#[test]
fn a_click_an_agent_asked_for_names_its_capture_and_then_waits_for_the_click_step() {
    run(|| async {
        let d = Desk::new();
        assert_eq!(d.look().await, Ok(Point { app: "com.apple.Notes".into(), x: 3, y: 4 }));
        assert_eq!(lock(&d.server.book).pointed, [captured()]);
        assert!(d.state.held().is_none() && d.begin().is_err(), "a look carries no work");
        let d = Desk::new();
        d.look().await.unwrap();
        // The lease is kept while the phone decides, and no work is read for a look.
        wait(20_000).await;
        assert!(d.server.count("report") > 3 && d.server.count("fetch") == 0 && lock(&d.server.book).asks == 0);
        // Another run waits its turn; the click that follows in this run does not.
        assert_eq!(d.start(Chosen { run_id: "run_2".into(), ..chosen() }).await.unwrap_err(), BUSY);
        {
            let mut b = lock(&d.server.book); // the yes ended the look: its next step is offered
            (b.op, b.connection, b.sequence) = ("click", None, 0);
            b.edit = Box::new(|w| w["step"]["input"]["approvalId"] = json!(LOOKED));
        }
        assert!(d.next().await.is_ok());
        assert_eq!((d.server.count("claim"), lock(&d.server.book).asks), (2, 1), "the click has its own question");
    });
}

#[test]
fn a_look_ends_with_its_capture_and_with_stop() {
    run(|| async {
        for stop in [false, true] {
            let d = Desk::new();
            d.look().await.unwrap();
            if stop {
                d.state.stop();
            } else {
                wait(55_000).await; // the capture was 5 s old
            }
            wait(1_000).await;
            let beats = d.server.count("report");
            wait(20_000).await;
            assert_eq!(d.server.count("report"), beats);
            lock(&d.server.book).connection = None;
            assert!(!d.state.current().is_some_and(|t| !t.over()), "the next step can start");
        }
    });
}

#[test]
fn the_phone_gets_the_picture_when_it_opened_the_question_and_only_while_it_is_open() {
    // The answers of the server, and what is sent until the picture is there.
    let cases: [(&[Option<bool>], &[&str]); 3] = [
        (&[], &["deposit"]),
        (&[Some(false), Some(false)], &["deposit"; 3]), // the phone has not opened it yet
        (&[None], &["deposit", "revoke", "deposit"]),   // an answer was lost: the place is taken
    ];
    for (answers, sent) in cases {
        for end in ["time", "stop", "capture", "sign-out", "click"] {
            run(|| async move {
                let d = Desk::new();
                lock(&d.server.book).answers = answers.to_vec();
                d.look().await.unwrap();
                wait(1_000).await;
                // A lost answer is asked again at once: a yes to a picture nobody here knows of is wasted.
                assert_eq!(lock(&d.server.book).told, u32::from(answers != [Some(false); 2]));
                wait(7_000).await;
                {
                    let b = lock(&d.server.book);
                    assert_eq!((b.pictures.as_slice(), b.stored, b.told), (sent, true, 1), "{end}");
                }
                match end {
                    "time" => wait(47_000).await, // the capture was 5 s old
                    "stop" => d.state.stop(),
                    "capture" => d.state.new_capture(),
                    "sign-out" => d.server.live.store(false, SeqCst),
                    _ => {
                        {
                            let mut b = lock(&d.server.book);
                            (b.op, b.connection, b.sequence) = ("click", None, 0);
                            b.edit = Box::new(|w| w["step"]["input"]["approvalId"] = json!(LOOKED));
                        }
                        d.next().await.unwrap();
                    }
                }
                wait(1_000).await;
                let b = lock(&d.server.book);
                assert_eq!((b.pictures.len(), b.pictures.last(), b.stored), (sent.len() + 1, Some(&"revoke"), false), "{end}");
            });
        }
    }
}

#[test]
fn a_click_is_not_even_claimed_without_the_picture_on_the_phone() {
    for why in ["not opened", "stopped", "another capture", "another run", "another question"] {
        run(|| async move {
            let d = Desk::new();
            if why == "not opened" {
                lock(&d.server.book).answers = vec![Some(false); 9];
            }
            d.look().await.unwrap();
            wait(4_000).await;
            match why {
                "stopped" => d.state.stop(),
                "another capture" => d.state.new_capture(),
                _ => {}
            }
            {
                let mut b = lock(&d.server.book);
                (b.op, b.connection, b.sequence) = ("click", None, 0);
            }
            let run_id = if why == "another run" { "run_2" } else { RUN };
            let want = Wanted { chosen: Chosen { run_id: run_id.into(), ..chosen() }, since: d.state.now() };
            let got = d.state.acquire(&[d.server.key.pin()], &d.store, owner(), d.server.clone(), d.dir.path(), want).await;
            // The work of the test names the approval `ap1`: a yes to another question.
            assert_eq!(got.unwrap_err(), if why == "another run" { BUSY } else { NO_PICTURE }, "{why}");
            assert_eq!(d.server.count("claim"), if why == "another question" { 2 } else { 1 }, "{why}");
            assert!(d.state.held().is_none() && d.begin().is_err(), "{why}");
        });
    }
}

/// BIL-07: nobody knows the keys of a shortcut before the claim, and nearly none works in the background.
/// So the server and the phone hear nothing of it and no key is made: the step still waits and can be
/// started in front. What can work there goes on.
#[test]
fn what_does_not_work_in_the_background_is_refused_before_anything_is_claimed_or_asked() {
    for (op, value, point) in [("click", "", None), ("scroll", "0,300", Some(4)), ("key", "cmd+a", None), (LOOK, "", None)] {
        run(|| async move {
            let d = Desk::new();
            if op == LOOK { lock(&d.server.book).op = LOOK } else if op != "click" { d.other_than_a_click(op, value, point) }
            let step = |background| Chosen { op: op.into(), background, ..chosen() };
            let pins = [d.server.key.pin()];
            let look = |background| d.state.look(&pins, &d.store, owner(), d.server.clone(), Wanted { chosen: step(background), since: 0 });
            let refused = if op == LOOK { look(true).await.map(drop) } else { d.start(step(true)).await.map(drop) };
            if op != "key" {
                assert_ne!(refused, Err(review::NOT_BEHIND), "{op}");
                return;
            }
            assert_eq!(refused, Err(review::NOT_BEHIND), "{op}");
            assert!(d.server.kinds().is_empty() && lock(&d.store.0).is_empty() && d.state.held().is_none(), "{op}");
            {
                let book = lock(&d.server.book);
                assert_eq!((book.asks, book.pointed.len()), (0, 0), "{op}");
            }
            let front = if op == LOOK { look(false).await.map(drop) } else { d.start(step(false)).await.map(drop) };
            assert_eq!((front, d.server.count("claim")), (Ok(()), 1), "{op}: the same step in front");
        });
    }
}

/// Should such a step get as far as the input all the same, the input path refuses it, and the server
/// is told that it failed: never that it was done, and never nothing.
#[test]
fn a_refusal_in_the_background_is_settled_as_failed() {
    for op in ["double_click", "right_click", "key"] {
        run(|| async move {
            let d = Desk::new();
            d.next().await.unwrap();
            d.begin().unwrap();
            let native = crate::computer_focus::Deliver::begin("com.example.none", "s", true, op, Some("cmd+s")).err();
            assert_eq!(native.as_deref(), Some(review::NOT_BEHIND), "{op}");
            assert_eq!(native.as_deref().and_then(review::why), Some(review::NOT_BEHIND), "{op}");
            assert_eq!(d.finish(dispatch::outcome(false, native.as_deref(), false)).await, Some(Settled::Confirmed));
            assert_eq!(lock(&d.server.book).settled.clone().unwrap().0, "failed", "{op}");
        });
    }
}

#[test]
fn what_the_phone_was_asked_for_decides_between_the_front_and_the_background() {
    for background in [true, false] {
        run(|| async move {
            // The start screen says something else than the phone was asked: the yes counts.
            let d = Desk::new();
            d.state.phone_saw(RUN, APPROVED, background);
            d.start(chosen()).await.unwrap();
            assert_eq!(d.state.held().unwrap().3, background);

            let d = Desk::new();
            d.other_than_a_click("type", TEXT, None);
            d.start(Chosen { op: "type".into(), background, ..chosen() }).await.unwrap();
            assert_eq!(lock(&d.server.book).shown[0].target.background, background);
            let (_, _, place, behind, _) = d.state.held().unwrap();
            assert_eq!((place.unwrap().background, behind), (background, background));

            // A review that says the other one is not the review of this step.
            let d = Desk::new();
            d.other_than_a_click("type", TEXT, None);
            lock(&d.server.book).reviewed = Box::new(move |r| Some(Review { target: Place { background: !background, ..r.target.clone() }, ..r }));
            assert_eq!(d.start(Chosen { op: "type".into(), background, ..chosen() }).await.unwrap_err(), review::UNSHOWN);
        });
    }
}

#[test]
fn a_point_nobody_can_be_asked_about_ends_the_look() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).capture = Err(NO_CAPTURE);
        assert_eq!(d.look().await.unwrap_err(), NO_CAPTURE);
        assert!(d.server.kinds().is_empty() && lock(&d.store.0).is_empty(), "nothing was claimed");
        let other = Point { app: "com.apple.Mail".into(), x: 3, y: 4 };
        for (answer, asked, why) in [(Err(true), 3, "the server refused the question"), (Err(false), 1, UNSHOWN), (Ok(other), 1, UNSHOWN)] {
            let d = Desk::new();
            lock(&d.server.book).point = answer;
            assert_eq!(d.look().await.unwrap_err(), why);
            assert_eq!(lock(&d.server.book).pointed.len(), asked);
            let beats = d.server.count("report");
            wait(20_000).await;
            assert_eq!(d.server.count("report"), beats, "the lease ends with it");
        }
        // Neither command takes the other's step.
        let d = Desk::new();
        assert_eq!(d.start(Chosen { op: LOOK.into(), ..chosen() }).await.unwrap_err(), "bad step");
        let want = Wanted { chosen: chosen(), since: 0 };
        assert_eq!(d.state.look(&[d.server.key.pin()], &d.store, owner(), d.server.clone(), want).await.unwrap_err(), "bad step");
        let want = Wanted { chosen: Chosen { op: LOOK.into(), ..chosen() }, since: 0 };
        assert_eq!(d.state.look(&[], &d.store, owner(), d.server.clone(), want).await.unwrap_err(), dispatch::NO_PIN);
        assert!(d.server.kinds().is_empty());
    });
}

#[test]
fn a_review_too_long_for_the_phone_ends_the_asking() {
    run(|| async {
        let d = Desk::new();
        lock(&d.server.book).before = vec![Ask::Refused, Ask::TooLong];
        assert_eq!(d.typing().await.unwrap_err(), TOO_LONG);
        assert_eq!(lock(&d.server.book).asks, 2);
    });
}

#[test]
fn the_start_screen_lists_what_waits_and_claims_nothing() {
    run(|| async {
        let d = Desk::new();
        let pins = [d.server.key.pin()];
        let list = waiting(&pins, &*d.server, false).await.unwrap();
        assert_eq!(serde_json::to_value(&list).unwrap(), json!([{ "runId": RUN, "stepId": STEP, "task": "Weekly notes", "step": "Write", "app": "com.apple.Notes", "op": "click" }]));
        assert_eq!(d.server.kinds(), ["offers"]);
        assert!(lock(&d.store.0).is_empty(), "no key is made by looking");
        assert_eq!(waiting(&[], &*d.server, false).await.unwrap_err(), dispatch::NO_PIN);
        for (fault, why) in [(Dropped, "the server did not answer"), (Status(404), "computer execution is not available on this server")] {
            d.server.fault("offers", fault);
            assert_eq!(waiting(&pins, &*d.server, false).await.unwrap_err(), why);
        }
    });
}
