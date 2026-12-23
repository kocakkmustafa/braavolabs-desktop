//! BIL-02: the whole path of one supervised click, text, key or scroll with the switch ON: enroll, claim, wait for the
//! phone, verify the signed dispatch, arm, apply once, settle. "ON" means a dispatch key made for the
//! test in place of a pinned one; everything else is the production code the commands call. Only the
//! macOS calls are replaced: the screen is a synthetic picture and the click is a counter.
//!
//! Twice: against the server of these tests (always), and against the real platform code with its
//! database and a synthetic phone. The platform's `computer-whole-path.db.test.ts` starts the second
//! one (docs/supervised-effects.md); alone it is ignored.
use super::*;
use crate::computer::Preview;
use crate::{computer_frame, ComputerOut, ComputerState, EffectInput};

const APP: &str = "com.apple.Notes";

fn screen(left: u8) -> Vec<u8> {
    computer_frame::tests::capture(64, 48, png::ColorType::Rgb, |x, _| if x < 32 { vec![left, 0, 0] } else { vec![255; 3] })
}
fn picture(left: u8) -> String {
    computer_frame::redacted(&screen(left), 1.0).unwrap().sha256
}

/// A scroll goes to a point of the window, not to a field.
fn at(place: &Place, op: &str) -> Place {
    Place { field: place.field.clone().filter(|_| op != "scroll"), ..place.clone() }
}

/// The computer of the test: a control session with one supervised capture, and what is on the screen.
struct Mac {
    state: ComputerState,
    control: String,
    on_screen: Vec<u8>,
    clicks: u32,
    /// What was typed, pressed or scrolled, and the window and field that would get it now.
    sent: Vec<String>,
    place: Place,
    /// The preview revision a step must name.
    revision: u64,
}

impl Mac {
    fn showing(shown: Vec<u8>) -> Self {
        let state = ComputerState::default();
        let control = state.start("0").unwrap().control_id;
        let frame = Preview { app: APP.into(), size: (64.0, 48.0), captured: Instant::now(), digest: Preview::fingerprint(&shown), picture: computer_frame::redacted(&shown, 1.0).map(|p| p.sha256), place: None };
        let taken = ComputerOut { ok: true, window_id: Some(3), points_width: Some(64.0), points_height: Some(48.0), frame: Some(frame), ..Default::default() };
        let revision = state.finish_action(&control, true, Ok(taken)).unwrap().revision.unwrap();
        Mac { state, control, on_screen: shown, clicks: 0, sent: vec![], place: note(), revision }
    }
    /// `native_action`, in its order.
    fn act(&mut self, permit: &crate::computer::EffectPermit, input: &EffectInput, begun: &mut bool) -> Result<ComputerOut, String> {
        if input.op != "click" {
            if permit.place.as_ref() != Some(&at(&self.place, &input.op)) {
                return Err(review::MOVED.into());
            }
            dispatch::in_time(Some(permit.deadline()))?;
            *begun = true;
            self.sent.push(input.value.clone().unwrap());
            return Ok(ComputerOut { ok: true, ..Default::default() });
        }
        let frame = self.state.in_session(&input.control_id, |s| s.take_preview(&input.app, input.value.as_deref()))??;
        frame.is_picture(permit.png_sha256.as_deref())?;
        dispatch::in_time(Some(permit.deadline()))?;
        frame.verify(Some(&self.on_screen))?;
        *begun = true;
        self.clicks += 1;
        Ok(ComputerOut { ok: true, ..Default::default() })
    }
}

