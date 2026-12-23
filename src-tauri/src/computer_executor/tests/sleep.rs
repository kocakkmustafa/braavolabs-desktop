//! MOB-05: what the server and the turn see when the computer sleeps and wakes.
use super::*;
use crate::computer_executor::sleep::Power;

fn events(d: &Desk) -> Vec<String> {
    lock(&d.server.book).calls.iter().filter(|(k, _)| *k == "power").map(|(_, v)| v["event"].as_str().unwrap().to_owned()).collect()
}

#[test]
fn released_work_is_dropped_and_the_server_hears_of_sleep_and_wake() {
    run(|| async {
        let (d, power) = (Desk::new(), Power::default());
        d.next().await.unwrap();
        d.state.sleeping(&power).await;
        assert_eq!(events(&d), ["sleep"]);
        assert!(d.begin().is_err() && d.state.held().is_none(), "nothing is done after waking");
        let beats = d.server.count("report");
        power.woke().await;
        assert_eq!(events(&d), ["sleep", "wake"]);
        wait(60_000).await;
        assert_eq!(d.server.count("report"), beats, "the lease is not kept any more");
        power.woke().await;
        assert_eq!(events(&d).len(), 2, "said once");
    });
}

#[test]
fn without_a_turn_nothing_is_sent_and_a_step_being_started_is_stopped() {
    run(|| async {
        let (d, power) = (Desk::new(), Power::default());
        let before = d.state.now();
        d.state.sleeping(&power).await;
        power.woke().await;
        assert!(d.server.kinds().is_empty() && d.state.now() != before);
        // Over already: the sleep is nobody's business any more.
        d.next().await.unwrap();
        d.state.stop();
        d.state.sleeping(&power).await;
        assert!(events(&d).is_empty());
    });
}

#[test]
fn an_attempt_that_began_is_still_settled() {
    run(|| async {
        let (d, power) = (Desk::new(), Power::default());
        d.next().await.unwrap();
        d.begin().unwrap();
        d.state.sleeping(&power).await;
        assert!(d.state.may_go_on().is_err(), "no further input");
        assert_eq!(events(&d), ["sleep"]);
        d.finish("applied").await.unwrap();
        assert!(lock(&d.server.book).settled.is_some());
    });
}

#[test]
fn the_computer_never_waits_long_and_the_wake_comes_after_the_sleep() {
    run(|| async {
        let (d, power) = (Desk::new(), Power::default());
        d.next().await.unwrap();
        d.server.fault("power", Slow(9_000));
        let from = tokio::time::Instant::now();
        d.state.sleeping(&power).await;
        assert_eq!(from.elapsed(), Duration::from_secs(3));
        power.woke().await;
        assert!(from.elapsed() >= Duration::from_secs(9), "the first answer was waited for");
        assert_eq!(events(&d), ["sleep", "wake"]);
    });
}

#[test]
fn a_refused_sleep_has_no_wake_and_a_lost_wake_is_repeated() {
    run(|| async {
        let (d, power) = (Desk::new(), Power::default());
        d.next().await.unwrap();
        d.server.fault("power", Status(404)); // the platform's switch is off
        d.state.sleeping(&power).await;
        power.woke().await;
        assert_eq!(events(&d), ["sleep"]);

        let (d, power) = (Desk::new(), Power::default());
        d.next().await.unwrap();
        d.state.sleeping(&power).await;
        d.server.fault("power", Dropped); // no network yet
        d.server.fault("power", Status(503));
        power.woke().await;
        assert_eq!(events(&d), ["sleep", "wake", "wake", "wake"]);
    });
}

#[test]
fn a_lost_race_is_repeated_once_and_a_second_sleep_ends_the_telling_of_the_wake() {
    run(|| async {
        let (d, power) = (Desk::new(), Power::default());
        d.next().await.unwrap();
        d.server.fault("power", Status(409));
        d.state.sleeping(&power).await;
        assert_eq!(events(&d), ["sleep", "sleep"]);
        d.server.fault("power", Dropped);
        futures_util::future::join(power.woke(), async {
            wait(1_000).await;
            d.state.sleeping(&power).await; // no turn any more, but it sleeps
        }).await;
        assert_eq!(events(&d), ["sleep", "sleep", "wake"]);
        power.woke().await;
        assert_eq!(events(&d), ["sleep", "sleep", "wake", "wake"]);
    });
}
