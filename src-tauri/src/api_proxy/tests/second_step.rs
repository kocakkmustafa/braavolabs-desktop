//! GUV-01: the code at sign-in. Fake secret store and a loopback server; every value is made here at
//! run time.
use super::*;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::json as value;

/// A value nobody can find in the source.
fn made(tag: &str) -> String {
    let mut bytes = [0u8; 12];
    SystemRandom::new().fill(&mut bytes).unwrap();
    format!("{tag}-{}", b64url(&bytes))
}

/// Something that ends the open question: (state, dir, store, governance, API).
type End = fn(&ApiState, &Path, &MemBackend, &Governance, &str);

struct Made {
    handle: String,
    access: String,
    refresh: String,
}

fn values() -> Made {
    Made { handle: made("h"), access: made("a"), refresh: made("r") }
}

fn question(handle: &str) -> (u16, String, String) {
    let body = value!({ "code": "SECOND_STEP_REQUIRED", "error": "Code needed", "details": { "secondStepHandle": handle } });
    (403, String::new(), body.to_string())
}

fn session(m: &Made) -> (u16, String, String) {
    json(&value!({ "token": m.access, "refreshToken": m.refresh, "user": { "id": "u1" } }).to_string())
}

/// Asks for a code at `/auth/login`; `answer` is the answer to the code.
fn asking(handle: &str, answer: (u16, String, String)) -> Fake {
    let ask = question(handle);
    Fake::start(move |req| if req.starts_with("POST /api/v1/auth/login") { ask.clone() } else { answer.clone() })
}

fn code_request(id: &str, api: &str, code: &str) -> ApiRequest {
    let mut r = request(id, api, "POST", "/auth/second-step");
    r.auth = Some(false);
    r.body = Some(value!({ "code": code }));
    r
}

fn sent(hit: &str) -> Value {
    serde_json::from_str(hit.split_once("\r\n\r\n").unwrap().1).unwrap()
}

fn signed_out(be: &MemBackend) -> bool {
    be.pair() == (None, None)
}

fn code_of(r: &ApiResponse) -> String {
    let body: Value = serde_json::from_str(&r.body).unwrap();
    body["code"].as_str().unwrap_or_default().to_owned()
}

#[test]
fn the_handle_stays_here_and_the_code_gives_the_ordinary_sign_in() {
    let m = values();
    let (dir, be, state, g) = (tmpdir(), MemBackend::new(&[]), ApiState::default(), gov());
    let a = asking(&m.handle, session(&m));
    let first = run(perform_request(&state, &dir, &be, &g, &login_request("1", &a.api()))).unwrap();
    assert_eq!((first.status, code_of(&first).as_str()), (403, "SECOND_STEP_REQUIRED"));
    assert!(!first.body.contains(&m.handle) && !first.body.contains("secondStepHandle"), "the handle reached the page");
    assert!(signed_out(&be), "nobody is signed in before the code");

    let code = made("c");
    let done = run(perform_request(&state, &dir, &be, &g, &code_request("2", &a.api(), &code))).unwrap();
    assert_eq!(done.status, 200);
    assert!(!done.body.contains(&m.access) && !done.body.contains(&m.refresh), "a token reached the page");
    let body: Value = serde_json::from_str(&done.body).unwrap();
    assert_eq!(body["token"], placeholder_token(&m.access));
    assert_eq!(body["user"]["id"], "u1");
    assert_eq!(be.pair(), (Some(m.access), Some(m.refresh)));
    assert_eq!(read_locked_base(&dir).unwrap(), Some(a.api()));

    let hits = a.hits();
    assert_eq!(hits.len(), 2);
    assert_eq!(sent(&hits[1]), value!({ "handle": m.handle, "code": code }));
    assert!(!hits[1].to_ascii_lowercase().contains("authorization:"));
    // The question is over: a second code goes nowhere.
    let again = run(perform_request(&state, &dir, &be, &g, &code_request("3", &a.api(), &code))).unwrap();
    assert_eq!((again.status, code_of(&again).as_str()), (400, "SECOND_STEP_EXPIRED"));
    assert_eq!(a.hits().len(), 2);
}

#[test]
fn every_spelling_of_the_route_is_absorbed() {
    for path in ["/x/../auth/second-step", "/Auth/Second-Step", "/%61uth/second-step"] {
        let m = values();
        let (dir, be, state, g) = (tmpdir(), MemBackend::new(&[]), ApiState::default(), gov());
        let a = asking(&m.handle, session(&m));
        run(perform_request(&state, &dir, &be, &g, &login_request("1", &a.api()))).unwrap();
        let mut req = code_request("2", &a.api(), &made("c"));
        req.path = path.into();
        let done = run(perform_request(&state, &dir, &be, &g, &req)).unwrap();
        assert!(!done.body.contains(&m.access) && !done.body.contains(&m.refresh), "{path}");
        assert_eq!(be.pair().0, Some(m.access), "{path}");
    }
}

