use super::host::tests::{make_app, place};
use super::*;
use crate::computer::Session;

const MINUTE: Duration = Duration::from_secs(60);

fn controlled() -> ComputerState {
    let state = ComputerState::default();
    state.0.lock().unwrap().session = Some(Session::new("one".into()));
    state
}

fn until(what: &str, check: impl Fn() -> bool) {
    for _ in 0..100 {
        if check() { return; }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("never: {what}");
}

#[test]
fn one_app_at_a_time_and_only_while_it_runs_may_it_be_driven() {
    let p = place();
    let folder = p.home.join(host::FOLDER);
    let app = host::check_app(&make_app(&folder, "Demo", "com.acme.demo", ""), &p.home).unwrap();
    let other = host::check_app(&make_app(&folder, "Other", "com.acme.other", ""), &p.home).unwrap();
    let trial = TrialState::default();
    assert_eq!((trial.bundle_id(), trial.driven(), trial.pid_of("com.acme.demo")), (None, None, None));

    let run = trial.launch(&app, p.how(false, MINUTE), || true, |_| ()).unwrap();
    assert_eq!((run.name.as_str(), run.bundle_id.as_str(), run.network), ("Demo", "com.acme.demo", false));
    assert!(run.remaining_secs <= TRIAL_MAX.as_secs() && run.remaining_secs > TRIAL_MAX.as_secs() - 30);
    let user = || vec!["com.acme.notes".to_string()];
    assert_eq!(crate::with_trial(user(), trial.driven()), ["com.acme.notes", "com.acme.demo"]);
    assert!(trial.pid_of("com.acme.demo").is_some_and(|pid| pid > 0));
    assert_eq!(trial.pid_of("com.acme.other"), None);
    assert_eq!(trial.launch(&other, p.how(false, MINUTE), || true, |_| ()), Err(BUSY.into()));
    assert_eq!(trial.view(true).run.unwrap().bundle_id, "com.acme.demo", "the refused one changed nothing");

    // Told to end is enough: nothing is done to it any more, also while its process is still there.
    trial.slot().run.as_ref().unwrap().stop.store(true, SeqCst);
    assert_eq!((trial.pid_of("com.acme.demo"), trial.driven(), trial.seen_process("com.acme.demo")), (None, None, None));
    assert!(trial.stop_and_wait());
    let view = trial.view(false);
    assert_eq!((view.run, view.ended), (None, Some("stopped")));
    assert_eq!(crate::with_trial(user(), trial.driven()), user());
    assert!(trial.launch(&other, p.how(false, MINUTE), || true, |_| ()).is_ok(), "the place is free again");
    trial.stop_and_wait();
}

#[test]
fn a_failed_start_gives_the_place_back() {
    let p = place();
    let bundle = make_app(&p.home.join(host::FOLDER), "Demo", "com.acme.demo", "");
    let app = host::check_app(&bundle, &p.home).unwrap();
    std::fs::remove_dir_all(&bundle).unwrap();
    let trial = TrialState::default();
    assert!(trial.launch(&app, p.how(false, MINUTE), || true, |_| ()).is_err());
    assert_eq!(trial.view(false).run, None);
}

#[test]
fn stop_and_sign_out_end_it() {
    let p = place();
    let app = host::check_app(&make_app(&p.home.join(host::FOLDER), "Demo", "com.acme.demo", ""), &p.home).unwrap();
    let (trial, computer) = (TrialState::default(), controlled());
    let session = session_of(&computer, "one").unwrap();
    let watched = computer.clone();
    trial.launch(&app, p.how(false, MINUTE), move || runs(&watched, &session), |_| ()).unwrap();
    // A takeover keeps the session, so the user can look at the app themselves.
    computer.0.lock().unwrap().session.as_mut().unwrap().manual = true;
    std::thread::sleep(Duration::from_millis(400));
    assert!(trial.view(false).run.is_some());
    computer.retire();
    assert!(!runs(&computer, "one"));
    until("the trial ends with the session", || trial.view(false).ended == Some("session"));
    assert_eq!(trial.view(false).run, None);
}

#[test]
fn a_session_that_ran_out_holds_no_trial() {
    let computer = controlled();
    let session = session_of(&computer, "one").unwrap();
    assert!(runs(&computer, &session));
    computer.0.lock().unwrap().session.as_mut().unwrap().actions = computer::SESSION_MAX_ACTIONS;
    assert!(!runs(&computer, &session), "it is still in its slot, but over");
}

/// Somebody holds the state of the computer control and does not come back: the stop does not wait for it.
#[test]
fn a_held_computer_state_holds_up_no_stop() {
    let p = place();
    let app = host::check_app(&make_app(&p.home.join(host::FOLDER), "Demo", "com.acme.demo", ""), &p.home).unwrap();
    let (trial, computer) = (TrialState::default(), controlled());
    let session = session_of(&computer, "one").unwrap();
    let watched = computer.clone();
    trial.launch(&app, p.how(false, MINUTE), move || runs(&watched, &session), |_| ()).unwrap();
    let held = computer.0.lock().unwrap();
    std::thread::sleep(Duration::from_millis(400));
    assert!(trial.view(false).run.is_some(), "busy is not over");
    let began = Instant::now();
    assert!(trial.stop_and_wait() && began.elapsed() < Duration::from_secs(5));
    drop(held);
    assert_eq!(trial.view(false).ended, Some("stopped"));
}

#[test]
fn a_tried_app_is_never_opened_again_by_its_id() {
    let p = place();
    let dir = p.base.as_path();
    let app = host::check_app(&make_app(&p.home.join(host::FOLDER), "Demo", "com.acme.demo", ""), &p.home).unwrap();
    let trial = TrialState::default();
    assert_eq!(tried_process(&trial, dir, "com.acme.demo"), Ok(None), "as any other app");
    store_network(dir, true).unwrap();
    remember(dir, app.bundle_id()).unwrap();
    remember(dir, app.bundle_id()).unwrap();
    assert_eq!(tried(dir).unwrap(), ["com.acme.demo"]);
    assert_eq!(tried_process(&trial, dir, "COM.acme.Demo"), Ok(Some(None)), "macOS would open it under this name too");
    assert!(network_on(dir), "the setting is kept");
    store_network(dir, false).unwrap();
    assert_eq!(tried_process(&trial, dir, "com.acme.other"), Ok(None));
    assert_eq!(tried_process(&trial, dir, "com.acme.demo"), Ok(Some(None)), "closed: nothing to bring forward");
    let how = Launch { base: p.base.join("runs"), ..p.how(false, MINUTE) };
    trial.launch(&app, how, || true, |_| ()).unwrap();
    assert_eq!(tried_process(&trial, dir, "com.acme.demo"), Ok(Some(trial.pid_of("com.acme.demo"))));
    trial.stop_and_wait();
    // Also after a restart of Braavolabs.
    assert_eq!(tried_process(&TrialState::default(), dir, "com.acme.demo"), Ok(Some(None)));
}

#[test]
fn an_app_that_cannot_be_remembered_is_not_started() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(setting(dir.path())).unwrap();
    assert!(remember(dir.path(), "com.acme.demo").is_err());
}

