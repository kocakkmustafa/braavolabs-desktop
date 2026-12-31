//! BIL-03: the whole way of a site permission with real HTTP: this process's own session, the API
//! gate, a loopback platform and a scripted browser. A revoke on the server is felt by the next use.
use super::*;
use crate::site_read::server::{self, Server, Wanted};
use serde_json::json as value;
use std::sync::atomic::{AtomicU8, Ordering};

struct Site<'a> {
    state: &'a ApiState,
    dir: &'a Path,
    backend: &'a MemBackend,
    gov: Governance,
    owner: crate::computer_executor::key::Owner,
    session: NativeSession,
}

impl Server for Site<'_> {
    fn tenant_id(&self) -> &str {
        &self.owner.tenant_id
    }
    fn user_id(&self) -> &str {
        &self.owner.user_id
    }
    async fn post_while(&self, route: &str, body: &Value, limit: Duration, wanted: Wanted<'_>) -> Option<(u16, Value)> {
        native_call(self.state, self.dir, self.backend, &self.gov, &self.session, "POST", route, Some(body), limit, wanted).await
    }
    async fn ask_phone(&self, question: Value) -> Result<Value, bool> {
        site_ask_phone(self.state, self.dir, self.backend, &self.session, question).await
    }
}

fn access() -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    format!("e30.{}.s", URL_SAFE_NO_PAD.encode(value!({ "userId": "u1", "tenantId": "t1" }).to_string()))
}

const ASKED: u8 = 0;
const APPROVED: u8 = 1;
const SAVED: u8 = 2;
const REVOKED: u8 = 3;

#[test]
fn from_the_question_to_the_server_revoke_the_next_use_is_refused() {
    let now = crate::now_ms();
    let at = Arc::new(AtomicU8::new(ASKED));
    let server = {
        let at = at.clone();
        Fake::start(move |req| {
            let (head, body) = req.split_once("\r\n\r\n").unwrap();
            assert!(head.to_ascii_lowercase().contains("authorization: bearer "), "the person's own session");
            let body: Value = serde_json::from_str(body).unwrap();
            let path = head.split(' ').nth(1).unwrap().trim_start_matches("/api/v1");
            let was = at.load(Ordering::SeqCst);
            let reply = match path {
                "/site-permissions/v1/request" => value!({ "asked": { "decisionId": "ap_1", "actionHash": format!("v1:{}", "a".repeat(64)), "expiresAt": now + 600_000 } }),
                "/site-permissions/v1/claim" if was == APPROVED => {
                    at.store(SAVED, Ordering::SeqCst);
                    value!({ "status": "claimed" })
                }
                "/site-permissions/v1/claim" => value!({ "status": "pending" }),
                "/approvals/ap_1/decide" => {
                    assert_eq!(body, value!({ "decision": "APPROVED", "client": { "channel": "desktop" } }));
                    at.store(APPROVED, Ordering::SeqCst);
                    value!({})
                }
                "/site-permissions/v1/check" => value!({ "allowed": was == SAVED && body["decisionId"] == "ap_1", "policyRevision": "42" }),
                other => panic!("{other}"),
            };
            json(&reply.to_string())
        })
    };
    let (state, dir, be) = (ApiState::default(), tmpdir(), signed_in_backend(&access(), "r"));
    lock(&dir, &server.api());
    let (owner, session) = native_session(&state, &dir, &be).unwrap();
    let site = Site { state: &state, dir: &dir, backend: &be, gov: gov(), owner, session };
    run(async {
        crate::site_read::tests::whole_path(&site, now, value!({ "channel": "desktop" }), &|| at.store(REVOKED, Ordering::SeqCst)).await;
        // Signed out: the same session asks nothing more.
        let sent = server.hits().len();
        *state.epoch_guard() += 1;
        state.retire_controls();
        assert!(site.post("/site-permissions/v1/check", &value!({}), Duration::from_secs(5)).await.is_none());
        assert_eq!(server.hits().len(), sent);
    });
}

/// The sign-in is renewed while an answer is on its way, and the Stop comes in between: a yes stays here,
/// a no still arrives.
#[test]
fn a_yes_is_not_sent_again_after_a_stop_and_a_no_is() {
    use std::sync::atomic::AtomicBool;
    for (yes, stops, taken) in [(true, true, false), (true, false, true), (false, true, true)] {
        let stopped = Arc::new(AtomicBool::new(false));
        let seen = stopped.clone();
        let fresh = access();
        let server = Fake::start(move |req| {
            if req.starts_with("POST /api/v1/auth/refresh") {
                seen.store(stops, Ordering::SeqCst);
                json(&value!({ "token": fresh, "refreshToken": "refresh-value-0002" }).to_string())
            } else if req.contains("access-value-0001") {
                (401, String::new(), "{}".into())
            } else {
                json("{}")
            }
        });
        let (state, dir, be) = (ApiState::default(), tmpdir(), signed_in_backend(&access().replace(".s", ".access-value-0001"), "refresh-value-0001"));
        lock(&dir, &server.api());
        let (owner, session) = native_session(&state, &dir, &be).unwrap();
        let site = Site { state: &state, dir: &dir, backend: &be, gov: gov(), owner, session };
        let client = yes.then(|| value!({ "channel": "desktop" }));
        let done = run(server::decide(&site, "ap_1", client, &|| !stopped.load(Ordering::SeqCst)));
        let sent = server.hits().iter().filter(|h| h.starts_with("POST /api/v1/approvals/ap_1/decide")).count();
        assert_eq!((done, sent), (taken, if taken { 2 } else { 1 }), "yes {yes}, stop {stops}");
    }
}
