//! The agent's own look: the answer the server gets, and everything after which it gets none.
use super::*;

fn picture() -> Look {
    let png = b"a covered picture".to_vec();
    Look { sha256: dispatch::hex(&Sha256::digest(&png)), png, width: 800, height: 600, points_width: 400, points_height: 300, hidden: 1 }
}

fn wish(op: &str) -> Chosen {
    Chosen { op: op.into(), ..chosen() }
}

impl Desk {
    fn looking(sight: Sight) -> Self {
        let d = Desk::new();
        d.server.phone.store(false, SeqCst); // nobody is asked on a phone
        let mut b = lock(&d.server.book);
        (b.op, b.sight) = (PICTURE, sight);
        b.look = json!({ "runId": "run_0", "attempt": ATTEMPT, "window": "Shopping list", "number": 3, "provider": "Anthropic" });
        drop(b);
        d
    }
    async fn see(&self, op: &str, follow: bool) -> Result<&'static str, &'static str> {
        self.state.see(&[self.server.key.pin()], &self.store, owner(), self.server.clone(), Wanted { chosen: wish(op), since: self.state.now() }, follow).await
    }
    fn sent(&self) -> Vec<Value> {
        lock(&self.server.book).calls.iter().filter(|(k, _)| *k == "seen").map(|(_, v)| v.clone()).collect()
    }
}

#[test]
fn a_picture_is_signed_sent_once_and_kept_only_then() {
    run(|| async {
        let d = Desk::looking(Sight::Picture(picture()));
        assert_eq!(d.see(PICTURE, false).await, Ok("picture"));
        let sent = d.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!((&sent[0]["hidden"], &sent[0]["pointsWidth"], &sent[0]["pngSha256"]), (&json!(1), &json!(400), &json!(picture().sha256)));
        {
            let b = lock(&d.server.book);
            let ask = LookAsk { run_id: "run_0".into(), attempt: ATTEMPT.into(), step: "Write".into(), app: "com.apple.Notes".into(), picture: Some((3, "Anthropic".into())), window: Some("Shopping list".into()) };
            assert_eq!(b.looked, [(ask.clone(), false)]);
            assert_eq!(b.kept, [(ask, picture(), true)]);
            assert_eq!(b.asks, 0);
        }
        let beats = d.server.count("report");
        wait(20_000).await;
        assert_eq!(d.server.count("report"), beats, "the lease is no longer kept");
    });
}

#[test]
fn every_other_end_sends_a_word_and_no_picture() {
    run(|| async {
        for (sight, word) in [(Sight::Declined, "declined"), (Sight::NotShown, "not_shown"), (Sight::NoPicture(crate::computer_look::Why::Password), "no_picture")] {
            // The page of this computer hears why there is none, the server only that there is none.
            let told = if word == "no_picture" { "no_picture_password" } else { word };
            let d = Desk::looking(sight);
            assert_eq!(d.see(PICTURE, false).await, Ok(told));
            let sent = d.sent();
            assert_eq!(sent[0]["outcome"], word);
            assert!(!sent[0].to_string().contains("password"));
            assert_eq!((sent.len(), &sent[0]["width"], &sent[0]["pngSha256"], sent[0].get("pngBase64")), (1, &json!(0), &json!(""), None));
            assert!(lock(&d.server.book).kept.is_empty());
        }
        let d = Desk::looking(Sight::Opened);
        lock(&d.server.book).op = OPEN;
        lock(&d.server.book).look = json!({ "runId": "run_0", "attempt": ATTEMPT, "window": null });
        assert_eq!(d.see(OPEN, false).await, Ok("opened"));
        assert_eq!(lock(&d.server.book).looked[0].0.picture, None);
    });
}

#[test]
fn a_look_nobody_started_claims_nothing_without_a_yes_that_holds() {
    run(|| async {
        let d = Desk::looking(Sight::Picture(picture()));
        assert_eq!(d.see(PICTURE, true).await, Err(NOT_ASKED));
        assert_eq!(d.server.kinds(), ["offers"]);
        assert!(lock(&d.store.0).is_empty() && lock(&d.server.book).looked.is_empty());
        lock(&d.server.book).follow = true;
        assert_eq!(d.see(PICTURE, true).await, Ok("picture"));
        assert!(lock(&d.server.book).looked[0].1);
    });
}

#[test]
fn stop_a_lost_lease_and_the_end_of_the_session_send_no_answer() {
    run(|| async {
        for end in 0..3 {
            let d = Desk::looking(Sight::Picture(picture()));
            lock(&d.server.book).question_ms = 8_000;
            let (out, ()) = futures_util::future::join(d.see(PICTURE, false), async {
                wait(2_000).await;
                assert_eq!(lock(&d.server.book).looked.len(), 1);
                match end {
                    0 => d.state.stop(),
                    1 => d.server.live.store(false, SeqCst),
                    _ => d.server.fault("report", Status(403)),
                }
            }).await;
            assert_eq!(out, Err(if end == 2 { "the assignment was lost" } else { "stopped" }), "{end}");
            assert!(d.sent().is_empty() && lock(&d.server.book).kept.is_empty());
        }
        // Stop before it began: not even a claim.
        let d = Desk::looking(Sight::Picture(picture()));
        let want = Wanted { chosen: wish(PICTURE), since: d.state.now() };
        d.state.stop();
        assert_eq!(d.state.see(&[d.server.key.pin()], &d.store, owner(), d.server.clone(), want, false).await, Err("stopped"));
        assert_eq!(d.server.count("claim"), 0);
    });
}

