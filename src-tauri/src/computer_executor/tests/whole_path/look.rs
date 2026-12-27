//! The loop of an agent that looks, against the real platform: the app is opened, seen, acted in and seen
//! again. The window is made up. The yes, its limits, what is blacked out and the pixels are the production
//! code; in place of the native question stands an answer of the test.
use super::*;
use crate::computer_look::{cover, reading, tests::pixels_of, Memory, Node, Who, TIME};

const WINDOW: (f64, f64) = (64.0, 48.0);
/// The password field, in points and in pixels of a capture with two for each point.
const FIELD: (f64, f64, f64, f64) = (20.0, 20.0, 20.0, 8.0);

#[derive(Default)]
pub(super) struct Eyes {
    yes: Memory<u8>,
    /// How often the person was asked, and what they say.
    asked: u32,
    no: bool,
    opened: bool,
    /// Stop is pressed while the next look is open.
    stop: Option<ExecutorState>,
    pub(super) kept: Vec<String>,
}

fn who(ask: &LookAsk) -> Option<Who<u8>> {
    let provider = ask.picture.as_ref()?.1.clone();
    Some(Who { run_id: ask.run_id.clone(), attempt: ask.attempt.clone(), step: ask.step.clone(), app: ask.app.clone(), window: ask.window.clone(), provider, pid: 7, control_id: "1".into(), session: 1 })
}

impl Eyes {
    /// `computer_look::app`, in its order.
    pub(super) fn sight(&mut self, ask: &LookAsk, follow: bool, wanted: &dyn Fn() -> bool) -> Sight {
        if let Some(executor) = self.stop.take() {
            executor.stop();
            self.yes.end();
        }
        let Some(who) = who(ask) else {
            self.opened |= wanted();
            return if wanted() { Sight::Opened } else { Sight::NotShown };
        };
        if !self.opened {
            return Sight::NotShown;
        }
        if self.yes.refused(&who) {
            return Sight::Declined;
        }
        let (now, wall) = (Instant::now(), dispatch::wall_ms());
        if !self.yes.open(&who, now, wall) {
            if follow || !wanted() {
                return Sight::NoPicture(crate::computer_look::Why::NoAnswer);
            }
            self.asked += 1;
            if self.no {
                self.yes.refuse(&who);
                return Sight::Declined;
            }
            self.yes.allow(who.clone(), TIME.as_millis() as u64, now, wall);
        }
        if self.yes.take(&who, now, wall).is_none() || !wanted() {
            return Sight::NoPicture(crate::computer_look::Why::NoAnswer);
        }
        let node = |role: &str, at| Node { role: role.into(), at, ..Default::default() };
        let nodes = [node("AXWindow", None), node("AXButton", None), node("AXSecureTextField", Some(FIELD))];
        let read = reading("Shopping list", (0.0, 0.0, WINDOW.0, WINDOW.1), &nodes).unwrap();
        // The password is red, and nothing else is.
        let inside = |x: u32, y: u32| (40..80).contains(&x) && (40..56).contains(&y);
        let window = computer_frame::tests::capture(128, 96, png::ColorType::Rgb, |x, y| if inside(x, y) { vec![255, 0, 0] } else { vec![0, 200, 200] });
        let look = cover(&window, WINDOW, &read.hidden).unwrap();
        assert!(pixels_of(&look.png).1.chunks_exact(3).all(|p| p[0] == 0) && look.hidden == 1);
        Sight::Picture(look)
    }
    pub(super) fn may_follow(&self, ask: &LookAsk) -> bool {
        who(ask).is_some_and(|w| self.yes.open(&w, Instant::now(), dispatch::wall_ms()))
    }
    pub(super) fn still(&self, ask: &LookAsk) -> bool {
        who(ask).is_some_and(|w| self.yes.holds(&w, Instant::now(), dispatch::wall_ms()))
    }
}

#[test]
#[ignore = "started by the platform's computer-proposal.db.test.ts"]
fn looks_with_the_real_platform() {
    let folder = std::path::PathBuf::from(std::env::var("BRAAVO_WHOLE_PATH").expect("the folder with given.json"));
    let given: Value = serde_json::from_slice(&fs::read(folder.join("given.json")).unwrap()).unwrap();
    let stop_at = given["stopAt"].as_u64().map(|n| n as usize);
    let eyes = Eyes { no: given["no"] == json!(true), ..Default::default() };
    let port = Arc::new(Platform { http: reqwest::Client::new(), given, shown: Default::default(), captured: Default::default(), eyes: Mutex::new(eyes) });
    assert!(port.text("url").starts_with("http://127.0.0.1:"), "only a server of a test on this computer");
    let (kid, public_key) = (port.text("kid"), port.text("publicKey"));
    let pins = [DispatchPin { kid: &kid, public_key: &public_key }];
    let owner = Owner { api: port.text("url"), tenant_id: port.text("tenantId"), user_id: port.text("userId") };
    let tell = |name: &str, what: Value| {
        fs::write(folder.join("part"), what.to_string()).unwrap();
        fs::rename(folder.join("part"), folder.join(name)).unwrap(); // whole or not at all
    };
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let (executor, store, mut mac) = (ExecutorState::default(), Store::default(), Mac::showing(screen(0)));
        let me = key::enroll(&store, &owner, &*port).await.unwrap();
        tell("computer.json", json!({ "computerId": me.computer_id }));
        let (mut done, mut steps, mut stopped) = (Vec::<(String, String)>::new(), vec![], false);
        while !folder.join("over").exists() {
            wait(250).await; // the server takes 600 requests a minute from one person
            let Some(step) = waiting(&pins, &*port, true).await.unwrap_or_default().pop().filter(|s| !steps.contains(&s.step_id)) else { continue };
            steps.push(step.step_id.clone());
            let mut row = serde_json::to_value(&step).unwrap();
            row.as_object_mut().unwrap().remove("task");
            let chosen: Chosen = serde_json::from_value(row).unwrap();
            let (op, stop) = (chosen.op.clone(), stop_at == Some(done.len()));
            let ended = if is_sight(&op) {
                // After the first picture nobody presses start any more, and after a Stop nobody does either.
                let follow = stopped || !lock(&port.eyes).kept.is_empty();
                lock(&port.eyes).stop = stop.then(|| executor.clone());
                executor.see(&pins, &store, owner.clone(), port.clone(), Wanted { chosen, since: executor.now() }, follow).await.map_or_else(String::from, String::from)
            } else if stopped {
                "not started".into()
            } else {
                let work = whole_path(&mut mac, &pins, (&executor, &store), owner.clone(), port.clone(), &folder, chosen);
                let pressed = async {
                    if stop {
                        while !folder.join("asked").exists() {
                            wait(50).await; // the phone holds the question and has not answered
                        }
                        executor.stop();
                        lock(&port.eyes).yes.end();
                        tell("stopped", json!(true));
                    }
                };
                let (out, ()) = futures_util::future::join(work, pressed).await;
                out.map_or_else(|e| e, |(outcome, _)| outcome.into())
            };
            stopped |= stop;
            done.push((op, ended));
        }
        let eyes = lock(&port.eyes);
        tell("ended.json", json!({ "done": done, "asked": eyes.asked, "kept": eyes.kept, "sent": mac.sent }));
    });
}
