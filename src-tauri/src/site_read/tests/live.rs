//! The server half: `Asks`, `Live` and the way from the question to the end of a permission.
use super::super::server::{self, Asks, Live, Server, Use, Word};
use super::*;

/// A scripted platform: every POST is logged, the answers are taken in order per route.
#[derive(Default)]
struct Script {
    log: Mutex<Vec<(String, Value)>>,
    answers: Mutex<Vec<(&'static str, u16, Value)>>,
    phone: Mutex<Option<Result<Value, bool>>>,
    tenant: Option<&'static str>,
}

impl Script {
    fn say(&self, route: &'static str, status: u16, body: Value) -> &Self {
        self.answers.lock().unwrap().push((route, status, body));
        self
    }
    fn routes(&self) -> Vec<String> {
        self.log.lock().unwrap().iter().map(|(r, _)| r.rsplit('/').next().unwrap().to_string()).collect()
    }
}

impl Server for Script {
    fn tenant_id(&self) -> &str {
        self.tenant.unwrap_or("t1")
    }
    fn user_id(&self) -> &str {
        "u1"
    }
    async fn post_while(&self, route: &str, body: &Value, _: Duration, _: server::Wanted<'_>) -> Option<(u16, Value)> {
        self.log.lock().unwrap().push((route.into(), body.clone()));
        let mut all = self.answers.lock().unwrap();
        let at = all.iter().position(|(r, ..)| route.ends_with(r))?;
        let (_, status, body) = all.remove(at);
        Some((status, body))
    }
    async fn ask_phone(&self, question: Value) -> Result<Value, bool> {
        self.log.lock().unwrap().push(("phone".into(), question));
        self.phone.lock().unwrap().take().unwrap_or(Err(true))
    }
}

fn hash() -> String {
    format!("v1:{}", "a".repeat(64))
}

fn question(edit: impl Fn(&mut Value)) -> server::Question {
    let mut v = json!({ "context": { "companyId": "c1", "agentId": "a1", "runId": "r1", "planVersion": 1 }, "origin": ORIGIN, "duration": "once", "surface": "desktop" });
    edit(&mut v);
    serde_json::from_value(v).unwrap()
}

fn asked(id: &str) -> Value {
    json!({ "asked": { "decisionId": id, "actionHash": hash(), "expiresAt": NOW + 60_000 } })
}

fn grant() -> Value {
    json!({ "baseline": "inherit", "restriction": "inherit", "mode": "ask", "costMicros": 0, "thresholdMicros": 0 })
}

/// A taken "once" named d1.
async fn taken(s: &Script) -> Asks {
    let asks = Asks::default();
    s.say("/request", 200, asked("d1")).say("/claim", 200, json!({ "status": "pending" })).say("/claim", 200, json!({ "status": "claimed" }));
    asks.ask(s, question(|_| {}), NOW).await.unwrap();
    assert_eq!(asks.claim(s, "d1").await.unwrap(), json!({ "status": "pending" }));
    assert_eq!(asks.claim(s, "d1").await.unwrap(), json!({ "status": "claimed" }));
    asks
}

#[test]
fn a_once_is_one_read_and_only_for_the_run_and_site_it_was_asked_for() {
    run(async {
        let s = Script::default();
        let asks = taken(&s).await;
        let clock = Mutex::new(NOW);
        let now = || *clock.lock().unwrap();
        let live = Live { server: &s, asks: &asks, now: &now };
        for (key, value) in [("origin", json!("https://example.com")), ("runId", json!("r2")), ("companyId", json!("c2")), ("agentId", json!("a2")), ("planVersion", json!(2)),
            ("tenantId", json!("t2")), ("userId", json!("u2")), ("expiresAt", json!(NOW + 60_001)), ("actionHash", json!(format!("v1:{}", "b".repeat(64)))), ("decisionId", json!("d2"))] {
            assert!(!live.allowed(&target(|v| v[key] = value.clone()), Use::Read).await, "{key}");
        }
        let one = target(|_| {});
        assert!(live.allowed(&one, Use::Look).await && live.allowed(&one, Use::Look).await, "a look does not use it up");
        assert!(live.allowed(&one, Use::Read).await);
        assert!(!live.allowed(&one, Use::Read).await, "the second read");
        assert!(live.allowed(&one, Use::Look).await, "its own page can be looked at again");
        *clock.lock().unwrap() = NOW + 30_001;
        assert!(!live.allowed(&one, Use::Look).await);
        *clock.lock().unwrap() = NOW - 1;
        assert!(!live.allowed(&one, Use::Look).await, "a clock set back");
        assert_eq!(s.routes(), ["request", "claim", "claim"], "nothing is checked on the server for it");
    });
}

#[test]
fn a_question_that_was_not_claimed_here_gives_nothing() {
    run(async {
        for status in ["pending", "refused", "used", "something"] {
            let (s, asks) = (Script::default(), Asks::default());
            s.say("/request", 200, asked("d1")).say("/claim", 200, json!({ "status": status }));
            asks.ask(&s, question(|_| {}), NOW).await.unwrap();
            asks.claim(&s, "d1").await.unwrap();
            assert!(!Live { server: &s, asks: &asks, now: &|| NOW }.allowed(&target(|_| {}), Use::Read).await, "{status}");
        }
        // Unknown ids are not sent on, and one that the person ended stays ended.
        let s = Script::default();
        assert!(Asks::default().claim(&s, "d1").await.is_err() && s.routes().is_empty());
        let asks = taken(&s).await;
        asks.end("d1");
        assert!(!Live { server: &s, asks: &asks, now: &|| NOW }.allowed(&target(|_| {}), Use::Look).await);
        // Another account signed in since: its session can take no answer of the first one.
        let asks = Asks::default();
        s.say("/request", 200, asked("d3"));
        asks.ask(&s, question(|_| {}), NOW).await.unwrap();
        let other = Script { tenant: Some("t2"), ..Script::default() };
        assert!(asks.claim(&other, "d3").await.is_err() && asks.open(&other, "d3", NOW).is_none());
    });
}

#[test]
fn a_bad_question_or_answer_is_no_question() {
    run(async {
        let (s, asks) = (Script::default(), Asks::default());
        for (path, value) in [("/origin", json!("https://*.example.com")), ("/origin", json!("http://app.example.com")), ("/context/runId", json!("../r")), ("/context/planVersion", json!(0))] {
            assert!(asks.ask(&s, question(|v| *v.pointer_mut(path).unwrap() = value.clone()), NOW).await.is_err());
        }
        assert!(asks.ask(&s, question(|v| { v["surface"] = json!("phone"); v["duration"] = json!("always"); }), NOW).await.is_err());
        assert!(asks.ask(&s, question(|_| {}), 0).await.is_err(), "no clock");
        assert!(s.routes().is_empty());
        for (status, body) in [(500, json!({})), (200, json!({})), (200, json!({ "asked": {} })), (200, json!({ "asked": { "decisionId": "../x", "actionHash": hash(), "expiresAt": NOW + 1 } })),
            (200, json!({ "asked": { "decisionId": "d1", "actionHash": hash(), "expiresAt": NOW } }))] {
            s.say("/request", status, body);
            assert!(asks.ask(&s, question(|_| {}), NOW).await.is_err());
        }
        s.say("/request", 200, json!({ "asked": null }));
        assert_eq!(asks.ask(&s, question(|_| {}), NOW).await.unwrap(), json!({ "asked": null }));
        // The same decision id twice: a used "once" cannot be made new again.
        let asks = taken(&s).await;
        s.say("/request", 200, asked("d1"));
        assert!(asks.ask(&s, question(|_| {}), NOW).await.is_err());
        assert!(serde_json::from_value::<server::Question>(json!({ "context": {}, "origin": ORIGIN, "duration": "once", "surface": "cli" })).is_err());
    });
}

#[test]
fn the_phone_is_asked_natively_and_is_never_decided_here() {
    run(async {
        let (s, asks) = (Script::default(), Asks::default());
        let on_phone = || question(|v| { v["surface"] = json!("phone"); v["duration"] = json!("task"); });
        assert_eq!(asks.ask(&s, on_phone(), NOW).await.unwrap(), json!({ "asked": null }), "no phone");
        *s.phone.lock().unwrap() = Some(Err(false));
        assert!(asks.ask(&s, on_phone(), NOW).await.is_err());
        *s.phone.lock().unwrap() = Some(Ok(asked("d1")));
        asks.ask(&s, on_phone(), NOW).await.unwrap();
        assert!(asks.open(&s, "d1", NOW).is_none());
        assert_eq!(s.routes(), ["phone", "phone", "phone"]);
        // Asked on this computer: open until it ends, with the site and the words of its length.
        for (lasts, words) in [("once", "site_once"), ("task", "site_task"), ("always", "site_always")] {
            let asks = Asks::default();
            s.say("/request", 200, asked("d2"));
            asks.ask(&s, question(|v| v["duration"] = json!(lasts)), NOW).await.unwrap();
            let open = asks.open(&s, "d2", NOW).unwrap();
            assert_eq!((open.origin.as_str(), open.lasts, open.action_hash.as_str()), (ORIGIN, words, hash().as_str()));
            let text = dialog(&open, false);
            assert!(text.contains(&format!("Site: \"{ORIGIN}\"")) && text.lines().count() == 3, "{text}");
            assert!(asks.open(&s, "d2", NOW + 60_000).is_none() && asks.open(&s, "d2", 0).is_none());
        }
    });
}

#[test]
fn only_a_clear_yes_of_the_server_allows_a_saved_permission() {
    run(async {
        let asks = Asks::default();
        let saved = target(|v| v["grant"] = grant());
        for (status, body, want) in [(200, json!({ "allowed": true }), true), (200, json!({ "allowed": false }), false), (200, json!({ "allowed": "true" }), false),
            (200, Value::Null, false), (201, json!({ "allowed": true }), false), (404, json!({ "allowed": true }), false), (500, json!({ "allowed": true }), false)] {
            let s = Script::default();
            s.say("/check", status, body);
            assert_eq!(Live { server: &s, asks: &asks, now: &|| NOW }.allowed(&saved, Use::Read).await, want);
            // Exactly the contract's fields: anything else is a 400 there.
            let log = s.log.lock().unwrap();
            assert_eq!(log[0].1, json!({ "decisionId": "d1", "authority": { "companyId": "c1", "agentId": "a1", "runId": "r1", "planVersion": 1, "role": "MEMBER",
                "authorizationRevision": "role1", "policyRevision": "42", "toolName": "browser.read", "origin": ORIGIN, "baseline": "inherit", "restriction": "inherit", "mode": "ask",
                "costMicros": 0, "thresholdMicros": 0 } }));
        }
        let s = Script::default();
        assert!(!Live { server: &s, asks: &asks, now: &|| NOW }.allowed(&saved, Use::Read).await, "no answer");
        let s = Script { tenant: Some("t2"), ..Script::default() };
        s.say("/check", 200, json!({ "allowed": true }));
        assert!(!Live { server: &s, asks: &asks, now: &|| NOW }.allowed(&saved, Use::Read).await && s.routes().is_empty(), "another account");
    });
}

/// From the question to the end of a permission, on a real browser connection, for any server.
/// `revoke` ends the permission on the server, as another device of the person would.
pub(crate) async fn whole_path<S: Server + Sync>(server: &S, now: u64, proof: Value, revoke: &dyn Fn()) {
    let asks = Asks::default();
    let rig = Rig::new(Page::default()).await;
    *rig.clock.lock().unwrap() = now;
    let reply = asks.ask(server, question(|v| v["duration"] = json!("task")), now).await.unwrap();
    let id = reply["asked"]["decisionId"].as_str().unwrap().to_string();
    let expires = now + 3_600_000;
    let clock = || now;
    let live = || Live { server, asks: &asks, now: &clock };
    let place = target(|v| { v["decisionId"] = json!(id); v["expiresAt"] = json!(expires); v["grant"] = grant(); v["documentId"] = Value::Null; });
    let page = Target { document_id: Some("TOP:L1".into()), ..place.clone() };
    // Nobody has answered yet.
    assert!(rig.used(live(), &page, Use::Read).await.is_err() && rig.untouched());
    assert_eq!(asks.claim(server, &id).await.unwrap(), json!({ "status": "pending" }));
    assert!(asks.open(server, &id, now).is_some());
    assert!(server::decide(server, &id, Some(proof), &|| true).await);
    assert_eq!(asks.claim(server, &id).await.unwrap(), json!({ "status": "claimed" }));
    for _ in 0..2 {
        assert_eq!(rig.used(live(), &place, Use::Look).await, Ok(Some("TOP:L1".into())));
        assert_eq!(rig.used(live(), &page, Use::Read).await.unwrap().unwrap(), "<html>secret-body</html>");
    }
    revoke();
    rig.seen.lock().unwrap().clear();
    assert!(rig.used(live(), &place, Use::Look).await.is_err());
    assert!(rig.used(live(), &page, Use::Read).await.is_err());
    assert!(rig.untouched(), "the very next use is refused before the page");
    assert_eq!(rig.outcomes().iter().filter(|o| *o == "server-denied").count(), 3);
}

// ── a question that waits (platform switch APPROVALS_WAIT) ───────────────────

const DAYS: u64 = 5 * 86_400_000;

fn other_hash() -> String {
    format!("v1:{}", "b".repeat(64))
}

fn waits(id: &str) -> Value {
    let mut v = asked(id);
    v["asked"]["waits"] = json!(true);
    v["asked"]["shown"] = json!("s1");
    v
}

fn opened(shown: &str, at: u64) -> Value {
    json!({ "opened": { "state": "open", "origin": ORIGIN, "duration": "once", "actionHash": other_hash(), "expiresAt": at + 60_000, "shown": shown } })
}

/// A dialog that gives these answers one after the other and notes whether it said that something changed.
async fn put(s: &Script, asks: &Asks, at: u64, answers: &[Option<bool>], seen: &Mutex<Vec<bool>>) -> Result<Word, &'static str> {
    let left = Mutex::new(answers.iter().copied());
    asks.put(s, "d1", &|| at, |_, changed| {
        seen.lock().unwrap().push(changed);
        let answer = left.lock().unwrap().next().expect("one dialog too many");
        async move { answer }
    }).await
}