#[test]
fn a_list_that_cannot_be_read_opens_nothing_and_is_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    for odd in ["", "{", "[]", "{\"tried\":\"com.acme.demo\"}", "{\"tried\":[1]}"] {
        std::fs::write(setting(dir.path()), odd).unwrap();
        assert!(tried_process(&TrialState::default(), dir.path(), "com.acme.demo").is_err(), "{odd}");
        assert!(remember(dir.path(), "com.acme.demo").is_err(), "{odd}");
        assert_eq!(std::fs::read_to_string(setting(dir.path())).unwrap(), odd);
    }
}

#[test]
fn a_network_change_beside_a_start_loses_no_tried_app() {
    let dir = tempfile::tempdir().unwrap();
    std::thread::scope(|s| {
        s.spawn(|| for i in 0..50 { store_network(dir.path(), i % 2 == 0).unwrap(); });
        for i in 0..50 { remember(dir.path(), &format!("com.acme.app{i}")).unwrap(); }
    });
    assert_eq!(tried(dir.path()).unwrap().len(), 50);
}

#[test]
fn nothing_starts_while_braavolabs_quits() {
    let p = place();
    let app = host::check_app(&make_app(&p.home.join(host::FOLDER), "Demo", "com.acme.demo", ""), &p.home).unwrap();
    let trial = TrialState::default();
    trial.launch(&app, p.how(false, MINUTE), || true, |_| ()).unwrap();
    trial.close();
    assert_eq!(trial.view(false).run, None);
    assert!(trial.launch(&app, p.how(false, MINUTE), || true, |_| ()).is_err());
    assert!(p.runs().is_empty());
}