/// What `computer_executor_next`, `computer_effect_arm` and `computer_effect_apply` do, one after the
/// other, for the step the user started.
async fn whole_path(mac: &mut Mac, pins: &[DispatchPin<'_>], (executor, store): (&ExecutorState, &Store), owner: Owner, port: Arc<dyn Port>, folder: &Path, chosen: Chosen) -> Result<(&'static str, Option<Settled>), String> {
    let got = executor.acquire(pins, store, owner, port.clone(), folder, Wanted { chosen, since: executor.now() }).await?;
    // The webview copies the effect out of the released work (computer-dispatch.ts) and drives the turn.
    let work = serde_json::to_value(&got.work).unwrap();
    let step = work["step"]["input"].clone();
    // A text, keys and a scroll are approved by the grant of this effect.
    let own = |field: &str, grant: Value| if step["op"] == "click" { step[field].clone() } else { grant };
    let (approval, hash) = (own("approvalId", work["grant"]["approvalId"].clone()), own("actionHash", json!(format!("v1:{}", work["effectHash"].as_str().unwrap()))));
    let asked: EffectInput = serde_json::from_value(json!({ "approvalId": approval, "actionHash": hash, "controlId": mac.control, "app": step["app"],
        "op": step["op"], "x": step["x"], "y": step["y"], "value": step["value"], "ttlMs": got.start_within_ms })).unwrap();
    let mut input = asked.clone();
    let me = crate::attach_work(executor, &mut input);
    mac.state.arm_effect(&|i| dispatch::verify(pins, me.as_ref(), i, port.wall_ms()), &input)?;
    let begin = |state: &ComputerState| executor.attempt(|| state.begin_effect(&folder.join(EFFECTS), &asked, &|id, spend| executor.begin(id, spend)));
    let permit = begin(&mac.state)?;
    let mut begun = false;
    let result = mac.act(&permit, &asked, &mut begun);
    let native = result.as_ref().err().cloned();
    let finished = mac.state.finish_action(&asked.control_id, false, result);
    let outcome = dispatch::outcome(begun, native.as_deref(), finished.is_ok());
    let settled = match executor.finish(folder, &permit.effect_id, outcome) {
        Some(report) => Some(report.await),
        None => None,
    };
    // The same signed work can never be used again.
    assert!(mac.state.arm_effect(&|i| dispatch::verify(pins, me.as_ref(), i, port.wall_ms()), &input).is_err() || begin(&mac.state).is_err());
    assert!(dispatch::spend_once(&folder.join(EFFECTS), &permit.effect_id).is_err());
    Ok((outcome, settled))
}

async fn here(d: &Desk, mac: &mut Mac, pins: &[DispatchPin<'_>]) -> Result<(&'static str, Option<Settled>), String> {
    let value = mac.revision.to_string();
    lock(&d.server.book).edit = Box::new(move |w| {
        w["step"]["input"]["pngSha256"] = json!(picture(0));
        w["step"]["input"]["value"] = json!(value);
    });
    whole_path(mac, pins, (&d.state, &d.store), owner(), d.server.clone(), d.dir.path(), chosen()).await
}

#[test]
fn an_approved_click_happens_once_and_is_settled() {
    run(|| async {
        let (d, mut mac) = (Desk::new(), Mac::showing(screen(0)));
        assert_eq!(here(&d, &mut mac, &[d.server.key.pin()]).await, Ok(("applied", Some(Settled::Confirmed))));
        assert_eq!((mac.clicks, d.pending()), (1, 0));
        assert_eq!(lock(&d.server.book).settled.clone().unwrap().0, "succeeded");
        assert_eq!((d.server.count("claim"), d.server.count("settle"), lock(&d.server.book).asks), (1, 1, 1));
    });
}

#[test]
fn a_text_keys_and_a_scroll_are_read_first_and_happen_once() {
    for (op, value, point) in [("type", TEXT, None), ("key", "cmd+s", None), ("scroll", "0,-120", Some(4))] {
        for same in [true, false] {
            run(|| async move {
                let (d, mut mac) = (Desk::new(), Mac::showing(screen(0)));
                d.other_than_a_click(op, value, point);
                if !same {
                    mac.place.window_title = "Bank".into(); // the window changed between the yes and the input
                }
                let (pins, chosen) = ([d.server.key.pin()], Chosen { op: op.into(), ..chosen() });
                let ended = whole_path(&mut mac, &pins, (&d.state, &d.store), owner(), d.server.clone(), d.dir.path(), chosen).await;
                assert_eq!(ended, Ok((if same { "applied" } else { "failed" }, Some(Settled::Confirmed))), "{op}");
                assert_eq!(mac.sent, if same { vec![value.to_owned()] } else { vec![] });
                let b = lock(&d.server.book);
                assert_eq!((b.shown.len(), b.shown[0].value.as_str(), &b.shown[0].target), (1, value, &at(&note(), op)));
                assert_eq!((b.asks, mac.clicks), (1, 0));
            });
        }
    }
}

#[test]
fn a_screen_the_phone_did_not_see_is_never_clicked_and_the_step_is_settled_as_failed() {
    // Another preview than the one on the phone, and a screen that changed after the preview by too
    // little to show in the redacted picture.
    let changed = computer_frame::tests::capture(64, 48, png::ColorType::Rgb, |x, y| if (x, y) == (40, 5) { vec![254; 3] } else if x < 32 { vec![0; 3] } else { vec![255; 3] });
    assert_eq!(computer_frame::redacted(&changed, 1.0).unwrap().sha256, picture(0));
    for (shown, on_screen) in [(screen(255), screen(255)), (screen(0), changed)] {
        run(|| async move {
            let (d, mut mac) = (Desk::new(), Mac::showing(shown));
            mac.on_screen = on_screen;
            assert_eq!(here(&d, &mut mac, &[d.server.key.pin()]).await, Ok(("failed", Some(Settled::Confirmed))));
            assert_eq!((mac.clicks, lock(&d.server.book).settled.clone().unwrap().0), (0, "failed".to_owned()));
        });
    }
}

#[test]
fn without_the_phone_or_the_right_key_nothing_happens_and_nothing_is_settled() {
    run(|| async {
        let (d, mut mac) = (Desk::new(), Mac::showing(screen(0)));
        lock(&d.server.book).yes = false;
        assert_eq!(here(&d, &mut mac, &[d.server.key.pin()]).await.unwrap_err(), "nothing was released in time");
        let (e, other) = (Desk::new(), TestKey::new());
        assert_eq!(here(&e, &mut mac, &[other.pin()]).await.unwrap_err(), "bad dispatch signature");
        let off = Desk::new();
        assert_eq!(here(&off, &mut mac, dispatch::PINNED).await.unwrap_err(), dispatch::NO_PIN);
        assert!(off.server.kinds().is_empty());
        assert_eq!(mac.clicks, 0);
        assert!([d, e].iter().all(|d| lock(&d.server.book).settled.is_none() && d.pending() == 0));
    });
}

/// The real platform over HTTP. Its tokens, keys and phone are made by the platform test.
struct Platform {
    http: reqwest::Client,
    given: Value,
    shown: Mutex<Vec<Review>>,
    captured: Mutex<Option<Shown>>,
}

impl Platform {
    fn text(&self, name: &str) -> String {
        self.given[name].as_str().unwrap_or_else(|| panic!("{name}")).to_owned()
    }
    async fn send(&self, method: &str, path: &str, body: Option<Value>, handle: Option<String>, limit: Duration) -> Option<(u16, Value)> {
        let mut request = self.http.request(method.parse().unwrap(), format!("{}/executor/v1{path}", self.text("url"))).timeout(limit)
            .header("authorization", format!("Bearer {}", self.text("token"))).header("x-forwarded-proto", "https").header("x-forwarded-for", self.text("ip"));
        if let Some(handle) = handle {
            request = request.header("x-braavo-pairing-handle", handle);
        }
        if let Some(body) = body {
            request = request.header("content-type", "application/json").body(body.to_string());
        }
        let answer = request.send().await.ok()?;
        let status = answer.status().as_u16();
        Some((status, serde_json::from_str(&answer.text().await.ok()?).unwrap_or(Value::Null)))
    }
}

impl Port for Platform {
    fn call<'a>(&'a self, method: &'static str, path: String, body: Option<Value>, limit: Duration) -> Later<'a, Option<(u16, Value)>> {
        Box::pin(async move { self.send(method, &path, body, None, limit).await })
    }
    fn ask<'a>(&'a self, assignment: &'a str, request: &'a str, place: Option<&'a Place>) -> Later<'a, Ask> {
        Box::pin(async move {
            // The body of api_proxy/owner/enroll.rs `ask_grant`.
            let mut body = self.given["phone"].clone();
            body["surface"] = json!("desktop");
            body["requestId"] = json!(request);
            if let Some(place) = place {
                body["target"] = json!(place);
            }
            match self.send("POST", &format!("/assignments/{assignment}/grant"), Some(body), Some(self.text("handle")), NORMAL).await {
                Some((201, mut answer)) => Ask::Sent(answer.get_mut("review").and_then(|r| serde_json::from_value(r.take()).ok())),
                Some((409, _)) => Ask::Refused,
                _ => Ask::Unknown,
            }
        })
    }
    fn ask_click<'a>(&'a self, assignment: &'a str, request: &'a str, shown: &'a Shown) -> Later<'a, Result<Point, bool>> {
        Box::pin(async move {
            let mut body = self.given["phone"].clone();
            body["requestId"] = json!(request);
            body["preview"] = json!(shown);
            match self.send("POST", &format!("/assignments/{assignment}/click"), Some(body), Some(self.text("handle")), NORMAL).await {
                Some((201, mut answer)) => serde_json::from_value(answer["click"].take()).map_err(|_| false),
                Some((409, _)) => Err(true),
                _ => Err(false),
            }
        })
    }
    fn capture(&self, _app: &str) -> Result<Shown, &'static str> {
        lock(&self.captured).clone().map(|s| Shown { window_title: note().window_title, ..s }).ok_or(NO_CAPTURE)
    }
    fn live(&self) -> bool {
        true
    }
    fn place(&self, _app: &str, op: &str) -> Result<Place, &'static str> {
        at(&note(), op).fits(op)
    }
    fn show(&self, review: &Review) -> bool {
        lock(&self.shown).push(review.clone());
        true
    }
}