async fn waiting(s: &Script) -> Asks {
    let asks = Asks::default();
    s.say("/request", 200, waits("d1"));
    asks.ask(s, question(|_| {}), NOW).await.unwrap();
    asks
}

#[test]
fn a_yes_days_later_signs_the_hash_of_that_moment() {
    run(async {
        let (s, seen) = (Script::default(), Mutex::default());
        let asks = waiting(&s).await;
        s.say("/open", 200, opened("s1", NOW + DAYS));
        let Ok(Word::Yes(open)) = put(&s, &asks, NOW + DAYS, &[Some(true)], &seen).await else { panic!() };
        assert_eq!((open.origin.as_str(), open.action_hash), (ORIGIN, other_hash()));
        assert_eq!(*seen.lock().unwrap(), [false]);
    });
}

#[test]
fn a_yes_to_what_changed_meanwhile_is_asked_again() {
    run(async {
        let (s, seen) = (Script::default(), Mutex::default());
        let asks = waiting(&s).await;
        s.say("/open", 200, opened("s2", NOW)).say("/open", 200, opened("s2", NOW));
        assert!(matches!(put(&s, &asks, NOW, &[Some(true), Some(true)], &seen).await, Ok(Word::Yes(_))));
        assert_eq!(*seen.lock().unwrap(), [false, true]);
        // And its second look can be a no.
        let (s, seen) = (Script::default(), Mutex::default());
        let asks = waiting(&s).await;
        s.say("/open", 200, opened("s2", NOW));
        assert_eq!(put(&s, &asks, NOW, &[Some(true), Some(false)], &seen).await, Ok(Word::No));
        // The sentence stands on a line of its own before the question.
        let text = dialog(&asks.open(&s, "d1", NOW).unwrap(), true);
        assert!(text.starts_with(crate::native_presentation::message("en", "site_changed")) && text.lines().count() == 4, "{text}");
    });
}

