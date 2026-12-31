//! BIL-02 d: the executor client's way through the gate, against a loopback server.
use super::*;
use serde_json::json as value;

/// Unsigned, claims only.
fn access(user: &str, tenant: &str, tag: &str) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    format!("e30.{}.{tag}", URL_SAFE_NO_PAD.encode(value!({ "userId": user, "tenantId": tenant }).to_string()))
}

async fn send(state: &ApiState, dir: &Path, be: &MemBackend, s: &NativeSession, method: &str, path: &str) -> Option<(u16, Value)> {
    let body = (method == "POST").then(|| value!({ "a": 1 }));
    executor_call(state, dir, be, &gov(), s, method, path, body.as_ref(), Duration::from_secs(5), &|| true).await
}

#[test]
fn the_webview_cannot_reach_the_native_executor_routes() {
    let (state, dir, be) = (ApiState::default(), tmpdir(), signed_in_backend("a", "r"));
    let api = "https://api.example.invalid/api/v1";
    lock(&dir, api);
    let ask = |method: &str, path: &str| prepare_in(&state, &dir, &be, &request("x", api, method, path)).err();
    for (method, path) in [
        ("POST", "/executor/v1/claims"), ("POST", "/executor/v1/settlements"), ("POST", "/executor/v1/enroll"), ("POST", "/runs/../executor/v1/claims"), ("DELETE", "/executor/v1/computers/x"),
        ("GET", "/executor/v1/assignments/x/effect?computerId=y"), ("GET", "/executor/v1/assignments/x/effect/"),
    ] {
        assert_eq!(ask(method, path).as_deref(), Some("The computer executor is native"), "{method} {path}");
    }
    assert!(ask("GET", "/executor/v1/offers?runId=r").is_none());
    assert!(ask("POST", "/runs").is_none());
}

#[test]
fn the_session_is_the_signed_in_account_and_its_locked_server() {
    let (state, dir) = (ApiState::default(), tmpdir());
    let be = signed_in_backend(&access("user_1", "tenant_1", "s"), "r");
    assert!(native_session(&state, &dir, &be).is_none(), "no locked server");
    lock(&dir, "https://api.example.invalid/api/v1");
    let (owner, s) = native_session(&state, &dir, &be).unwrap();
    assert_eq!((owner.api.as_str(), owner.tenant_id.as_str(), owner.user_id.as_str()), ("https://api.example.invalid/api/v1", "tenant_1", "user_1"));
    assert!(state.holds(&s));
    state.retire_controls();
    for (u, t) in [("", "t"), ("a\"b", "t"), ("u", "")] {
        assert!(native_session(&state, &dir, &signed_in_backend(&access(u, t, "s"), "r")).is_none());
    }
    assert!(native_session(&state, &dir, &MemBackend::new(&[])).is_none());
}

#[test]
fn a_refresh_that_fails_for_now_is_no_answer() {
    let server = Fake::start(|req| (if req.starts_with("POST /api/v1/auth/refresh") { 503 } else { 401 }, String::new(), "{}".into()));
    let (state, dir, be) = (ApiState::default(), tmpdir(), signed_in_backend(&access("user_1", "tenant_1", "s"), "refresh-value-0001"));
    lock(&dir, &server.api());
    let (_, s) = native_session(&state, &dir, &be).unwrap();
    assert!(run(send(&state, &dir, &be, &s, "GET", "/offers")).is_none());
    assert_eq!(server.hits().len(), 2);
    assert!(state.holds(&s));
}

