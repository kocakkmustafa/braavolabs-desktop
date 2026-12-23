use super::*;
use tokio::sync::mpsc;

fn run(test: impl std::future::Future<Output = ()>) {
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(test);
}

const PATH: &str = include_str!("../../../../src/__tests__/fixtures/external-computer.v1.json");

/// A home of its own. Under /tmp: the path of a socket may have 104 bytes at most.
struct Mac {
    home: tempfile::TempDir,
    state: ExternalState,
    events: mpsc::UnboundedReceiver<(String, Value)>,
    emit: Emit,
}

impl Mac {
    fn new() -> Mac {
        let (send, events) = mpsc::unbounded_channel();
        let emit: Emit = Arc::new(move |event, payload| send.send((event.to_string(), payload)).is_ok());
        Mac { home: tempfile::TempDir::new_in("/tmp").unwrap(), state: ExternalState::switched(true), events, emit }
    }
    fn file(&self) -> PathBuf {
        sources_file(self.home.path())
    }
    fn add(&self, kind: &str, label: &str) -> Result<Added, String> {
        self.state.add(&self.file(), self.home.path(), kind, label)
    }
    fn listen(&self) -> Result<(), String> {
        self.state.listen(self.file(), self.home.path(), self.emit.clone())
    }
    async fn send(&self, line: &str) -> UnixStream {
        let mut stream = UnixStream::connect(socket(self.home.path())).await.unwrap();
        stream.write_all(line.as_bytes()).await.unwrap();
        stream
    }
    async fn event(&mut self) -> (String, Value) {
        tokio::time::timeout(Duration::from_secs(5), self.events.recv()).await.unwrap().unwrap()
    }
}

async fn answer(mut stream: UnixStream) -> Value {
    let mut text = String::new();
    tokio::time::timeout(Duration::from_secs(5), stream.read_to_string(&mut text)).await.unwrap().unwrap();
    assert!(text.ends_with('\n') && text.matches('\n').count() == 1, "one line");
    serde_json::from_str(&text).unwrap()
}

fn serves(mac: &Mac, who: &ExternalSource) -> bool {
    mac.state.open(who).is_some()
}

fn line(token: &str) -> String {
    format!("{}\n", json!({ "version": "external-computer.v1", "token": token, "requestId": "r1", "action": { "op": "screenshot" } }))
}