#[test]
fn a_picture_whose_yes_ended_stays_here() {
    run(|| async {
        let d = Desk::looking(Sight::Picture(picture()));
        lock(&d.server.book).still = false;
        assert_eq!(d.see(PICTURE, false).await, Ok("no_picture_ended"));
        assert!(d.sent()[0].get("pngBase64").is_none() && lock(&d.server.book).kept.is_empty());
        // Also between two tries.
        let d = Desk::looking(Sight::Picture(picture()));
        d.server.fault("seen", Status(409));
        let (out, ()) = futures_util::future::join(d.see(PICTURE, false), async {
            while d.sent().is_empty() {
                wait(10).await;
            }
            lock(&d.server.book).still = false;
        }).await;
        assert_eq!(out, Ok("no_picture_ended"));
        assert!(d.sent()[1].get("pngBase64").is_none());
        // A Stop after an app was opened does not say that nothing happened.
        let d = Desk::looking(Sight::Opened);
        lock(&d.server.book).op = OPEN;
        lock(&d.server.book).look = json!({ "runId": "run_0", "attempt": ATTEMPT, "window": null });
        d.server.fault("seen", Status(409));
        let (out, ()) = futures_util::future::join(d.see(OPEN, false), async {
            while d.sent().is_empty() {
                wait(10).await;
            }
            d.state.stop();
        }).await;
        assert_eq!(out, Err("the server did not answer"));
    });
}

#[test]
fn a_refusal_is_tried_again_and_a_lost_answer_never() {
    run(|| async {
        let d = Desk::looking(Sight::Picture(picture()));
        d.server.fault("seen", Status(409));
        assert_eq!(d.see(PICTURE, false).await, Ok("picture"));
        assert_eq!(d.sent().len(), 2);
        for (faults, sent, why) in [(vec![Status(409); 3], 3, "the server refused the answer"), (vec![Status(404)], 1, "the server refused the answer"), (vec![Lost], 1, "the server did not answer"), (vec![Dropped], 1, "the server did not answer")] {
            let d = Desk::looking(Sight::Picture(picture()));
            faults.iter().for_each(|f| d.server.fault("seen", *f));
            assert_eq!(d.see(PICTURE, false).await, Err(why));
            assert_eq!(d.sent().len(), sent);
            // Without an answer the server may have it: then the owner finds it in the report.
            let kept: Vec<bool> = lock(&d.server.book).kept.iter().map(|k| k.2).collect();
            assert_eq!(kept, if why.ends_with("answer") && !why.contains("refused") { vec![false] } else { vec![] });
        }
    });
}

#[test]
fn a_look_that_cannot_be_shown_as_it_is_is_not_claimed() {
    run(|| async {
        let good = json!({ "runId": "run_0", "attempt": ATTEMPT, "window": null, "number": 3, "provider": "Anthropic" });
        for (field, value) in [("number", Value::Null), ("number", json!(0)), ("number", json!(101)), ("provider", Value::Null), ("provider", json!("a\nb")), ("provider", json!("x".repeat(41))), ("runId", json!("../x")), ("attempt", json!("../../../../../../x")), ("window", json!("Notes\u{202e}")), ("window", json!("w".repeat(401)))] {
            let d = Desk::looking(Sight::Picture(picture()));
            let mut look = good.clone();
            look[field] = value.clone();
            lock(&d.server.book).look = look;
            assert_eq!(d.see(PICTURE, false).await, Err(NOT_OFFERED), "{field} {value}");
            assert_eq!(d.server.count("claim"), 0);
        }
        let d = Desk::looking(Sight::Opened);
        lock(&d.server.book).op = OPEN; // with a picture's number and provider
        assert_eq!(d.see(OPEN, false).await, Err(NOT_OFFERED));
    });
}

#[test]
fn looks_have_their_own_way_and_only_when_asked_for() {
    run(|| async {
        let d = Desk::looking(Sight::Picture(picture()));
        let pins = [d.server.key.pin()];
        assert!(waiting(&pins, &*d.server, false).await.unwrap().is_empty());
        assert_eq!(waiting(&pins, &*d.server, true).await.unwrap()[0].op.as_deref(), Some(PICTURE));
        let before = d.server.kinds().len();
        for op in ["click", "type", LOOK] {
            assert_eq!(d.see(op, false).await, Err("bad step"));
        }
        let want = |chosen| Wanted { chosen, since: d.state.now() };
        assert_eq!(d.state.see(&pins, &d.store, owner(), d.server.clone(), want(Chosen { background: true, ..wish(PICTURE) }), false).await, Err("bad step"));
        assert_eq!(d.state.see(&[], &d.store, owner(), d.server.clone(), want(wish(PICTURE)), false).await, Err(dispatch::NO_PIN));
        for op in [PICTURE, OPEN] {
            assert_eq!(d.start(wish(op)).await.unwrap_err(), "bad step");
        }
        assert_eq!(d.server.kinds().len(), before, "nothing was sent");
    });
}