#[test]
fn a_call_refreshes_once_and_answers_only_for_its_own_session() {
    let server = Fake::start(|req| {
        if req.starts_with("POST /api/v1/auth/refresh") {
            json(r#"{"token":"access-value-0002","refreshToken":"refresh-value-0002"}"#)
        } else if req.contains("access-value-0002") {
            json(r#"{"ok":"access-value-0002"}"#)
        } else {
            (401, String::new(), "{}".into())
        }
    });
    let (state, dir, be) = (ApiState::default(), tmpdir(), signed_in_backend(&access("user_1", "tenant_1", "s"), "refresh-value-0001"));
    lock(&dir, &server.api());
    let (_, s) = native_session(&state, &dir, &be).unwrap();
    run(async {
        let (status, body) = send(&state, &dir, &be, &s, "POST", "/claims").await.unwrap();
        assert_eq!(status, 200);
        assert!(!body.to_string().contains("access-value"), "a credential in an answer is masked");
        let hits = server.hits();
        assert_eq!(hits.len(), 3);
        assert!(hits[2].starts_with("POST /api/v1/executor/v1/claims") && hits[2].contains(r#"{"a":1}"#));
        // Another session: nothing more is sent.
        let ended = NativeSession { epoch: s.epoch + 1, base: s.base.clone() };
        assert!(send(&state, &dir, &be, &ended, "GET", "/offers").await.is_none());
        assert_eq!(server.hits().len(), 3);
    });
}

/// The key store and a new sign-in take time: a Stop that comes meanwhile keeps the request here.
#[test]
fn nothing_is_sent_once_nobody_wants_it() {
    for (asked, sent) in [(0, 0), (1, 2), (2, 3)] {
        let server = Fake::start(|req| {
            if req.starts_with("POST /api/v1/auth/refresh") {
                json(r#"{"token":"access-value-0002","refreshToken":"refresh-value-0002"}"#)
            } else if req.contains("access-value-0002") {
                json("{}")
            } else {
                (401, String::new(), "{}".into())
            }
        });
        let (state, dir, be) = (ApiState::default(), tmpdir(), signed_in_backend(&access("user_1", "tenant_1", "s"), "refresh-value-0001"));
        lock(&dir, &server.api());
        let (_, s) = native_session(&state, &dir, &be).unwrap();
        let left = AtomicUsize::new(asked);
        let wanted = || left.load(SeqCst) > 0 && left.fetch_sub(1, SeqCst) > 0;
        let out = run(executor_call(&state, &dir, &be, &gov(), &s, "POST", "/x", Some(&value!({})), Duration::from_secs(5), &wanted));
        assert_eq!((out.is_some(), server.hits().len()), (asked == 2, sent), "{asked}");
        // The new sign-in is kept, whatever became of the request.
        assert!(state.holds(&s));
    }
}

// EK1-06: the caller proof ------------------------------------------------------

use crate::computer_executor::{caller::Caller, key};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

/// Counts the reads of a computer key, and can refuse them.
struct Watched {
    inner: MemBackend,
    reads: AtomicUsize,
    dead: AtomicBool,
}
#[cfg(test)]
impl SecretBackend for Watched {
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.inner.set(account, secret)
    }
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        if account.starts_with("executor.key.") {
            self.reads.fetch_add(1, SeqCst);
            if self.dead.load(SeqCst) {
                return Err("locked".into());
            }
        }
        self.inner.get(account)
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        self.inner.delete(account)
    }
    fn secure(&self) -> bool {
        true
    }
}

/// A signed-in app with the switch as given, before a server that answers with `handler`.
struct App {
    state: ApiState,
    dir: std::path::PathBuf,
    be: Watched,
    server: Fake,
}

impl App {
    fn new(on: bool, handler: impl Fn(&str) -> (u16, String, String) + Send + 'static) -> Self {
        let server = Fake::start(handler);
        let dir = tmpdir();
        lock(&dir, &server.api());
        let be = Watched { inner: signed_in_backend(&access("user_1", "tenant_1", "first"), &"a".repeat(16)), reads: AtomicUsize::new(0), dead: AtomicBool::new(false) };
        App { state: ApiState { caller: Caller::switched(on), ..ApiState::default() }, dir, be, server }
    }
    fn owner(&self) -> key::Owner {
        key::Owner { api: self.server.api(), tenant_id: "tenant_1".into(), user_id: "user_1".into() }
    }
    /// The key of this account, and no read counted for making it.
    fn enroll(&self) -> (String, String, Vec<u8>) {
        let made = key::enrolled_for_test(&self.be, &self.owner());
        self.be.reads.store(0, SeqCst);
        made
    }
    /// One request of the webview, with everything it could say about a proof.
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<ApiResponse, String> {
        let req = value!({ "id": "1", "apiUrl": self.server.api(), "method": method, "path": path, "body": body, "caller": "forged", "headers": { "x-braavo-caller": "forged" } });
        run(perform_request(&self.state, &self.dir, &self.be, &gov(), &serde_json::from_value(req).unwrap()))
    }
    fn reads(&self) -> usize {
        self.be.reads.load(SeqCst)
    }
}

fn proof(hit: &str) -> Option<&str> {
    let mut all = hit.lines().filter_map(|l| l.split_once(": ").filter(|(name, _)| name.eq_ignore_ascii_case("x-braavo-caller")).map(|(_, v)| v));
    let one = all.next();
    assert!(all.next().is_none(), "one proof at most");
    one
}

/// The proof of `hit`, checked over exactly this operation and body hash. Returns its request id.
fn checked(hit: &str, (computer, key_id, public): &(String, String, Vec<u8>), operation: &str, hash: &str) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let parts: Vec<&str> = proof(hit).expect("a proof").split('.').collect();
    let [v, kind, c, k, request, at, signature] = parts[..] else { panic!("{parts:?}") };
    assert_eq!((v, kind, c, k), ("1", "executor", computer.as_str(), key_id.as_str()));
    assert!(crate::computer_dispatch::is_uuid(request) && &request[14..15] == "4" && request == request.to_lowercase());
    assert!(crate::computer_dispatch::wall_ms().abs_diff(at.parse().unwrap()) < 30_000);
    let text = format!(r#"["braavo.caller",1,"ES256","{operation}","tenant_1","user_1","executor","{c}","{k}","{request}",{at},"{hash}"]"#);
    let signature = URL_SAFE_NO_PAD.decode(signature).unwrap();
    ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, public).verify(text.as_bytes(), &signature).expect("the signature");
    request.to_owned()
}

/// Computed with Node: no body, and `{"a":"x","n":1}`.
const EMPTY: &str = "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b";
const SMALL: &str = "a0c11f14697d730deb653e53cee476063ce9d338c8787645419138b9a0167385";

#[test]
fn while_the_switch_is_off_no_key_is_read_and_no_request_changes() {
    let app = App::new(false, |_| json("{}"));
    app.enroll();
    assert_eq!(app.ask("POST", "/pipelines/p/run", Some(value!({ "a": 1 }))).unwrap().status, 200);
    assert!(app.server.hits().iter().all(|h| proof(h).is_none()));
    assert_eq!(app.reads(), 0);
}

#[test]
fn every_covered_request_of_an_enrolled_app_carries_its_own_proof() {
    let app = App::new(true, |_| json("{}"));
    let key = app.enroll();
    let mut ids = std::collections::BTreeSet::new();
    for (method, path, body, operation, hash) in [
        ("POST", "/media/generate", Some(value!({ "n": 1.0, "a": "x" })), "media.generate", SMALL),
        ("POST", "/pipelines/p%20q/run?x=1&y=%C3%A9", None, "POST /pipelines/p%20q/run?x=1&y=%C3%A9", EMPTY),
        ("POST", "/runs", None, "POST /runs", EMPTY),
        ("POST", "/runs", None, "POST /runs", EMPTY),
        ("PATCH", "/agents/a", Some(value!({ "a": "x", "n": 1 })), "PATCH /agents/a", SMALL),
        ("DELETE", "/runs/r", None, "DELETE /runs/r", EMPTY),
    ] {
        assert_eq!(app.ask(method, path, body).unwrap().status, 200);
        ids.insert(checked(app.server.hits().last().unwrap(), &key, operation, hash));
    }
    assert_eq!((ids.len(), app.reads()), (6, 1), "a new id each time, one look into the key store");
    for (method, path) in [("GET", "/runs"), ("POST", "/auth/verify"), ("POST", "/x/../auth/verify")] {
        app.ask(method, path, None).unwrap();
        assert!(proof(app.server.hits().last().unwrap()).is_none(), "{method} {path}");
    }
    // Another account of this server has no key here, and none is made for it.
    app.state.retire_controls();
    switch_account(&app.be, &access("user_2", "tenant_1", "other"));
    app.ask("POST", "/runs", None).unwrap();
    app.ask("POST", "/runs", None).unwrap();
    assert!(app.server.hits().iter().rev().take(2).all(|h| proof(h).is_none()));
    assert_eq!((app.reads(), app.be.inner.store.lock().unwrap().keys().filter(|k| k.starts_with("executor.key.")).count()), (2, 1));
}

/// BIL-03: a decision of this process is a changing request like any other. An executor request proves
/// itself with its own signature.
#[test]
fn a_native_decision_carries_a_proof_and_an_executor_request_none() {
    for on in [false, true] {
        let app = App::new(on, |_| json("{}"));
        let key = app.enroll();
        let (_, session) = native_session(&app.state, &app.dir, &app.be).unwrap();
        let limit = std::time::Duration::from_secs(5);
        app.be.reads.store(0, SeqCst);
        run(async {
            let body = value!({ "n": 1, "a": "x" });
            assert_eq!(native_call(&app.state, &app.dir, &app.be, &gov(), &session, "POST", "/approvals/ap_1/decide", Some(&body), limit, &|| true).await.unwrap().0, 200);
            assert_eq!(executor_call(&app.state, &app.dir, &app.be, &gov(), &session, "POST", "/claim", Some(&body), limit, &|| true).await.unwrap().0, 200);
        });
        let hits = app.server.hits();
        assert!(hits.len() == 2 && proof(&hits[1]).is_none());
        if on {
            checked(&hits[0], &key, "POST /approvals/ap_1/decide", SMALL);
        } else {
            assert!(proof(&hits[0]).is_none() && app.reads() == 0);
        }
    }
}

#[test]
fn the_retry_after_a_renewed_login_is_a_new_attempt_and_a_refusal_is_final() {
    let fresh = access("user_1", "tenant_1", "second");
    let answer = value!({ "token": fresh, "refreshToken": "b".repeat(16) }).to_string();
    let app = App::new(true, move |req| {
        if req.starts_with("POST /api/v1/auth/refresh") {
            json(&answer)
        } else if req.contains(&fresh) {
            (403, String::new(), r#"{"code":"CALLER_IDENTITY_REQUIRED"}"#.into())
        } else {
            (401, String::new(), "{}".into())
        }
    });
    let key = app.enroll();
    let r = app.ask("POST", "/runs", None).unwrap();
    assert!(r.status == 403 && r.body.contains("CALLER_IDENTITY_REQUIRED"));
    assert!(!r.headers.keys().any(|k| k.contains("caller")) && !r.body.contains(&key.0));
    let hits = app.server.hits();
    assert_eq!(hits.len(), 3, "the 403 is not tried again");
    assert!(proof(&hits[1]).is_none(), "the refresh carries none");
    assert_ne!(checked(&hits[0], &key, "POST /runs", EMPTY), checked(&hits[2], &key, "POST /runs", EMPTY));
}

#[test]
fn without_a_usable_key_the_request_goes_out_without_a_proof() {
    let app = App::new(true, |_| json("{}"));
    // No key: none is made, and the store is not asked each time.
    for _ in 0..2 {
        assert_eq!(app.ask("POST", "/runs", None).unwrap().status, 200);
    }
    assert_eq!(app.reads(), 1);
    // Enrolled meanwhile; the store does not answer, then it does.
    let key = app.enroll();
    app.state.caller.clear();
    app.be.dead.store(true, SeqCst);
    assert_eq!(app.ask("POST", "/runs", None).unwrap().status, 200);
    assert!(app.server.hits().iter().all(|h| proof(h).is_none()));
    app.be.dead.store(false, SeqCst);
    app.ask("POST", "/runs", None).unwrap();
    checked(app.server.hits().last().unwrap(), &key, "POST /runs", EMPTY);
}

#[test]
fn a_sign_out_while_the_key_is_read_stops_the_request_and_leaves_no_copy() {
    let app = App::new(true, |_| json("{}"));
    app.enroll();
    let (reached, resume) = app.state.pause_at("caller", 0);
    let r = std::thread::scope(|s| {
        let h = s.spawn(|| app.ask("POST", "/runs", None));
        reached.recv_timeout(WAIT).expect("checkpoint not reached");
        clear_local(&app.state, &app.dir, &app.be, &gov()).unwrap();
        resume.send(()).unwrap();
        h.join().unwrap()
    });
    assert!(r.is_err() && app.server.hits().is_empty());
    let before = app.reads();
    assert!(app.state.caller.header(&app.be, &app.owner(), "POST", "/runs", None, 1).is_some());
    assert_eq!(app.reads(), before + 1, "read again, not kept");
}