#[test]
fn a_program_is_added_once_and_its_token_is_never_stored() {
    let mac = Mac::new();
    assert_eq!(mac.state.list(&mac.file()), Ok(vec![]));
    let added = mac.add("sdk", "Agent SDK").unwrap();
    assert!(added.token.starts_with("bvx_") && added.token.len() == 68);
    assert!(added.socket.ends_with("/.braavo/computer-external/ask.sock"));
    let stored = std::fs::read_to_string(mac.file()).unwrap();
    assert!(!stored.contains(&added.token) && !stored.contains(&added.token[4..]) && stored.contains(&digest(&added.token)));
    assert_eq!(std::fs::metadata(mac.file()).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(mac.state.list(&mac.file()).unwrap(), vec![added.source]);

    assert_eq!(mac.add("sdk", "agent sdk").err().as_deref(), Some("name in use"));
    let other = mac.add("mcp", "Agent SDK").unwrap();
    assert_ne!(other.token, added.token);
    for (kind, label) in [("pane", "a"), ("sdk", ""), ("sdk", "a\nb"), ("sdk", "a  b"), ("sdk", "ev\u{202e}il"), ("sdk", "sk-agent")] {
        assert_eq!(mac.add(kind, label).err().as_deref(), Some("invalid name"), "{kind} {label:?}");
    }
    for n in 2..SOURCES {
        mac.add("relay", &format!("r{n}")).unwrap();
    }
    assert_eq!(mac.add("relay", "one more").err().as_deref(), Some("too many outside programs"));
    mac.state.remove(&mac.file(), &other.source.id).unwrap();
    assert_eq!(mac.state.list(&mac.file()).unwrap().len(), SOURCES - 1);
}

#[test]
fn a_list_that_cannot_be_read_is_not_written_over() {
    let mac = Mac::new();
    mac.add("sdk", "a").unwrap();
    std::fs::write(mac.file(), "{ half").unwrap();
    assert!(mac.state.list(&mac.file()).is_err() && mac.add("sdk", "b").is_err() && mac.state.remove(&mac.file(), "x").is_err());
    assert_eq!(std::fs::read_to_string(mac.file()).unwrap(), "{ half");
}

/// The page's half: src/__tests__/computer-external-bridge.test.ts, with the same file.
#[test]
fn whole_path_a_program_asks_and_gets_the_answer_of_the_page() {
    run(async {
        let path: Value = serde_json::from_str(PATH).unwrap();
        let mut mac = Mac::new();
        let (kind, label) = (path["source"]["kind"].as_str().unwrap(), path["source"]["label"].as_str().unwrap());
        let token = mac.add(kind, label).unwrap().token;
        let who = source(kind, label).unwrap();
        mac.listen().unwrap();
        for case in path["cases"].as_array().unwrap() {
            let mut asked = json!({ "version": "external-computer.v1", "requestId": "r1", "issuedAtMs": path["nowMs"], "action": case["action"] });
            if case["name"] != "session" {
                asked["sessionId"] = path["controlId"].clone();
                asked["app"] = json!({ "bundleId": path["app"] });
            }
            let mut sent = asked.clone();
            sent["token"] = token.clone().into();
            let stream = mac.send(&format!("{sent}\n")).await;
            let (event, payload) = mac.event().await;
            assert_eq!(event, "computer-external-request");
            asked["source"] = path["source"].clone();
            assert_eq!(payload["request"], asked, "what the page gets: the source, and never the token");
            assert_eq!(serves(&mac, &who), case["name"] != "session", "only a request to act carries an approval");
            assert!(!serves(&mac, &source("mcp", label).unwrap()) && !serves(&mac, &source(kind, "Other").unwrap()));
            let mut outcome = case["answer"].clone();
            outcome["requestId"] = "r1".into();
            assert_eq!(mac.state.answer(payload["callId"].as_str().unwrap(), outcome.clone()).as_ref(), Some(&who));
            assert_eq!(answer(stream).await, outcome);
            assert!(!serves(&mac, &who));
            assert!(mac.state.answer(payload["callId"].as_str().unwrap(), json!({})).is_none(), "one answer only");
        }
    });
}

#[test]
fn nobody_gets_in_without_a_key_and_nobody_names_itself() {
    run(async {
        let mut mac = Mac::new();
        let token = mac.add("sdk", "a").unwrap().token;
        mac.listen().unwrap();
        let no_token = format!("{}\n", json!({ "requestId": "r1" }));
        for bad in [line("bvx_no"), line(""), line(&digest(&token)), no_token] {
            assert_eq!(answer(mac.send(&bad).await).await["code"], "unauthorized");
        }
        let named = format!("{}\n", json!({ "token": token, "source": { "kind": "mcp", "label": "b" } }));
        for bad in [named, "[]\n".into(), "no json\n".into(), format!("{}\n", "x".repeat(LINE_MAX as usize))] {
            let mut stream = UnixStream::connect(socket(mac.home.path())).await.unwrap();
            let _ = stream.write_all(bad.as_bytes()).await;
            let mut text = String::new();
            let read = stream.read_to_string(&mut text).await;
            // A line that is too long is not read to its end, so the system may reset the connection.
            if bad.len() < LINE_MAX as usize || (read.is_ok() && !text.is_empty()) {
                assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["code"], "malformed");
            }
        }
        assert!(mac.events.try_recv().is_err(), "the page heard of none of them");
    });
}

#[test]
fn a_program_that_leaves_or_says_more_takes_its_request_back() {
    run(async {
        let mut mac = Mac::new();
        let token = mac.add("sdk", "a").unwrap().token;
        let who = source("sdk", "a").unwrap();
        mac.listen().unwrap();
        for more in [false, true] {
            let mut stream = mac.send(&line(&token)).await;
            let (_, asked) = mac.event().await;
            assert!(serves(&mac, &who));
            if more {
                stream.write_all(b"x").await.unwrap();
            } else {
                drop(stream);
            }
            assert_eq!(mac.event().await, ("computer-external-gone".to_string(), json!({ "callId": asked["callId"] })));
            assert!(!serves(&mac, &who), "an approval that comes now does nothing");
            assert!(mac.state.answer(asked["callId"].as_str().unwrap(), json!({})).is_none());
        }
    });
}