#[test]
fn it_is_never_streamed_and_never_renewed() {
    assert!(stream_allowed("/auth/second-step").is_err());
    assert!(!should_refresh(StatusCode::UNAUTHORIZED, true, true, "/auth/second-step"));
}

#[test]
fn a_handle_from_the_page_is_not_used() {
    let m = values();
    let (dir, be, state, g) = (tmpdir(), MemBackend::new(&[]), ApiState::default(), gov());
    let a = asking(&m.handle, session(&m));
    let mut req = code_request("1", &a.api(), &made("c"));
    req.body = Some(value!({ "handle": made("p"), "code": made("c") }));
    let r = run(perform_request(&state, &dir, &be, &g, &req)).unwrap();
    assert_eq!((r.status, code_of(&r).as_str()), (400, "SECOND_STEP_EXPIRED"));
    assert!(a.hits().is_empty(), "nothing to answer, so nothing is sent");
    // With a question open, the one held here goes out.
    run(perform_request(&state, &dir, &be, &g, &login_request("2", &a.api()))).unwrap();
    run(perform_request(&state, &dir, &be, &g, &req)).unwrap();
    assert_eq!(sent(&a.hits()[1])["handle"], value!(m.handle));
}

#[test]
fn a_wrong_code_keeps_the_question_and_an_expired_one_ends_it() {
    let m = values();
    for (code, status, sends) in [("SECOND_STEP_WRONG", 400, 3), ("SECOND_STEP_TOO_MANY", 429, 3), ("SECOND_STEP_EXPIRED", 400, 2)] {
        let (dir, be, state, g) = (tmpdir(), MemBackend::new(&[]), ApiState::default(), gov());
        let a = asking(&m.handle, (status, String::new(), value!({ "code": code, "error": "no" }).to_string()));
        run(perform_request(&state, &dir, &be, &g, &login_request("1", &a.api()))).unwrap();
        for id in ["2", "3"] {
            let r = run(perform_request(&state, &dir, &be, &g, &code_request(id, &a.api(), &made("c")))).unwrap();
            assert_eq!((r.status, code_of(&r).as_str()), (status, code));
        }
        assert_eq!(a.hits().len(), sends, "{code}");
        assert!(signed_out(&be));
    }
}

/// What ends the question, each on its own.
#[test]
fn the_handle_ends_with_the_sign_in_it_belongs_to() {
    let ends: [(&str, End); 5] = [
        ("left by the person", |state, _, _, _, _| {
            state.second_step.forget();
        }),
        ("ten minutes", |state, _, _, _, _| state.second_step.run_out()),
        ("sign-out", |state, dir, be, g, _| {
            clear_local_if(state, dir, be, g, None).unwrap();
        }),
        ("another sign-in", |state, dir, be, g, api| login_pair(state, dir, be, g, api, "N")),
        ("a new attempt", |state, dir, be, g, _| {
            let refuses = Fake::start(|_| (401, String::new(), "{}".into()));
            run(perform_request(state, dir, be, g, &login_request("n", &refuses.api()))).unwrap();
        }),
    ];
    for (what, end) in ends {
        let m = values();
        let (dir, be, state, g) = (tmpdir(), MemBackend::new(&[]), ApiState::default(), gov());
        let a = asking(&m.handle, session(&m));
        run(perform_request(&state, &dir, &be, &g, &login_request("1", &a.api()))).unwrap();
        end(&state, &dir, &be, &g, &a.api());
        let r = run(perform_request(&state, &dir, &be, &g, &code_request("2", &a.api(), &made("c")))).unwrap();
        assert_eq!(code_of(&r), "SECOND_STEP_EXPIRED", "{what}");
        assert_eq!(a.hits().len(), 1, "{what}: the handle left again");
    }
}

#[test]
fn the_handle_goes_only_to_the_api_it_came_from() {
    let m = values();
    let (dir, be, state, g) = (tmpdir(), MemBackend::new(&[]), ApiState::default(), gov());
    let a = asking(&m.handle, session(&m));
    let b = Fake::start(|_| json("{}"));
    run(perform_request(&state, &dir, &be, &g, &login_request("1", &a.api()))).unwrap();
    let r = run(perform_request(&state, &dir, &be, &g, &code_request("2", &b.api(), &made("c")))).unwrap();
    assert_eq!(code_of(&r), "SECOND_STEP_EXPIRED");
    assert!(b.hits().is_empty());
}

