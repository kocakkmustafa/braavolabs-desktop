use super::*;
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use std::time::{SystemTime, UNIX_EPOCH};
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}
thread_local! {
    static UNTIL:u64=now()+100000;
    static CHECKS:Cell<u32>=const{Cell::new(0)};
    /// The answer of the cost-quote route; none = an older server without it.
    static QUOTE:RefCell<Option<(u16,Value)>>=const{RefCell::new(None)};
    static QUOTES:Cell<u32>=const{Cell::new(0)};
    static REVIEWS:Cell<u32>=const{Cell::new(0)};
}
fn quote(upper: Value, valid_until: &str) -> Value {
    let (status, enforced) = match upper.is_null() {
        true => ("unbounded", Value::Null),
        false => ("verified", json!("provider-spend-cap")),
    };
    json!({"version":"run-cost-quote.v1","pipelineId":"pipe_1","status":status,"upperBoundUsd":upper,
        "taskBudgetUsd":upper,"enforcedBy":enforced,"unverifiedReasons":[],"quoteId":"f".repeat(64),
        "validUntil":valid_until})
}
const REQUEST: &str = "f734562b-362c-41fb-84da-0123456789ab";
fn responder(req: reqwest::Request) -> reqwest::Response {
    if req.url().path() == "/api/v1/pipelines/pipe_1/cost-quote" {
        CHECKS.with(|n| assert_eq!(n.get(), 1, "read before the person is asked"));
        QUOTES.with(|n| n.set(n.get() + 1));
        assert_eq!(req.method(), Method::POST);
        assert_eq!(req.headers()["authorization"], "Bearer synthetic");
        assert_eq!(req.body().unwrap().as_bytes().unwrap(), b"{}");
        let (status, body) = QUOTE
            .with(|q| q.borrow().clone())
            .unwrap_or((404, json!({})));
        return tauri::http::Response::builder()
            .status(status)
            .body(body.to_string())
            .unwrap()
            .into();
    }
    if req.url().path() == "/api/v1/pipelines/pipe_1/paired-review" {
        CHECKS.with(|n| assert_eq!(n.get(), 2));
        assert_eq!(req.headers()[HEADER].as_bytes(), "ab".repeat(32).as_bytes());
        assert_eq!(req.headers()["authorization"], "Bearer synthetic");
        assert_eq!(req.method(), Method::POST);
        let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
        let hash = format!(
            "{:x}",
            Sha256::digest(format!("BRAAVO-PAIR|1|{}", "c".repeat(64)).as_bytes())
        );
        REVIEWS.with(|n| n.set(n.get() + 1));
        let mut expected = json!({"pairedStep":{"requestId":REQUEST,"surface":"desktop",
            "relaySessionId":"relay_one","deviceId":"phone","keyId":"key","challengeHash":hash}});
        if let Some((_, answer)) = QUOTE.with(|q| q.borrow().clone()) {
            if answer["consentRequired"] == true {
                expected["costConsent"] = json!({"quoteId":"f".repeat(64),
                    "upperBoundUsd":answer["quote"]["upperBoundUsd"]});
            }
        }
        assert_eq!(body, expected);
        return tauri::http::Response::builder().status(201).body(json!({
            "reviewOnly":true,"runId":format!("pr16_{REQUEST}"),"approvalId":format!("p16_{REQUEST}")
        }).to_string()).unwrap().into();
    }
    let Some(route) = req.url().path().strip_prefix("/api/v1/device-pairing/v1/") else {
        if req.url().path().ends_with("/events") {
            CHECKS.with(|n| assert_eq!(n.get(), 2));
        }
        return fake(req);
    };
    assert_eq!(req.headers()[HEADER].as_bytes(), "ab".repeat(32).as_bytes());
    assert!(req.headers()[HEADER].is_sensitive());
    assert_eq!(req.headers()["authorization"], "Bearer synthetic");
    assert_eq!(req.method(), Method::POST);
    let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
    let qr = format!("BRAAVO-PAIR|1|{}", "c".repeat(64));
    let hash = format!("{:x}", Sha256::digest(qr.as_bytes()));
    let expires = UNTIL.with(|v| *v);
    let pair = json!({"deviceId":"phone","keyId":"key"});
    let result = match route {
        "issue" => {
            assert_eq!(body, json!({}));
            json!({"qrText":qr,"link":format!("braavolabs://pair/v1#{}","c".repeat(64)),"expiresAtMs":expires})
        }
        "delegation/review" | "delegation/status" => {
            let mut end = expires;
            if route.ends_with("status") {
                CHECKS.with(|n| n.set(n.get() + 1));
                assert_eq!(
                    body,
                    json!({"challengeHash":hash,"intentId":"d".repeat(64)})
                );
                end = now() + 200000;
            } else {
                assert_eq!(body, json!({"challengeHash":hash}));
            }
            json!({"deviceId":"phone","keyId":"key","intentId":"d".repeat(64),"fingerprint":"e".repeat(64),"expiresAtMs":end})
        }
        "delegation/decide" => {
            let decision = &body["decision"];
            assert_eq!(
                body,
                json!({"password":"fresh","fingerprint":"e".repeat(64),"intentId":"d".repeat(64),"decision":decision})
            );
            if decision == "DENY" {
                json!({"decision":"DENY"})
            } else {
                assert_eq!(decision, "APPROVE");
                json!({"decision":"APPROVE","validUntil":now()+50000})
            }
        }
        "list" => {
            assert_eq!(body, json!({}));
            json!({"devices":[pair]})
        }
        "revoke" => {
            assert_eq!(
                body,
                json!({"deviceId":"phone","keyId":"key","confirmed":true})
            );
            pair
        }
        _ => panic!(),
    };
    tauri::http::Response::builder()
        .status(200)
        .body(result.to_string())
        .unwrap()
        .into()
}
fn setup() -> (ApiState, std::path::PathBuf, MemBackend) {
    CHECKS.with(|n| n.set(0));
    QUOTE.with(|q| *q.borrow_mut() = None);
    QUOTES.with(|n| n.set(0));
    REVIEWS.with(|n| n.set(0));
    let (mut state, dir, be) = fixture();
    state.owner_fake = Some(responder);
    let mut reg = request("register", BASE, "POST", "/relay/sessions");
    reg.body = Some(json!({"surface":"desktop"}));
    let p = prepare_in(&state, &dir, &be, &reg).unwrap();
    let ticket = state.relay.observe(&state, &p, &reg).unwrap();
    state.relay.complete(ticket, r#"{"sessionId":"relay_one"}"#);
    (state, dir, be)
}
fn op(mut v: Value) -> Value {
    v["relay"] = json!("relay_one");
    v["flow"] = json!(REQUEST);
    v
}
async fn call(s: &ApiState, d: &Path, b: &MemBackend, v: Value) -> Option<Value> {
    owner::enroll::step(s, d, b, op(v), |_| async { true }).await
}
async fn start(s: &ApiState, d: &Path, b: &MemBackend) {
    call(s, d, b, json!({"op":"prepare"})).await.unwrap();
    let view = call(s, d, b, json!({"op":"open","password":"fake-password"}))
        .await
        .unwrap();
    assert_eq!(view.as_object().unwrap().len(), 1);
}
async fn review(s: &ApiState, d: &Path, b: &MemBackend) {
    start(s, d, b).await;
    let qr = call(s, d, b, json!({"op":"issue"})).await.unwrap();
    assert!(qr.get("link").is_none());
    assert!(qr["qrText"].as_str().unwrap().starts_with("BRAAVO-PAIR|1|"));
    assert_eq!(
        call(s, d, b, json!({"op":"review"})).await.unwrap(),
        json!({"deviceId":"phone","keyId":"key"})
    );
}
fn approve() -> Value {
    json!({"op":"approve","password":"fresh","fingerprint":"e".repeat(64)})
}

#[test]
fn enrolled_original_rechecked_then_revoked() {
    let (s, d, b) = setup();
    run(async {
        review(&s, &d, &b).await;
        call(&s, &d, &b, approve()).await.unwrap();
        call(&s, &d, &b, json!({"op":"verify"})).await.unwrap();
        assert_eq!(
            perform_request(&s, &d, &b, &gov(), &event())
                .await
                .unwrap()
                .status,
            202
        );
        assert_eq!(
            call(&s, &d, &b, json!({"op":"list"})).await.unwrap()["devices"][0]["deviceId"],
            "phone"
        );
        call(&s, &d, &b, json!({"op":"revoke","index":0}))
            .await
            .unwrap();
        assert!(s.owner.snapshot().is_none());
    });
}
#[test]
fn bad_fingerprint_explicit_denial_and_cancel_during_prompt() {
    for i in 0..5 {
        let (s, d, b) = setup();
        run(async {
            review(&s, &d, &b).await;
            match i {
                0 => assert!(call(
                    &s,
                    &d,
                    &b,
                    json!({"op":"approve","password":"fresh","fingerprint":"a".repeat(64)})
                )
                .await
                .is_none()),
                1 => assert!(call(&s, &d, &b, json!({"op":"deny","password":"fresh"}))
                    .await
                    .is_some()),
                2 => assert!(owner::enroll::step(&s, &d, &b, op(approve()), |_| async {
                    call(&s, &d, &b, json!({"op":"cancel"})).await.unwrap();
                    true
                })
                .await
                .is_none()),
                3 => assert!(owner::enroll::step(&s, &d, &b, op(approve()), |_| async {
                    s.retire_controls();
                    true
                })
                .await
                .is_none()),
                _ => assert!(
                    owner::enroll::step(&s, &d, &b, op(approve()), |_| async { false })
                        .await
                        .is_none()
                ),
            }
            assert!(s.owner.snapshot().is_none());
        });
    }
}
#[test]
fn list_cannot_prove_pair_and_generic_proxy_cannot_enroll() {
    let (s, d, b) = setup();
    run(async {
        start(&s, &d, &b).await;
        call(&s, &d, &b, json!({"op":"list"})).await.unwrap();
        assert!(call(&s, &d, &b, json!({"op":"verify"})).await.is_none());
        assert!(s.owner.snapshot().is_none());
        for path in [
            "/device-pairing/v1/issue",
            "//device-pairing/v1/list",
            "/device-pairing/v1/delegation/decide",
            "/approval-frames/v1/deposit",
            "//approval-frames/v1/revoke",
        ] {
            assert!(prepare_in(&s, &d, &b, &request("test", BASE, "POST", path)).is_err());
        }
    });
}
#[test]
fn changed_pair_before_send_blocks_dispatch() {
    let (mut s, d, b) = setup();
    run(async {
        review(&s, &d, &b).await;
        call(&s, &d, &b, approve()).await.unwrap();
        call(&s, &d, &b, json!({"op":"verify"})).await.unwrap();
        s.owner_fake = Some(|req| {
            assert!(req.url().path().ends_with("/status"));
            tauri::http::Response::builder().status(200).body(json!({"deviceId":"other","keyId":"key","intentId":"d".repeat(64),"fingerprint":"e".repeat(64),"expiresAtMs":now()+10000}).to_string()).unwrap().into()
        });
        assert!(perform_request(&s, &d, &b, &gov(), &event()).await.is_err());
        assert!(s.owner.snapshot().is_none());
    });
}

#[test]
fn expired_challenge_cannot_be_reviewed() {
    let (mut s, d, b) = setup();
    run(async {
        start(&s, &d, &b).await;
        s.owner_fake = Some(|req| {
            assert!(req.url().path().ends_with("/issue"));
            tauri::http::Response::builder().status(200).body(json!({"qrText":format!("BRAAVO-PAIR|1|{}","c".repeat(64)),"link":format!("braavolabs://pair/v1#{}","c".repeat(64)),"expiresAtMs":now()-1}).to_string()).unwrap().into()
        });
        assert!(call(&s, &d, &b, json!({"op":"issue"})).await.is_none());
        assert!(s.owner.snapshot().is_none());
    });
}

#[test]
fn earlier_event_cannot_gain_authority_or_end_successor() {
    let (s, d, b) = setup();
    run(async {
        review(&s, &d, &b).await;
        let req = event();
        let before = prepare_in(&s, &d, &b, &req).unwrap();
        call(&s, &d, &b, approve()).await.unwrap();
        call(&s, &d, &b, json!({"op":"verify"})).await.unwrap();
        assert!(perform_prepared(&s, &before, &b, &gov(), &req)
            .await
            .is_err());
        let mut end = event();
        end.body = Some(json!({"type":"status","state":"ended"}));
        let old = prepare_in(&s, &d, &b, &end).unwrap();
        start(&s, &d, &b).await;
        assert!(perform_prepared(&s, &old, &b, &gov(), &end).await.is_err());
        call(&s, &d, &b, json!({"op":"list"})).await.unwrap();
    });
}

#[test]
fn unbound_events_remain_ordinary_and_revoked_status_erases_evidence() {
    for revoked in [true, false] {
        let (mut s, d, b) = setup();
        run(async {
            review(&s, &d, &b).await;
            let mut req = event();
            if !revoked {
                req.body.as_mut().unwrap()["actionId"] = json!("unbound");
            }
            let early = prepare_in(&s, &d, &b, &req).unwrap();
            call(&s, &d, &b, approve()).await.unwrap();
            call(&s, &d, &b, json!({"op":"verify"})).await.unwrap();
            if revoked {
                s.owner_fake = Some(|req| {
                    assert!(req.url().path().ends_with("/status"));
                    tauri::http::Response::builder()
                        .status(403)
                        .body(String::new())
                        .unwrap()
                        .into()
                });
            }
            if !revoked {
                s.owner_fake = Some(|req| {
                    assert!(req.url().path().ends_with("/events"));
                    assert!(!req.headers().contains_key(HEADER));
                    tauri::http::Response::builder()
                        .status(202)
                        .body("{}".to_owned())
                        .unwrap()
                        .into()
                });
                assert_eq!(
                    perform_prepared(&s, &early, &b, &gov(), &req)
                        .await
                        .unwrap()
                        .status,
                    202
                );
                assert_eq!(
                    perform_request(&s, &d, &b, &gov(), &req)
                        .await
                        .unwrap()
                        .status,
                    202
                );
                assert!(call(&s, &d, &b, json!({"op":"local"})).await.is_some());
                return;
            }
            assert!(perform_request(&s, &d, &b, &gov(), &req).await.is_err());
            assert!(s.owner.snapshot().is_none());
            assert!(s.relay.erased());
            assert!(call(&s, &d, &b, json!({"op":"local"})).await.is_none());
        });
    }
}

#[test]
fn idle_review_expires_without_another_command_and_old_timer_spares_replacement() {
    for replace in [true, false] {
        let (s, d, b) = setup();
        run(async {
            tokio::time::pause();
            review(&s, &d, &b).await;
            tokio::task::yield_now().await;
            if replace {
                start(&s, &d, &b).await;
            }
            tokio::time::advance(std::time::Duration::from_secs(121)).await;
            tokio::task::yield_now().await;
            assert_eq!(s.owner.snapshot().is_some(), replace);
            assert_eq!(s.relay.erased(), !replace);
        });
    }
}

#[test]
fn explicit_link_only_returns_verified_uri_and_uses_same_review() {
    let (s, d, b) = setup();
    run(async {
        start(&s, &d, &b).await;
        let view = call(&s, &d, &b, json!({"op":"link"})).await.unwrap();
        assert_eq!(view.as_object().unwrap().len(), 2);
        assert_eq!(
            view["link"],
            format!("braavolabs://pair/v1#{}", "c".repeat(64))
        );
        assert!(view["expiresAtMs"].as_u64().unwrap() > now());
        assert_eq!(
            call(&s, &d, &b, json!({"op":"review"})).await.unwrap(),
            json!({"deviceId":"phone","keyId":"key"})
        );
        assert!(call(&s, &d, &b, json!({"op":"link"})).await.is_none());
    });
}

#[test]
fn mismatched_link_retires_the_flow_before_display() {
    let (mut s, d, b) = setup();
    run(async {
        start(&s, &d, &b).await;
        s.owner_fake = Some(|req| {
            assert!(req.url().path().ends_with("/issue"));
            let body = json!({
                "qrText": format!("BRAAVO-PAIR|1|{}", "c".repeat(64)),
                "link": format!("braavolabs://pair/v1#{}", "a".repeat(64)),
                "expiresAtMs": now() + 10000
            });
            tauri::http::Response::builder()
                .status(200)
                .body(body.to_string())
                .unwrap()
                .into()
        });
        assert!(call(&s, &d, &b, json!({"op":"link"})).await.is_none());
        assert!(s.owner.snapshot().is_none());
    });
}

#[test]
fn verified_review_only_once_after_consent() {
    for mode in ["send", "cancel", "path", "stop"] {
        let (s, d, b) = setup();
        run(async {
            review(&s, &d, &b).await;
            call(&s, &d, &b, approve()).await.unwrap();
            call(&s, &d, &b, json!({"op":"verify"})).await.unwrap();
            let request =
                json!({"op":"requestReview","pipeline":if mode=="path" {"../bad"} else {"pipe_1"}});
            let result = owner::enroll::step(&s, &d, &b, op(request.clone()), |message| {
                assert!(message.contains("pipe_1") && message.contains("No execution"));
                assert!(!message.contains("Cost limit"));
                if mode == "stop" {
                    s.relay.reset(&s);
                }
                std::future::ready(mode != "cancel")
            })
            .await;
            if mode == "send" {
                assert_eq!(
                    result.unwrap(),
                    json!({"runId":format!("pr16_{REQUEST}"),"approvalId":format!("p16_{REQUEST}")})
                );
            } else {
                assert!(result.is_none());
            }
            assert!(call(&s, &d, &b, request).await.is_none());
            CHECKS.with(|n| assert_eq!(n.get(), if mode == "send" { 3 } else { 1 }));
        });
    }
}

const FAR: &str = "2999-01-01T00:00:00.000Z";
/// One request for a review against this answer of the cost-quote route:
/// what the person was asked, and whether a review came back.
fn reviewed(status: u16, answer: Value) -> (Option<String>, bool) {
    let (s, d, b) = setup();
    QUOTE.with(|q| *q.borrow_mut() = Some((status, answer)));
    let asked = RefCell::new(None);
    let mut done = false;
    run(async {
        review(&s, &d, &b).await;
        call(&s, &d, &b, approve()).await.unwrap();
        call(&s, &d, &b, json!({"op":"verify"})).await.unwrap();
        let request = json!({"op":"requestReview","pipeline":"pipe_1"});
        done = owner::enroll::step(&s, &d, &b, op(request.clone()), |message| {
            *asked.borrow_mut() = Some(message);
            std::future::ready(true)
        })
        .await
        .is_some();
        assert!(call(&s, &d, &b, request).await.is_none(), "one attempt");
    });
    QUOTES.with(|n| assert_eq!(n.get(), 1));
    REVIEWS.with(|n| assert_eq!(n.get(), u32::from(done)));
    (asked.into_inner(), done)
}

#[test]
fn required_consent_shows_the_limit_and_sends_exactly_that_quote() {
    let answer = |upper| json!({"quote":quote(upper, FAR),"consentRequired":true});
    let (asked, done) = reviewed(200, answer(json!("5.000000")));
    let asked = asked.unwrap();
    assert!(done && asked.contains("\nCost limit you approve: USD 5.000000\n"));
    let (asked, done) = reviewed(200, answer(Value::Null));
    let asked = asked.unwrap();
    assert!(done && asked.contains("\nCost limit you approve: unknown, not verified\n"));
    assert!(!asked.contains("USD"), "unknown is never an amount");
}

#[test]
fn without_the_server_switch_the_review_is_asked_as_before() {
    let (asked, done) = reviewed(
        200,
        json!({"quote":quote(json!("5.000000"), FAR),"consentRequired":false}),
    );
    assert!(done && !asked.unwrap().contains("Cost limit"));
    // Off and unreadable, or no quote right now: the review does not depend on it.
    for (status, answer) in [
        (200, json!({"consentRequired":false})),
        (429, json!({})),
        (500, json!({})),
    ] {
        let (asked, done) = reviewed(status, answer);
        assert!(done && !asked.unwrap().contains("Cost limit"), "{status}");
    }
}

#[test]
fn an_unclear_offer_sends_no_review_and_a_wrong_clock_blocks_none() {
    let good = json!({"quote":quote(json!("5.000000"), FAR),"consentRequired":true});
    assert_eq!(reviewed(200, json!({})), (None, false));
    let mut late = good;
    late["quote"]["validUntil"] = json!("2020-01-01T00:00:00Z");
    let (asked, done) = reviewed(200, late);
    assert!(asked.is_some() && done); // the server decides about its own time
}

#[test]
fn an_offer_ends_five_minutes_after_it_arrived() {
    use owner::enroll::offer_ends_for_test as ended;
    for until in ["2020-01-01T00:00:00Z", FAR] {
        let answer = json!({"quote":quote(json!("5.000000"), until),"consentRequired":true});
        assert!(!ended(&answer, "pipe_1", 290_000), "{until}");
        assert!(ended(&answer, "pipe_1", 300_000), "{until}");
    }
}

#[test]
fn the_cost_offer_is_read_strictly() {
    use owner::enroll::{offer_for_test as offer, utc_ms_for_test as utc_ms};
    let good = json!({"quote":quote(json!("5.000000"), FAR),"consentRequired":true});
    let consent = json!({"quoteId":"f".repeat(64),"upperBoundUsd":"5.000000"});
    assert_eq!(offer(&good, "pipe_1"), Some(Some(consent)));
    assert_eq!(offer(&good, "pipe_2"), None);
    for (field, bad) in [
        ("version", json!("run-cost-quote.v2")),
        ("pipelineId", Value::Null),
        ("planHash", json!("v1:a")),
        ("status", json!("unbounded")),
        ("upperBoundUsd", Value::Null),
        ("upperBoundUsd", json!(5)),
        ("upperBoundUsd", json!("5.00")),
        ("taskBudgetUsd", json!("6.000000")),
        ("enforcedBy", Value::Null),
        ("unverifiedReasons", json!(["spend-cap-off"])),
        ("quoteId", json!("F".repeat(64))),
        ("validUntil", Value::Null),
        ("validUntil", json!("2026-02-30T00:00:00Z")),
    ] {
        let mut answer = good.clone();
        answer["quote"][field] = bad;
        assert_eq!(offer(&answer, "pipe_1"), None, "{field}");
    }
    for field in ["upperBoundUsd", "taskBudgetUsd", "enforcedBy"] {
        let mut answer = json!({"quote":quote(Value::Null, FAR),"consentRequired":true});
        assert!(offer(&answer, "pipe_1").is_some());
        answer["quote"].as_object_mut().unwrap().remove(field);
        assert_eq!(offer(&answer, "pipe_1"), None, "missing {field}");
    }
    let mut unclear = good;
    unclear["consentRequired"] = json!("yes");
    assert_eq!(offer(&unclear, "pipe_1"), None);
    assert_eq!(utc_ms("1970-01-02T00:00:00.5Z"), Some(86_400_500));
    assert_eq!(utc_ms("2026-12-23T10:00:00.000Z"), Some(1_798_020_000_000));
    for bad in [
        "",
        "2026-12-23",
        "2026-12-23T10:00:00+02:00",
        "2026-13-01T00:00:00Z",
        "2026-12-23T24:00:00Z",
    ] {
        assert_eq!(utc_ms(bad), None, "{bad}");
    }
}

#[test]
fn an_execution_grant_is_asked_only_for_the_bound_phone_of_this_session() {
    use crate::computer_executor::Ask;
    let (mut s, d, b) = setup();
    run(async {
        let at = |epoch| NativeSession { epoch, base: parse_base(BASE).unwrap() };
        let refused = |_: reqwest::Request| -> reqwest::Response { panic!("nothing may be sent") };
        // No pairing, and one the phone has not confirmed yet.
        s.owner_fake = Some(refused);
        assert!(!executor_phone(&s, &at(0)));
        assert_eq!(executor_ask(&s, &d, &b, &at(0), "a1", REQUEST, None).await, Ask::Refused);
        s.owner_fake = Some(responder);
        review(&s, &d, &b).await;
        s.owner_fake = Some(refused);
        assert!(!executor_phone(&s, &at(0)));
        assert_eq!(executor_ask(&s, &d, &b, &at(0), "a1", REQUEST, None).await, Ask::Refused);
        s.owner_fake = Some(responder);
        call(&s, &d, &b, approve()).await.unwrap();
        call(&s, &d, &b, json!({"op":"verify"})).await.unwrap();
        s.owner_fake = Some(refused);
        assert_eq!(executor_ask(&s, &d, &b, &at(1), "a1", REQUEST, None).await, Ask::Refused);
        assert!(executor_phone(&s, &at(0)) && !executor_phone(&s, &at(1)));
        s.owner_fake = Some(|req| {
            assert_eq!(req.url().as_str(), format!("{BASE}/executor/v1/assignments/a1/grant"));
            assert_eq!(req.headers()[HEADER].as_bytes(), "ab".repeat(32).as_bytes());
            let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            let hash = format!("{:x}", Sha256::digest(format!("BRAAVO-PAIR|1|{}", "c".repeat(64)).as_bytes()));
            assert_eq!(body, json!({"relaySessionId":"relay_one","surface":"desktop","requestId":REQUEST,"deviceId":"phone","keyId":"key","challengeHash":hash}));
            tauri::http::Response::builder().status(201).body("{}".to_owned()).unwrap().into()
        });
        assert_eq!(executor_ask(&s, &d, &b, &at(0), "a1", REQUEST, None).await, Ask::Sent(None));
        // A text: the place goes out, and the review comes back for this screen.
        let place = crate::computer_review::tests::note();
        s.owner_fake = Some(|req| {
            let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            assert_eq!(body["target"], json!({"appName":"Notes","windowId":3,"windowTitle":"Shopping list","field":{"role":"text area","label":"Note"}}));
            let review = json!({"kind":"computer.input.v1","app":"com.apple.Notes","op":"type","value":"a\n","x":null,"y":null,"target":body["target"]});
            tauri::http::Response::builder().status(201).body(json!({"approvalId":"p16_1","review":review}).to_string()).unwrap().into()
        });
        let Ask::Sent(Some(review)) = executor_ask(&s, &d, &b, &at(0), "a1", REQUEST, Some(&place)).await else { panic!("no review") };
        assert!(review.is_for("com.apple.Notes", "type", &place) && review.value == "a\n");
        for body in ["{}", "", r#"{"review":{"kind":"computer.input.v1"}}"#] {
            s.owner_fake = Some(match body {
                "{}" => |_| tauri::http::Response::builder().status(201).body("{}".to_owned()).unwrap().into(),
                "" => |_| tauri::http::Response::builder().status(201).body(String::new()).unwrap().into(),
                _ => |_| tauri::http::Response::builder().status(201).body(r#"{"review":{"kind":"computer.input.v1"}}"#.to_owned()).unwrap().into(),
            });
            assert_eq!(executor_ask(&s, &d, &b, &at(0), "a1", REQUEST, Some(&place)).await, Ask::Sent(None), "asked, but nothing to show");
        }
        for (status, want) in [(409u16, Ask::Refused), (408, Ask::Unknown), (429, Ask::Unknown), (500, Ask::Unknown)] {
            s.owner_fake = Some(match status {
                409 => |_| tauri::http::Response::builder().status(409).body(String::new()).unwrap().into(),
                408 => |_| tauri::http::Response::builder().status(408).body(String::new()).unwrap().into(),
                429 => |_| tauri::http::Response::builder().status(429).body(String::new()).unwrap().into(),
                _ => |_| tauri::http::Response::builder().status(500).body(String::new()).unwrap().into(),
            });
            assert_eq!(executor_ask(&s, &d, &b, &at(0), "a1", REQUEST, None).await, want);
        }
        // Only the server's own word for it says that the review is too long.
        s.owner_fake = Some(|_| tauri::http::Response::builder().status(409).body(r#"{"error":"review_too_long"}"#.to_owned()).unwrap().into());
        assert_eq!(executor_ask(&s, &d, &b, &at(0), "a1", REQUEST, None).await, Ask::TooLong);
        s.owner_fake = Some(|_| tauri::http::Response::builder().status(409).body(r#"{"error":"conflict"}"#.to_owned()).unwrap().into());
        assert_eq!(executor_ask(&s, &d, &b, &at(0), "a1", REQUEST, None).await, Ask::Refused);
        // The point of a click an agent asked for: the same phone, and the capture instead of a place.
        let shown = crate::computer_executor::Shown { computer_session_id: "control".into(), window_id: 3, window_title: "List".into(), revision: 7, png_sha256: "c".repeat(64), points_width: 64, points_height: 48, age_ms: 5, background: true, picture: Some(crate::computer_frame::Picture { png_base64: "AAAA".into(), sha256: "c".repeat(64) }) };
        s.owner_fake = Some(|req| {
            assert_eq!(req.url().as_str(), format!("{BASE}/executor/v1/assignments/a1/click"));
            let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            let hash = format!("{:x}", Sha256::digest(format!("BRAAVO-PAIR|1|{}", "c".repeat(64)).as_bytes()));
            assert_eq!(body, json!({"relaySessionId":"relay_one","requestId":REQUEST,"deviceId":"phone","keyId":"key","challengeHash":hash,
                "preview":{"computerSessionId":"control","windowId":3,"windowTitle":"List","revision":7,"pngSha256":"c".repeat(64),"pointsWidth":64,"pointsHeight":48,"ageMs":5,"background":true}}), "never with the picture");
            tauri::http::Response::builder().status(201).body(json!({"approvalId":"p16_1","click":{"app":"a.b","x":3,"y":4}}).to_string()).unwrap().into()
        });
        let point = crate::computer_executor::Point { app: "a.b".into(), x: 3, y: 4 };
        assert_eq!(executor_ask_click(&s, &d, &b, &at(0), "a1", REQUEST, &shown).await, Ok(crate::computer_executor::Asked { approval_id: "p16_1".into(), point }));
        s.owner_fake = Some(|_| tauri::http::Response::builder().status(201).body("{}".to_owned()).unwrap().into());
        assert_eq!(executor_ask_click(&s, &d, &b, &at(0), "a1", REQUEST, &shown).await, Err(false), "asked, but nobody knows about what");
        s.owner_fake = Some(|_| tauri::http::Response::builder().status(409).body(String::new()).unwrap().into());
        assert_eq!(executor_ask_click(&s, &d, &b, &at(0), "a1", REQUEST, &shown).await, Err(true));
        s.owner_fake = Some(refused);
        assert_eq!(executor_ask_click(&s, &d, &b, &at(1), "a1", REQUEST, &shown).await, Err(true));
        // The picture goes on its own route, in the name of the same owner session, and comes back by it.
        let picture = shown.picture.unwrap();
        assert_eq!(executor_deposit(&s, &d, &b, &at(1), "p16_1", &picture).await, Some(false));
        assert!(!executor_revoke(&s, &d, &b, &at(1), "p16_1").await);
        s.owner_fake = Some(|req| {
            assert_eq!(req.url().as_str(), format!("{BASE}/approval-frames/v1/deposit"));
            assert_eq!(req.headers()[HEADER].as_bytes(), "ab".repeat(32).as_bytes());
            let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            assert_eq!(body, json!({"approvalId":"p16_1","mediaType":"image/png","redacted":true,"pngBase64":"AAAA"}));
            tauri::http::Response::builder().status(201).body(json!({"approvalId":"p16_1","pngSha256":"c".repeat(64)}).to_string()).unwrap().into()
        });
        assert_eq!(executor_deposit(&s, &d, &b, &at(0), "p16_1", &picture).await, Some(true));
        for (status, want) in [(201u16, None), (404, Some(false)), (429, None), (500, None)] {
            s.owner_fake = Some(match status {
                201 => |_| tauri::http::Response::builder().status(201).body(json!({"pngSha256":"d".repeat(64)}).to_string()).unwrap().into(),
                404 => |_| tauri::http::Response::builder().status(404).body(String::new()).unwrap().into(),
                429 => |_| tauri::http::Response::builder().status(429).body(String::new()).unwrap().into(),
                _ => |_| tauri::http::Response::builder().status(500).body(String::new()).unwrap().into(),
            });
            assert_eq!(executor_deposit(&s, &d, &b, &at(0), "p16_1", &picture).await, want, "{status}");
            assert_eq!(executor_revoke(&s, &d, &b, &at(0), "p16_1").await, status == 201);
        }
        s.owner_fake = Some(|req| {
            assert_eq!(req.url().as_str(), format!("{BASE}/approval-frames/v1/revoke"));
            let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            assert_eq!(body, json!({"approvalId":"p16_1"}));
            tauri::http::Response::builder().status(200).body("{}".to_owned()).unwrap().into()
        });
        assert!(executor_revoke(&s, &d, &b, &at(0), "p16_1").await);
        // BIL-03: a site question. The webview's words, plus the phone and the handle only native has.
        let question = json!({"context":{"companyId":"c1","agentId":"a1","runId":"r1","planVersion":1},"origin":"https://app.example.com","duration":"task","surface":"phone"});
        s.owner_fake = Some(|req| {
            assert_eq!(req.url().as_str(), format!("{BASE}/site-permissions/v1/request"));
            assert_eq!(req.headers()[HEADER].as_bytes(), "ab".repeat(32).as_bytes());
            let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            let hash = format!("{:x}", Sha256::digest(format!("BRAAVO-PAIR|1|{}", "c".repeat(64)).as_bytes()));
            assert_eq!(body["phone"], json!({"relaySessionId":"relay_one","host":"desktop","deviceId":"phone","keyId":"key","challengeHash":hash}));
            assert_eq!((&body["origin"], &body["duration"], body.as_object().unwrap().len()), (&json!("https://app.example.com"), &json!("task"), 5));
            tauri::http::Response::builder().status(200).body(r#"{"asked":null}"#.to_owned()).unwrap().into()
        });
        assert_eq!(site_ask_phone(&s, &d, &b, &at(0), question.clone()).await, Ok(json!({"asked":null})));
        s.owner_fake = Some(|_| tauri::http::Response::builder().status(500).body(String::new()).unwrap().into());
        assert_eq!(site_ask_phone(&s, &d, &b, &at(0), question.clone()).await, Err(false));
        s.owner_fake = Some(|_| tauri::http::Response::builder().status(400).body(String::new()).unwrap().into());
        assert_eq!(site_ask_phone(&s, &d, &b, &at(0), question.clone()).await, Err(true));
        s.owner_fake = Some(refused);
        assert_eq!(site_ask_phone(&s, &d, &b, &at(1), question).await, Err(true));
        call(&s, &d, &b, json!({"op":"cancel"})).await;
        assert!(!executor_phone(&s, &at(0)), "the pairing ended");
    });
}