#[test]
fn removing_a_program_or_closing_ends_what_is_open() {
    run(async {
        let mut mac = Mac::new();
        let added = mac.add("sdk", "a").unwrap();
        let who = source("sdk", "a").unwrap();
        mac.listen().unwrap();
        let stream = mac.send(&line(&added.token)).await;
        mac.event().await;
        mac.state.remove(&mac.file(), &added.source.id).unwrap();
        assert!(!serves(&mac, &who));
        assert_eq!(answer(stream).await["code"], "off");
        assert_eq!(mac.event().await.0, "computer-external-gone");
        assert_eq!(answer(mac.send(&line(&added.token)).await).await["code"], "unauthorized");

        let token = mac.add("sdk", "a").unwrap().token;
        let stream = mac.send(&line(&token)).await;
        mac.event().await;
        mac.state.close();
        assert!(!serves(&mac, &who));
        assert_eq!(answer(stream).await["code"], "off");
        assert!(UnixStream::connect(socket(mac.home.path())).await.is_err());
        mac.listen().unwrap();
        let _again = mac.send(&line(&token)).await;
        assert_eq!(mac.event().await.0, "computer-external-gone");
        assert_eq!(mac.event().await.0, "computer-external-request");
    });
}

/// `approve_action` with a stand-in for the sheet: the window shows one at a time, the others wait
/// behind it, and a sheet leaves the screen when its question is dropped.
#[test]
fn a_question_ends_with_its_request_and_the_next_one_comes_at_once() {
    use crate::computer_external::while_open;
    use futures_util::future::{join, pending, ready};
    run(async {
        let mut mac = Mac::new();
        let who = source("sdk", "a").unwrap();
        for end in ["hangs up", "is removed", "session stops"] {
            let added = mac.add("sdk", "a").unwrap();
            mac.listen().unwrap();
            let mut stream = Some(mac.send(&line(&added.token)).await);
            mac.event().await;
            let call = mac.state.open(&who).unwrap();
            let window = tokio::sync::Mutex::new(());
            let (shown, on_screen) = oneshot::channel();
            let sheet = async {
                let _sheet = window.lock().await;
                shown.send(()).unwrap();
                pending::<bool>().await // nobody presses anything
            };
            let next = async {
                on_screen.await.unwrap();
                assert!(window.try_lock().is_err(), "{end}: the sheet is open");
                match end {
                    "hangs up" => drop(stream.take()),
                    "is removed" => mac.state.remove(&mac.file(), &added.source.id).unwrap(),
                    _ => mac.state.close(), // computer_session_stop
                }
                let _sheet = window.lock().await; // the next question of the window
                while_open(&mac.state, None, ready(true)).await
            };
            let first = while_open(&mac.state, Some(&call), sheet);
            let (answer, next) = tokio::time::timeout(Duration::from_secs(3), join(first, next)).await.expect(end);
            assert!(!answer && next, "{end}");
            assert!(!while_open(&mac.state, Some(&call), ready(true)).await, "{end}: a late Allow");
            assert_eq!(mac.event().await.0, "computer-external-gone", "{end}");
            mac.state.remove(&mac.file(), &added.source.id).unwrap();
        }
        // An open request gets the answer that was given.
        let token = mac.add("sdk", "a").unwrap().token;
        mac.listen().unwrap();
        let _stream = mac.send(&line(&token)).await;
        mac.event().await;
        let call = mac.state.open(&who).unwrap();
        assert!(while_open(&mac.state, Some(&call), ready(true)).await);
        assert!(!while_open(&mac.state, Some(&call), ready(false)).await);
    });
}

#[test]
fn a_request_that_was_read_while_the_session_closed_is_not_served() {
    run(async {
        let mut mac = Mac::new();
        let token = mac.add("sdk", "a").unwrap().token;
        let (mut one, mut other) = UnixStream::pair().unwrap();
        one.write_all(line(&token).as_bytes()).await.unwrap();
        // Nothing listens: the connection is an old one.
        let served = async { mac.state.serve(&mut other, &mac.file(), &mac.emit).await.unwrap(); drop(other); };
        let (_, out) = futures_util::future::join(served, answer(one)).await;
        assert_eq!(out["code"], "off");
        assert!(mac.events.try_recv().is_err() && !serves(&mac, &source("sdk", "a").unwrap()));
    });
}

#[test]
fn the_socket_is_for_this_user_and_for_one_copy_of_the_app() {
    run(async {
        let mac = Mac::new();
        let path = socket(mac.home.path());
        let dir = path.parent().unwrap();
        std::fs::create_dir_all(dir).unwrap();
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o777)).unwrap();
        mac.listen().unwrap();
        mac.listen().unwrap();
        assert_eq!(std::fs::metadata(dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let second = ExternalState::switched(true);
        assert_eq!(second.listen(mac.file(), mac.home.path(), mac.emit.clone()), Err("another copy of Braavolabs serves outside programs".into()));
        second.close();
        assert!(path.exists(), "a copy that does not serve leaves the socket alone");
        mac.state.close();
        // What a crash leaves behind is replaced; anything that is no socket is not.
        drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
        mac.listen().unwrap();
        mac.state.close();
        std::fs::write(&path, "mine").unwrap();
        assert!(mac.listen().is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "mine");
    });
}