#[test]
fn another_open_copy_with_the_same_id_is_not_driven() {
    assert!(alone(&[], 7) && alone(&[7], 7));
    assert!(!alone(&[7, 8], 7) && !alone(&[8], 7));
}

#[test]
fn a_launch_needs_the_live_session_and_no_pending_effect() {
    let p = place();
    let app = host::check_app(&make_app(&p.home.join(host::FOLDER), "Demo", "com.acme.demo", ""), &p.home).unwrap();
    let ask = |state: &ComputerState, control: &str| permit(state, control, &app, false, Instant::now());
    let state = controlled();
    assert_eq!(ask(&state, "one"), Ok(()));
    assert_eq!(ask(&state, "one"), Ok(()), "each start gets its own permit");
    assert!(state.0.lock().unwrap().effects.take("one", app.bundle_id(), "launch", None, None, None).is_err(), "nothing is left to use");
    assert!(ask(&state, "two").is_err());
    assert!(session_of(&state, "two").is_none());
    state.0.lock().unwrap().session.as_mut().unwrap().manual = true;
    assert!(ask(&state, "one").is_err(), "the user took over");
    assert!(session_of(&state, "one").is_none());
    state.retire();
    assert!(ask(&state, "one").is_err(), "stopped");

    let busy = controlled();
    let soon = Duration::from_secs(5);
    busy.0.lock().unwrap().effects.arm(computer::EffectPermit {
        effect_id: "effect".into(), action_hash: "hash".into(), approval_id: "approval".into(), control_id: "one".into(), app: "com.acme.notes".into(), op: "click".into(),
        x: Some(1), y: Some(1), value_digest: computer::value_digest(None), png_sha256: None, place: None, background: false, expires: Instant::now() + soon, expires_wall_ms: computer_dispatch::wall_ms() + 5_000,
    }).unwrap();
    assert!(ask(&busy, "one").is_err());
    assert!(busy.0.lock().unwrap().effects.take("one", "com.acme.notes", "click", Some(1), Some(1), None).is_ok(), "the approved click is still there");
}

#[test]
fn the_network_setting_is_off_unless_it_says_true() {
    let dir = tempfile::tempdir().unwrap();
    assert!(!network_on(dir.path()));
    for odd in ["", "{", "true", "[]", "{\"network\":1}", "{\"network\":\"true\"}", "{\"network\":false}", "{\"other\":true}"] {
        std::fs::write(setting(dir.path()), odd).unwrap();
        assert!(!network_on(dir.path()), "{odd}");
    }
    store_network(dir.path(), true).unwrap();
    assert!(network_on(dir.path()));
    store_network(dir.path(), false).unwrap();
    assert!(!network_on(dir.path()));
}

#[test]
fn the_question_names_the_app_its_place_and_the_network() {
    let p = place();
    let app = host::check_app(&make_app(&p.home.join(host::FOLDER), "Demo", "com.acme.demo", ""), &p.home).unwrap();
    let text = question("en", &app, false);
    for part in ["Demo", "com.acme.demo", app.path().to_str().unwrap(), native_presentation::message("en", "trial_network_off")] { assert!(text.contains(part), "{part}"); }
    assert!(question("tr", &app, true).contains(native_presentation::message("tr", "trial_network_on")));
}

#[test]
fn the_switch_is_the_one_of_the_build() {
    assert_eq!(on(), option_env!("BRAAVO_BIL04_TRIAL") == Some("1"));
}