#[test]
fn a_dialog_that_closed_by_itself_decides_nothing_when_the_question_waits() {
    run(async {
        let (s, seen) = (Script::default(), Mutex::default());
        let asks = waiting(&s).await;
        assert_eq!(put(&s, &asks, NOW, &[None], &seen).await, Ok(Word::Later));
        assert_eq!(s.routes(), ["request"]);
        // The next look asks the server first, and says so when something changed since the last dialog.
        s.say("/open", 200, opened("s2", NOW)).say("/open", 200, opened("s2", NOW));
        assert!(matches!(put(&s, &asks, NOW, &[Some(true)], &seen).await, Ok(Word::Yes(_))));
        assert_eq!(*seen.lock().unwrap(), [false, true]);
        // One that does not wait: as before, a no and no further request.
        let (s, asks) = (Script::default(), Asks::default());
        s.say("/request", 200, asked("d1")).say("/request", 200, asked("d1"));
        asks.ask(&s, question(|_| {}), NOW).await.unwrap();
        assert_eq!(put(&s, &asks, NOW, &[None], &seen).await, Ok(Word::No));
        assert!(matches!(put(&s, &asks, NOW, &[Some(true)], &seen).await, Ok(Word::Yes(o)) if o.action_hash == hash()));
        assert!(put(&s, &asks, NOW + 60_000, &[], &seen).await.is_err());
        assert_eq!(s.routes(), ["request"]);
    });
}