#[test]
fn a_folder_that_is_a_link_is_refused() {
    run(async {
        let mac = Mac::new();
        let elsewhere = tempfile::TempDir::new_in("/tmp").unwrap();
        let dir = mac.home.path().join(".braavo");
        std::fs::create_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), dir.join("computer-external")).unwrap();
        assert!(mac.listen().is_err());
        assert_eq!(std::fs::read_dir(elsewhere.path()).unwrap().count(), 0);
    });
}

#[test]
fn a_request_that_was_cut_off_after_it_began_is_never_called_off() {
    run(async {
        let mut mac = Mac::new();
        let token = mac.add("sdk", "a").unwrap().token;
        let who = source("sdk", "a").unwrap();
        mac.listen().unwrap();
        for begun in [false, true] {
            let stream = mac.send(&line(&token)).await;
            mac.event().await;
            let call = mac.state.open(&who).unwrap();
            assert!(mac.state.is_open(&call));
            if begun {
                assert!(mac.state.begin(&call));
            }
            mac.listen().unwrap(); // the page was loaded again
            assert!(!mac.state.is_open(&call) && !mac.state.begin(&call), "nothing more is sent for it");
            assert_eq!(answer(stream).await["code"], if begun { "unconfirmed" } else { "off" });
            mac.event().await;
        }
    });
}

#[test]
fn a_yes_on_this_mac_is_for_one_step_of_one_request_and_only_once() {
    run(async {
        let mut mac = Mac::new();
        let token = mac.add("sdk", "a").unwrap().token;
        let other = mac.add("mcp", "b").unwrap().token;
        mac.listen().unwrap();
        let ask = |token: &str| format!("{}\n", json!({ "version": "external-computer.v1", "token": token, "requestId": "r1", "action": { "op": "step", "runId": "run", "stepId": "s1" } }));
        let step = |id: &str, op: &str, app: &str| serde_json::from_value::<Chosen>(json!({ "runId": "run", "stepId": id, "app": app, "op": op, "step": "a" })).unwrap();
        let (one, look) = (step("s1", "key", "app"), step("s1", "look", "app"));
        assert!(!mac.state.names_run("run"));
        let _first = mac.send(&ask(&token)).await;
        mac.event().await;
        let _picture = mac.send(&line(&other)).await;
        mac.event().await;
        let state = &mac.state;
        let call = state.open(&source("sdk", "a").unwrap()).unwrap();
        let picture = state.open(&source("mcp", "b").unwrap()).unwrap();
        assert!(state.names_run("run") && !state.names_run("other"));
        assert!(state.asks_for(&call, &one) && !state.asks_for(&call, &step("s2", "key", "app")), "only the step it named");
        assert!(!state.asks_for(&picture, &one), "it asked for a picture");

        assert!(!state.take_pass(&call, &one), "nobody was asked");
        assert!(state.pass(&call, &one) && !state.take_pass(&picture, &one), "another program");
        assert!(state.take_pass(&call, &one) && !state.take_pass(&call, &one), "once");
        for wrong in [step("s2", "key", "app"), step("s1", "type", "app"), step("s1", "key", "b")] {
            assert!(state.pass(&call, &one) && !state.take_pass(&call, &wrong) && !state.take_pass(&call, &one), "{wrong:?}");
        }
        assert!(state.pass(&call, &one) && state.asks_for(&call, &one) && !state.take_pass(&call, &one), "asked again, the first yes is gone");

        let click = step("s2", "click", "app");
        assert!(state.pass(&call, &look) && !state.take_pass(&call, &click), "the look comes first");
        for (next, ok) in [(step("s2", "type", "app"), false), (step("s2", "click", "b"), false), (click.clone(), true)] {
            assert!(state.pass(&call, &look) && state.take_pass(&call, &look));
            assert_eq!(state.take_pass(&call, &next), ok, "{next:?}");
            assert!(!state.take_pass(&call, &click), "one click");
        }
        assert!(state.pass(&call, &one));
        mac.listen().unwrap(); // the page was loaded again
        assert!(!state.take_pass(&call, &one) && !state.pass(&call, &one) && !state.asks_for(&call, &one) && !state.names_run("run"));
    });
}

