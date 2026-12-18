use super::*;
use serde_json::json;

pub(in crate::api_proxy) type Responder = fn(reqwest::Request) -> reqwest::Response;

const BASE: &str = "https://api.example.invalid/api/v1";
const PATH: &str = "/relay/sessions/relay_one/events";
const HEADER: &str = "X-Braavo-Pairing-Handle";

struct Proof(bool);
impl owner::Enrollment for Proof {
    fn current(&self) -> bool {
        true
    }
    fn permits(&self, original: &str, relay: &str, event: &Value) -> bool {
        self.0 && original == "ab".repeat(32) && relay == "relay_one" && event == &approval()
    }
}
fn approval() -> Value {
    json!({"type":"approval-request","actionId":"act_1","kind":"sample","dialogText":"synthetic"})
}
fn consent() -> owner::Consent {
    owner::Consent {
        enabled: true,
        trusted_base: parse_base(BASE).unwrap(),
        epoch: 0,
        relay: "relay_one".into(),
        prompt: Box::new(|| Some("fake-password".into())),
        enrollment: Arc::new(Proof(true)),
    }
}
fn event() -> ApiRequest {
    let mut req = request("approval", BASE, "POST", PATH);
    req.body = Some(approval());
    req
}
fn fake(req: reqwest::Request) -> reqwest::Response {
    assert_eq!(req.method(), Method::POST);
    assert_eq!(req.headers()["authorization"], "Bearer synthetic");
    let body = req.body().unwrap().as_bytes().unwrap();
    let data: Value = serde_json::from_slice(body).unwrap();
    let reply = tauri::http::Response::builder();
    if req.url().as_str() == format!("{BASE}/auth/pairing-session") {
        assert!(!req.headers().contains_key(HEADER));
        assert_eq!(data, json!({"side":"owner","password":"fake-password"}));
        return reply
            .status(201)
            .body(json!({"handle":"ab".repeat(32)}).to_string())
            .unwrap()
            .into();
    }
    assert_eq!(req.url().as_str(), format!("{BASE}{PATH}"));
    assert_eq!(data, approval());
    assert_eq!(req.headers().get_all(HEADER).iter().count(), 1);
    assert!(req.headers()[HEADER].is_sensitive());
    assert_eq!(req.headers()[HEADER].as_bytes(), "ab".repeat(32).as_bytes());
    reply
        .status(202)
        .body("untrusted response".to_string())
        .unwrap()
        .into()
}
fn fixture() -> (ApiState, std::path::PathBuf, MemBackend) {
    let dir = tmpdir();
    lock(&dir, BASE);
    let state = ApiState {
        owner_fake: Some(fake),
        ..Default::default()
    };
    (state, dir, signed_in_backend("synthetic", "never-refresh"))
}

#[test]
fn original_pair_only_one_header_no_delivery_claim_or_replay() {
    let (state, dir, be) = fixture();
    run(async {
        let _guard = owner::open(&state, &dir, &be, consent()).await.unwrap();
        let req = event();
        let res = perform_request(&state, &dir, &be, &gov(), &req)
            .await
            .unwrap();
        assert_eq!(res.status, 202);
        assert_eq!(res.body, "{}");
        assert!(res.headers.is_empty());
        assert!(perform_request(&state, &dir, &be, &gov(), &req)
            .await
            .is_err());
        assert_eq!(be.store.lock().unwrap().len(), 2);
    });
}

#[test]
fn wrong_pair_or_unbound_action_never_reaches_wire() {
    for bound in [false, true] {
        let (state, dir, be) = fixture();
        run(async {
            let mut c = consent();
            c.enrollment = Arc::new(Proof(bound));
            let _guard = owner::open(&state, &dir, &be, c).await.unwrap();
            let mut req = event();
            if bound {
                req.body.as_mut().unwrap()["actionId"] = json!("other");
            }
            assert!(perform_request(&state, &dir, &be, &gov(), &req)
                .await
                .is_err());
        });
    }
}

#[test]
fn no_refresh_redirect_retry_or_raw_error() {
    let (mut state, dir, be) = fixture();
    state.owner_fake = Some(|req| {
        if req.url().path().ends_with("/auth/pairing-session") {
            return fake(req);
        }
        assert!(req.headers().contains_key(HEADER));
        tauri::http::Response::builder()
            .status(401)
            .body("private".to_string())
            .unwrap()
            .into()
    });
    run(async {
        let _guard = owner::open(&state, &dir, &be, consent()).await.unwrap();
        let result = perform_request(&state, &dir, &be, &gov(), &event()).await;
        assert!(matches!(result,Err(e) if e=="Owner mirror unavailable"));
    });
}

#[test]
fn no_generic_issuance_or_wrong_origin_or_implicit_prompt() {
    let (state, dir, be) = fixture();
    for path in [
        "/auth/pairing-session",
        "/Auth/%70airing-session/",
        "/auth//pairing-session?x=1",
    ] {
        assert!(prepare_in(&state, &dir, &be, &request("a", BASE, "POST", path)).is_err());
    }
    run(async {
        for (base, enabled) in [
            (BASE, false),
            ("http://localhost/api/v1", true),
            ("https://else.invalid/api/v1", true),
        ] {
            let mut c = consent();
            c.trusted_base = parse_base(base).unwrap();
            c.enabled = enabled;
            c.prompt = Box::new(|| panic!("unexpected prompt"));
            assert!(owner::open(&state, &dir, &be, c).await.is_none());
        }
        let mut c = consent();
        c.prompt = Box::new(|| None);
        assert!(owner::open(&state, &dir, &be, c).await.is_none());
    });
}