#[test]
fn a_change_is_said_until_a_dialog_with_it_was_answered() {
    run(async {
        let (s, seen) = (Script::default(), Mutex::default());
        let asks = waiting(&s).await;
        s.say("/open", 200, opened("s2", NOW)).say("/open", 200, opened("s2", NOW)).say("/open", 200, opened("s2", NOW));
        // Yes to what it was; the dialog that says it changed closes by itself.
        assert_eq!(put(&s, &asks, NOW, &[Some(true), None], &seen).await, Ok(Word::Later));
        // The next try says it again, and its yes counts.
        assert!(matches!(put(&s, &asks, NOW, &[Some(true)], &seen).await, Ok(Word::Yes(_))));
        assert_eq!(*seen.lock().unwrap(), [false, true, true]);
        // Also when the platform stopped letting questions wait in between.
        let (s, seen) = (Script::default(), Mutex::default());
        let asks = waiting(&s).await;
        s.say("/open", 200, opened("s2", NOW)).say("/open", 404, json!({})).say("/open", 404, json!({}));
        assert_eq!(put(&s, &asks, NOW, &[Some(true), None], &seen).await, Ok(Word::Later));
        assert!(matches!(put(&s, &asks, NOW, &[Some(true)], &seen).await, Ok(Word::Yes(_))));
        assert_eq!(*seen.lock().unwrap(), [false, true, true]);
    });
}