#[test]
fn a_program_has_one_request_to_act_and_a_limit_a_minute() {
    run(async {
        let mut mac = Mac::new();
        let token = mac.add("sdk", "a").unwrap().token;
        let other = mac.add("mcp", "a").unwrap().token;
        let who = source("sdk", "a").unwrap();
        mac.listen().unwrap();
        let first = mac.send(&line(&token)).await;
        mac.event().await;
        let call = mac.state.open(&who).unwrap();
        for _ in 1..PER_MINUTE {
            let refused = answer(mac.send(&line(&token)).await).await;
            assert_eq!((refused["code"].as_str(), refused["reason"].as_str()), (Some("busy"), Some("another request of this program is open")));
        }
        assert_eq!(answer(mac.send(&line(&token)).await).await["reason"], "too many requests; wait a minute");
        assert_eq!(mac.state.open(&who), Some(call));
        assert!(mac.events.try_recv().is_err(), "the page heard of none of them");
        let _second = mac.send(&line(&other)).await;
        assert_eq!(mac.event().await.0, "computer-external-request", "another program is not held up");
        drop(first);
    });
}

/// What `computer_external_add` and `computer_external_listen` meet in a build without the switch,
/// whatever the page has stored for its own flag.
#[test]
fn without_the_native_switch_no_key_is_made_and_no_socket_is_opened() {
    run(async {
        let mac = Mac::new();
        let state = ExternalState::switched(false);
        assert_eq!(state.add(&mac.file(), mac.home.path(), "sdk", "a").err().as_deref(), Some(SWITCHED_OFF));
        assert_eq!(state.listen(mac.file(), mac.home.path(), mac.emit.clone()), Err(SWITCHED_OFF.into()));
        state.remove(&mac.file(), "nobody").unwrap();
        assert_eq!(std::fs::read_dir(mac.home.path()).unwrap().count(), 0, "nothing on the disk");
        // A program that is on the list from before can still be seen and removed.
        let old = mac.add("sdk", "a").unwrap().source;
        assert_eq!(state.list(&mac.file()).unwrap(), vec![old.clone()]);
        assert_eq!(state.listen(mac.file(), mac.home.path(), mac.emit.clone()), Err(SWITCHED_OFF.into()));
        assert!(!socket(mac.home.path()).exists());
        state.remove(&mac.file(), &old.id).unwrap();
        assert_eq!(state.list(&mac.file()), Ok(vec![]));
        assert_eq!(ExternalState::default().0.on, option_env!("BRAAVO_BIL11_EXTERNAL") == Some("1"), "the app has the switch of its build");
    });
}

#[test]
fn connections_without_a_key_do_not_keep_a_program_out() {
    run(async {
        let mut mac = Mac::new();
        let token = mac.add("sdk", "a").unwrap().token;
        mac.listen().unwrap();
        let mut idle = Vec::new();
        for _ in 0..STRANGERS + 4 {
            idle.push(mac.send("").await);
        }
        let asked = mac.send(&line(&token)).await;
        let (_, payload) = mac.event().await;
        assert!(hold(&mac.state.0.strangers).len() <= STRANGERS);
        let mut first = String::new();
        tokio::time::timeout(Duration::from_secs(2), idle[0].read_to_string(&mut first)).await.expect("the oldest one was closed").unwrap();
        assert_eq!(first, "");
        assert!(mac.state.answer(payload["callId"].as_str().unwrap(), json!({ "ok": true })).is_some());
        assert_eq!(answer(asked).await["ok"], true);
    });
}

#[test]
fn a_program_that_shows_its_key_is_not_pushed_out_and_places_come_back() {
    run(async {
        let mut mac = Mac::new();
        let tokens: Vec<_> = (0..=CONNECTIONS).map(|n| mac.add("sdk", &format!("p{n}")).unwrap().token).collect();
        mac.listen().unwrap();
        let mut open = Vec::new();
        for token in &tokens[..CONNECTIONS] {
            let stream = mac.send(&line(token)).await;
            let (_, payload) = mac.event().await;
            open.push((stream, payload["callId"].as_str().unwrap().to_string()));
        }
        assert_eq!(answer(mac.send(&line(&tokens[CONNECTIONS])).await).await["reason"], "too many programs are asking");
        let mut idle = Vec::new();
        for _ in 0..STRANGERS * 2 {
            idle.push(mac.send("").await);
        }
        for (stream, call) in open {
            assert!(mac.state.answer(&call, json!({ "ok": true })).is_some());
            assert_eq!(answer(stream).await["ok"], true);
        }
        let _last = mac.send(&line(&tokens[CONNECTIONS])).await;
        assert_eq!(mac.event().await.0, "computer-external-request");
    });
}
