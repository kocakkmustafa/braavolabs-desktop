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
    executor_call(state, dir, be, &gov(), s, method, path, body.as_ref(), Duration::from_secs(5)).await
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