#[test]
#[ignore = "started by the platform's computer-whole-path.db.test.ts"]
fn with_the_real_platform() {
    let folder = std::path::PathBuf::from(std::env::var("BRAAVO_WHOLE_PATH").expect("the folder with given.json"));
    let given: Value = serde_json::from_slice(&fs::read(folder.join("given.json")).unwrap()).unwrap();
    let port = Arc::new(Platform { http: reqwest::Client::new(), given, shown: Default::default(), captured: Default::default() });
    assert!(port.text("url").starts_with("http://127.0.0.1:"), "only a server of a test on this computer");
    let (kid, public_key) = (port.text("kid"), port.text("publicKey"));
    let pins = [DispatchPin { kid: &kid, public_key: &public_key }];
    let owner = Owner { api: port.text("url"), tenant_id: port.text("tenantId"), user_id: port.text("userId") };
    let tell = |name: &str, what: Value| {
        fs::write(folder.join("part"), what.to_string()).unwrap();
        fs::rename(folder.join("part"), folder.join(name)).unwrap(); // whole or not at all
    };
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let (executor, store) = (ExecutorState::default(), Store::default());
        let me = key::enroll(&store, &owner, &*port).await.unwrap();
        let same = port.given["samePicture"] == json!(true);
        let mut mac = Mac::showing(screen(if same { 0 } else { 255 }));
        if !same {
            mac.place.window_id = 4;
        }
        let op = port.text("op");
        tell("computer.json", json!({ "computerId": me.computer_id, "pngSha256": picture(0), "revision": mac.revision }));
        // The phone approves the click, then the step is offered: the start screen's list.
        let offer = |op: String| {
            let (pins, port) = (&pins, &port);
            async move {
                let step = tokio::time::timeout(Duration::from_secs(40), async {
                    loop {
                        if let Some(step) = waiting(pins, &**port).await.unwrap().pop() {
                            return step;
                        }
                        wait(200).await;
                    }
                }).await.expect("the step is offered");
                assert_eq!((step.app.as_deref(), step.op.as_deref()), (Some(APP), Some(op.as_str())));
                // The webview starts a row of that list as it was shown.
                let mut row = serde_json::to_value(&step).unwrap();
                row.as_object_mut().unwrap().remove("task");
                serde_json::from_value::<Chosen>(row).unwrap()
            }
        };
        // An agent asked for it: a click first waits for this computer's own capture.
        if port.given["proposed"] == json!(true) && op == "click" {
            let look = offer(LOOK.into()).await;
            *lock(&port.captured) = mac.state.shown(&mac.control, APP);
            let want = Wanted { chosen: look, since: executor.now() };
            assert_eq!(executor.look(&pins, &store, owner.clone(), port.clone(), want).await, Ok(Point { app: APP.into(), x: 3, y: 4 }));
        }
        let chosen = offer(op.clone()).await;
        let (outcome, settled) = whole_path(&mut mac, &pins, (&executor, &store), owner.clone(), port.clone(), &folder, chosen).await.unwrap();
        if op != "click" {
            let shown = lock(&port.shown);
            assert_eq!(shown.len(), 1, "read here once, before the input");
            assert_eq!(mac.sent, if same { vec![shown[0].value.clone()] } else { vec![] });
        }
        // Then the user forgets this computer: the platform closes the key.
        let left = executor.forget(&pins, &store, owner.clone(), port.clone(), &folder).await;
        tell("ended.json", json!({ "outcome": outcome, "confirmed": settled == Some(Settled::Confirmed), "clicks": mac.clicks as usize + mac.sent.len(), "forgotten": left == Ok(key::Forgotten::Removed) }));
    });
}