/// The answer to a code is on its way while the question ends; it must store nothing.
#[test]
fn a_late_answer_to_a_code_stores_nothing() {
    let ends: [(&str, End); 3] = [
        ("left by the person", |state, _, _, _, _| {
            state.second_step.forget();
        }),
        ("sign-out", |state, dir, be, g, _| {
            clear_local_if(state, dir, be, g, None).unwrap();
        }),
        ("another sign-in", |state, dir, be, g, api| login_pair(state, dir, be, g, api, "N")),
    ];
    for (what, end) in ends {
        let m = values();
        let (dir, be, state, g) = (tmpdir(), MemBackend::new(&[]), ApiState::default(), gov());
        let (arrived_tx, arrived) = std::sync::mpsc::channel();
        let (go, go_rx) = std::sync::mpsc::channel::<()>();
        let (ask, answer) = (question(&m.handle), session(&m));
        let a = Fake::start(move |req| {
            if req.starts_with("POST /api/v1/auth/login") {
                return ask.clone();
            }
            arrived_tx.send(()).unwrap();
            let _ = go_rx.recv_timeout(WAIT);
            answer.clone()
        });
        run(perform_request(&state, &dir, &be, &g, &login_request("1", &a.api()))).unwrap();
        let req = code_request("2", &a.api(), &made("c"));
        std::thread::scope(|scope| {
            let pending = scope.spawn(|| run(perform_request(&state, &dir, &be, &g, &req)));
            arrived.recv_timeout(WAIT).unwrap();
            end(&state, &dir, &be, &g, &a.api());
            go.send(()).unwrap();
            let late = pending.join().unwrap();
            assert!(late.is_err(), "{what}: the late answer counted as a sign-in");
        });
        let (access, refresh) = be.pair();
        assert_ne!(access, Some(m.access), "{what}");
        assert_ne!(refresh, Some(m.refresh), "{what}");
    }
}

/// The question of an attempt that a newer one replaced is not kept.
#[test]
fn a_late_question_does_not_replace_the_newer_attempt() {
    let state = ApiState::default();
    let (older, newer) = (state.second_step.forget(), state.second_step.forget());
    let (old, new) = (made("h"), made("h"));
    let ask = |h: &str| value!({ "code": "SECOND_STEP_REQUIRED", "details": { "secondStepHandle": h } });
    state.second_step.refused(newer, &base(), StatusCode::FORBIDDEN, &ask(&new));
    state.second_step.refused(older, &base(), StatusCode::FORBIDDEN, &ask(&old));
    let (turn, body) = state.second_step.answer(&base(), None).unwrap();
    assert_eq!((turn, &body["handle"]), (newer, &value!(new)));
}

#[test]
fn a_server_without_the_second_step_signs_in_with_one_request() {
    let (dir, be, state, g) = (tmpdir(), MemBackend::new(&[]), ApiState::default(), gov());
    let a = login_server("A");
    let r = run(perform_request(&state, &dir, &be, &g, &login_request("1", &a.api()))).unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(be.pair().0.as_deref(), Some("access-A-0001"));
    assert_eq!(a.hits().len(), 1);
    // A refused password is passed on as before.
    let no = Fake::start(|_| (401, String::new(), value!({ "error": "Invalid credentials" }).to_string()));
    let (dir, be) = (tmpdir(), MemBackend::new(&[]));
    let r = run(perform_request(&ApiState::default(), &dir, &be, &g, &login_request("2", &no.api()))).unwrap();
    assert_eq!((r.status, r.body.contains("Invalid credentials")), (401, true));
    assert!(signed_out(&be));
}

/// The page was loaded again while a password was on its way; the next sign-in is asked for a code.
/// The late yes to the first one stores nothing, and the question stays open.
#[test]
fn a_late_answer_to_a_password_does_not_replace_the_newer_question() {
    let (late, m) = (values(), values());
    let (dir, be, state, g) = (tmpdir(), MemBackend::new(&[]), ApiState::default(), gov());
    let (arrived_tx, arrived) = std::sync::mpsc::channel();
    let (go, go_rx) = std::sync::mpsc::channel::<()>();
    let first = session(&late);
    let slow = Fake::start(move |_| {
        arrived_tx.send(()).unwrap();
        let _ = go_rx.recv_timeout(WAIT);
        first.clone()
    });
    let b = asking(&m.handle, session(&m));
    let req = login_request("1", &slow.api());
    std::thread::scope(|scope| {
        let pending = scope.spawn(|| run(perform_request(&state, &dir, &be, &g, &req)));
        arrived.recv_timeout(WAIT).unwrap();
        run(perform_request(&state, &dir, &be, &g, &login_request("2", &b.api()))).unwrap();
        go.send(()).unwrap();
        assert!(pending.join().unwrap().is_err(), "the late answer counted as a sign-in");
    });
    assert!(signed_out(&be), "a session was stored behind the question");
    let done = run(perform_request(&state, &dir, &be, &g, &code_request("3", &b.api(), &made("c")))).unwrap();
    assert_eq!(done.status, 200);
    assert_eq!(be.pair(), (Some(m.access), Some(m.refresh)));
}