#[test]
fn an_answer_that_did_not_arrive_is_told() {
    run(async {
        let asks = waiting(&Script::default()).await;
        assert!(asks.waits("d1") && !asks.waits("d2"));
        assert!(lost(false, false, true) && lost(false, true, true) && lost(false, true, false));
        // A question with an end is over either way: as before.
        assert!(!lost(false, false, false) && !lost(true, false, true) && !lost(true, true, true));
    });
}

#[test]
fn without_a_fresh_opening_a_yes_signs_nothing() {
    run(async {
        for (status, body, want) in [
            (200, json!({ "opened": { "state": "later" } }), Ok(Word::Later)), (200, json!({ "opened": { "state": "over" } }), Ok(Word::Over)),
            (200, json!({ "opened": null }), Ok(Word::Over)), (200, json!({}), Err("bad answer")), (503, json!({}), Err("no answer")),
            (200, { let mut v = opened("s1", NOW); v["opened"]["origin"] = json!("https://example.com"); v }, Err("bad answer")),
            (200, { let mut v = opened("s1", NOW); v["opened"]["duration"] = json!("always"); v }, Err("bad answer")),
            (200, opened("s1", NOW - 60_000), Err("bad answer")),
        ] {
            let (s, seen) = (Script::default(), Mutex::default());
            let asks = waiting(&s).await;
            s.say("/open", status, body);
            assert_eq!(put(&s, &asks, NOW, &[Some(true)], &seen).await, want);
        }
        // The platform lets no question wait any more: its first opening holds until its end, and no longer.
        for (at, good) in [(NOW, true), (NOW + 60_000, false)] {
            let (s, seen) = (Script::default(), Mutex::default());
            let asks = waiting(&s).await;
            s.say("/open", 404, json!({}));
            let got = put(&s, &asks, at, &[Some(true)], &seen).await;
            assert_eq!(matches!(got, Ok(Word::Yes(ref o)) if o.action_hash == hash()), good, "{got:?}");
        }
    });
}

#[test]
fn a_waiting_question_is_kept_and_its_once_holds_for_the_opening_that_was_allowed() {
    run(async {
        let s = Script::default();
        let asks = waiting(&s).await;
        // Later questions do not push it out, neither by the clock nor by their number.
        for n in 0..40 {
            let mut other = asked(&format!("x{n}"));
            other["asked"]["expiresAt"] = json!(NOW + DAYS + 60_000 + n);
            s.say("/request", 200, other);
            asks.ask(&s, question(|_| {}), NOW + DAYS).await.unwrap();
        }
        let at = NOW + DAYS;
        let granted = json!({ "actionHash": other_hash(), "expiresAt": at + 60_000, "principal": { "role": "MEMBER" } });
        s.say("/claim", 200, json!({ "status": "claimed", "granted": granted }));
        assert_eq!(asks.claim(&s, "d1").await.unwrap(), json!({ "status": "claimed", "granted": granted }));
        let live = Live { server: &s, asks: &asks, now: &|| at };
        assert!(!live.allowed(&target(|_| {}), Use::Read).await, "the first opening");
        let one = target(|v| { v["actionHash"] = json!(other_hash()); v["expiresAt"] = json!(at + 60_000); });
        assert!(live.allowed(&one, Use::Read).await && !live.allowed(&one, Use::Read).await);
        // Nobody refused it: the word is passed on.
        let asks = waiting(&s).await;
        s.say("/claim", 200, json!({ "status": "refused", "over": true }));
        assert_eq!(asks.claim(&s, "d1").await.unwrap(), json!({ "status": "refused", "over": true }));
        // Without the word of what it stood for it is no waiting question.
        let mut bad = waits("d2");
        bad["asked"].as_object_mut().unwrap().remove("shown");
        s.say("/request", 200, bad);
        assert!(asks.ask(&s, question(|_| {}), NOW).await.is_err());
    });
}