#[test]
fn expires_even_idle_and_cannot_cross_sessions_or_non_approval_events() {
    let (state, dir, be) = fixture();
    run(async {
        tokio::time::pause();
        let _guard = owner::open(&state, &dir, &be, consent()).await.unwrap();
        let req = event();
        let p = prepare_in(&state, &dir, &be, &req).unwrap();
        for path in [
            "/relay/sessions/other/events",
            "/relay/sessions/relay_one/events?x=1",
        ] {
            let mut other = event();
            other.path = path.into();
            assert!(owner::mirror(&state, &p, &be, &other).await.is_none());
        }
        let mut other = event();
        other.body = Some(json!({"type":"audit","summary":"test"}));
        assert!(owner::mirror(&state, &p, &be, &other).await.is_none());
        tokio::time::advance(Duration::from_secs(301)).await;
        tokio::task::yield_now().await;
        assert!(owner::mirror(&state, &p, &be, &req).await.is_none());
    });
}

#[test]
fn stops_on_guard_drop_relay_end_or_logout() {
    let (state, dir, be) = fixture();
    run(async {
        for end in 0..3 {
            let guard = owner::open(&state, &dir, &be, consent()).await.unwrap();
            let req = event();
            let p = prepare_in(&state, &dir, &be, &req).unwrap();
            match end {
                0 => drop(guard),
                1 => state.retire_controls(),
                _ => {
                    let mut ended = event();
                    ended.body = Some(json!({"type":"status","state":"ended"}));
                    assert!(owner::mirror(&state, &p, &be, &ended).await.is_none());
                }
            }
            assert!(owner::mirror(&state, &p, &be, &req).await.is_none());
        }
    });
}

#[test]
fn only_the_original_enrollment_can_authorize_a_later_action() {
    use std::sync::atomic::{AtomicBool, Ordering};
    struct Revocable(AtomicBool);
    impl owner::Enrollment for Revocable {
        fn current(&self) -> bool {
            self.0.load(Ordering::Acquire)
        }
        fn permits(&self, _: &str, _: &str, _: &Value) -> bool {
            self.current()
        }
    }
    let (state, dir, be) = fixture();
    run(async {
        let proof = Arc::new(Revocable(AtomicBool::new(true)));
        let mut c = consent();
        c.enrollment = proof.clone();
        let old = owner::open(&state, &dir, &be, c).await.unwrap();
        proof.0.store(false, Ordering::Release);
        assert!(perform_request(&state, &dir, &be, &gov(), &event())
            .await
            .is_err());
        let _fresh = owner::open(&state, &dir, &be, consent()).await.unwrap();
        drop(old);
        assert!(perform_request(&state, &dir, &be, &gov(), &event())
            .await
            .is_ok());
    });
}

#[test]
fn original_ordinary_path_when_off_or_ended_never_receives_a_handle() {
    let (mut state, dir, be) = fixture();
    state.owner_fake = Some(|req| {
        assert!(req.headers().get(HEADER).is_none());
        tauri::http::Response::builder()
            .status(202)
            .body("{}".to_string())
            .unwrap()
            .into()
    });
    run(async {
        assert_eq!(
            perform_request(&state, &dir, &be, &gov(), &event())
                .await
                .unwrap()
                .status,
            202
        );
    });
}

#[test]
fn stale_prepared_end_or_approval_cannot_touch_a_new_lease_on_the_same_relay() {
    let (state, dir, be) = fixture();
    run(async {
        let old = owner::open(&state, &dir, &be, consent()).await.unwrap();
        let mut req = event();
        let p = prepare_in(&state, &dir, &be, &req).unwrap();
        drop(old);
        let _fresh = owner::open(&state, &dir, &be, consent()).await.unwrap();
        assert!(owner::mirror(&state, &p, &be, &req).await.unwrap().is_err());
        for kind in ["audit", "output", "agent-turn", "status"] {
            req.body = Some(json!({"type":kind,"state":"active"}));
            assert!(owner::mirror(&state, &p, &be, &req).await.is_none());
        }
        req.body = Some(json!({"type":"status","state":"ended"}));
        assert!(owner::mirror(&state, &p, &be, &req).await.unwrap().is_err());
        assert!(perform_request(&state, &dir, &be, &gov(), &event())
            .await
            .is_ok());
    });
}

#[test]
fn cancellation_during_native_proof_prevents_network_dispatch() {
    struct Cancel(Mutex<Option<owner::Guard>>);
    impl owner::Enrollment for Cancel {
        fn current(&self) -> bool {
            true
        }
        fn permits(&self, _: &str, _: &str, _: &Value) -> bool {
            drop(self.0.lock().unwrap().take());
            true
        }
    }
    let (mut state, dir, be) = fixture();
    state.owner_fake = Some(|req| {
        assert_eq!(req.url().path(), "/api/v1/auth/pairing-session");
        fake(req)
    });
    run(async {
        let mut c = consent();
        let proof = Arc::new(Cancel(Mutex::new(None)));
        c.enrollment = proof.clone();
        let guard = owner::open(&state, &dir, &be, c).await.unwrap();
        *proof.0.lock().unwrap() = Some(guard);
        assert!(perform_request(&state, &dir, &be, &gov(), &event())
            .await
            .is_err());
        assert!(state.owner.snapshot().is_none());
    });
}

#[test]
fn rejects_relay_identifiers_that_would_change_during_url_encoding() {
    let (state, dir, be) = fixture();
    run(async {
        for bad in ["a:b", "a/b", "..", "a?b", "%61"] {
            let mut c = consent();
            c.relay = bad.into();
            c.prompt = Box::new(|| panic!("prompt for invalid relay"));
            assert!(owner::open(&state, &dir, &be, c).await.is_none());
        }
    });
}

mod enrollment;
