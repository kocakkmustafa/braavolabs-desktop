//! From the person's consent to a refused outside request. The browser state, the proxy, the grant
//! and the DevTools connection are the real ones; the server's answers and the person's are
//! scripted. The last test does it with a real headless browser, when this computer has one.
#![cfg(unix)]
use super::*;
use crate::browser::CdpConnection;
use futures_util::{SinkExt, StreamExt};
use std::{net::SocketAddr, process::{Command, Stdio}, sync::{atomic::{AtomicBool, AtomicUsize, Ordering}, Arc, Mutex}};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::{TcpListener, TcpStream}};
use tokio_tungstenite::tungstenite::Message;

const SITE: &str = "https://app.example.com";
const FAST: (Duration, Duration) = (Duration::from_millis(10), Duration::from_millis(20));

fn target(edit: impl Fn(&mut Value)) -> Value {
    let mut v = json!({
        "decisionId": "d1", "tenantId": "t1", "userId": "u1", "companyId": "c1", "agentId": "a1", "runId": "r1", "planVersion": 1,
        "role": "MEMBER", "authorizationRevision": "role1", "policyRevision": "42", "actionHash": format!("v1:{}", "a".repeat(64)),
        "toolName": "browser.read", "origin": SITE, "expiresAt": browser::now_ms() + 600_000, "what": "dom",
        "grant": { "baseline": "inherit", "restriction": "inherit", "mode": "ask", "costMicros": 0, "thresholdMicros": 0 },
    });
    edit(&mut v);
    v
}

fn wish(edit: impl Fn(&mut Value)) -> Wish {
    let mut v = json!({ "target": target(|_| {}), "minutes": 5, "extra": ["https://cdn.example.net"], "signIn": false });
    edit(&mut v);
    serde_json::from_value(v).unwrap()
}

/// The server's word, with a count of the questions.
#[derive(Default)]
struct Word {
    no: AtomicBool,
    asked: AtomicUsize,
}
impl ServerCheck for Word {
    async fn allowed(&self, _: &Target, _: Use) -> bool {
        self.asked.fetch_add(1, Ordering::SeqCst);
        !self.no.load(Ordering::SeqCst)
    }
}

type Seen = Arc<Mutex<Vec<Value>>>;

/// A browser as far as DevTools goes: `/json` and one page socket per connection.
async fn devtools(cookies: Value) -> (u16, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Seen::default();
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut tcp, _)) = listener.accept().await {
            let (log, cookies) = (log.clone(), cookies.clone());
            tokio::spawn(async move {
                let mut first = [0u8; 9];
                while tcp.peek(&mut first).await.unwrap_or(9) < 9 {}
                if first.starts_with(b"GET /json") {
                    let mut head = [0u8; 2048];
                    let _ = tcp.read(&mut head).await;
                    let body = json!([{ "type": "page", "url": "about:blank", "webSocketDebuggerUrl": format!("ws://127.0.0.1:{port}/devtools/page/X") }]).to_string();
                    let _ = tcp.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes()).await;
                    return;
                }
                let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await else { return };
                while let Some(Ok(Message::Text(t))) = ws.next().await {
                    let req: Value = serde_json::from_str(&t).unwrap();
                    log.lock().unwrap().push(req.clone());
                    let result = match req["method"].as_str().unwrap() {
                        "Runtime.evaluate" => json!({ "result": { "type": "string", "value": "about:blank" } }),
                        "Network.getCookies" => json!({ "cookies": cookies }),
                        _ => json!({}),
                    };
                    let _ = ws.send(Message::Text(json!({ "id": req["id"], "result": result }).to_string().into())).await;
                }
            });
        }
    });
    (port, seen)
}

struct Rig {
    browser: BrowserHostState,
    root: TempDir,
    ledger: Mutex<Vec<String>>,
    ledger_broken: AtomicBool,
    revoked: AtomicBool,
    /// Revoked at this look at the saved ones, counted down. 0: never.
    revoked_after: AtomicUsize,
    dialogs: Mutex<Vec<String>>,
    word: Word,
    /// Arguments of the site browser, and its DevTools log.
    args: Mutex<Vec<String>>,
    seen: Seen,
    port: u16,
    dial: Dial,
}

fn public() -> SharedResolver {
    Arc::new(|_| Box::pin(async { Ok(vec!["93.184.216.34".parse().unwrap()]) }))
}

/// Stands for a browser process: it only runs.
fn process() -> Child {
    Command::new("sleep").arg("120").stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap()
}

impl Rig {
    async fn new() -> Rig {
        let (port, seen) = devtools(json!([])).await;
        let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let to = echo.local_addr().unwrap();
        tokio::spawn(async move {
            let mut all = vec![];
            while let Ok((mut s, _)) = echo.accept().await {
                let _ = s.write_all(b"site").await;
                all.push(s);
            }
        });
        Rig {
            browser: Default::default(), root: tempfile::tempdir().unwrap(), ledger: Default::default(), ledger_broken: Default::default(), revoked: Default::default(), revoked_after: Default::default(), dialogs: Default::default(),
            word: Default::default(), args: Default::default(), seen, port, dial: Arc::new(move |_| Box::pin(TcpStream::connect(to))),
        }
    }

    /// The ordinary browser, connected, with these cookies.
    async fn ordinary(&self, cookies: Value) -> Seen {
        let (port, seen) = devtools(cookies).await;
        let epoch = self.browser.stop_epoch().unwrap();
        let (_, _, epoch) = self.browser.launch_profile(self.root.path(), epoch, |_| Ok(process())).unwrap();
        let conn = CdpConnection::connect_guarded_with(&format!("ws://127.0.0.1:{port}/devtools/page/X"), BrowserPolicy::default(), public()).await.unwrap();
        let ticket = self.browser.begin_connect(epoch).unwrap();
        self.browser.set_connection(conn, ticket).unwrap();
        seen
    }

    async fn start(&self, wish: &Wish, person: impl FnOnce() -> bool) -> Result<Option<u64>, String> {
        let audit = |outcome: &str, summary: &str| {
            if self.ledger_broken.load(Ordering::SeqCst) {
                return Err("disk full".into());
            }
            self.ledger.lock().unwrap().push(format!("{outcome} {summary}"));
            Ok(())
        };
        let spawn = |profile: &Path, args: &[String]| {
            *self.args.lock().unwrap() = args.to_vec();
            std::fs::write(profile.join("DevToolsActivePort"), format!("{}\n", self.port)).unwrap();
            Ok(process())
        };
        let revoked = |_: &str| {
            let left = self.revoked_after.load(Ordering::SeqCst);
            if left > 0 {
                self.revoked_after.store(left - 1, Ordering::SeqCst);
            }
            self.revoked.load(Ordering::SeqCst) || left == 1
        };
        let host = Host { browser: &self.browser, root: self.root.path(), policy: BrowserPolicy::default(), resolver: public(), dial: self.dial.clone(), spawn: &spawn, revoked: &revoked, audit: &audit };
        start(&host, &self.word, wish, |text| {
            self.dialogs.lock().unwrap().push(text);
            let yes = person();
            async move { yes }
        }).await
    }

    fn outcomes(&self) -> Vec<String> {
        self.ledger.lock().unwrap().iter().map(|l| l.split(' ').next().unwrap().to_string()).collect()
    }
    fn proxy_port(&self) -> u16 {
        self.browser.0.lock().unwrap().site.as_ref().unwrap().proxy.port()
    }
    fn pid(&self) -> Option<u32> {
        self.browser.0.lock().unwrap().process.as_ref().map(|p| p.0.id())
    }
    fn profiles(&self) -> usize {
        std::fs::read_dir(self.root.path().join("browser-profile")).map_or(0, Iterator::count)
    }
    fn idle(&self) -> bool {
        state(&self.browser).is_null() && self.browser.0.lock().unwrap().site.is_none()
    }
}

fn run<F: std::future::Future<Output = ()>>(f: F) {
    run_within(Duration::from_secs(60), f);
}

fn run_within<F: std::future::Future<Output = ()>>(limit: Duration, f: F) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async { tokio::time::timeout(limit, f).await.expect("test timed out") });
}

async fn tunnel(port: u16, host: &str) -> (TcpStream, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(format!("CONNECT {host}:443 HTTP/1.1\r\n\r\n").as_bytes()).await.unwrap();
    let mut got = vec![];
    while !got.ends_with(b"\r\n\r\n") {
        got.push(s.read_u8().await.unwrap());
    }
    let status = String::from_utf8(got).unwrap()[9..12].to_string();
    (s, status)
}

#[test]
fn from_consent_to_a_refused_outside_request_and_back_to_the_ordinary_browser() {
    run(async {
        let rig = Rig::new().await;
        rig.ordinary(json!([])).await;
        let before = rig.pid();
        let id = rig.start(&wish(|_| {}), || true).await.unwrap().unwrap();
        assert_eq!(*rig.dialogs.lock().unwrap(), [format!("{}\nSite: \"{SITE}\"\nAlso allowed: \"https://cdn.example.net\"\nMinutes: 5", crate::native_presentation::message("en", "site_session"))]);
        assert_eq!(rig.word.asked.load(Ordering::SeqCst), 2, "before and after the dialog");
        // The whole browser goes through the proxy, and its page is held by the grant.
        let port = rig.proxy_port();
        assert!(rig.args.lock().unwrap().contains(&format!("--proxy-server=http://127.0.0.1:{port}")));
        let sent: Vec<String> = rig.seen.lock().unwrap().iter().map(|r| r["method"].as_str().unwrap().to_owned()).collect();
        assert!(sent.contains(&"Fetch.enable".to_string()) && !sent.contains(&"Network.setCookies".to_string()), "{sent:?}");
        let (mut open, status) = tunnel(port, "app.example.com").await;
        assert_eq!(status, "200");
        assert_eq!(tunnel(port, "cdn.example.net").await.1, "200");
        assert_eq!(tunnel(port, "outside.example.org").await.1, "403");
        let seen = state(&rig.browser);
        assert_eq!((&seen["origin"], &seen["signedIn"], &seen["refused"]), (&json!(SITE), &json!(false), &json!([{ "host": "outside.example.org", "times": 1 }])));
        // The webview cannot swap the page's connection or start the other browser meanwhile.
        let epoch = rig.browser.stop_epoch().unwrap();
        assert!(rig.browser.check_target(epoch, &format!("ws://127.0.0.1:{}/devtools/page/X", rig.port)).is_err());
        assert!(rig.browser.current_target(rig.port).is_err());
        assert!(rig.browser.launch_profile(rig.root.path(), epoch, |_| panic!("started")).is_err());
        assert!(rig.start(&wish(|_| {}), || true).await.is_err(), "one at a time");
        assert!(!rig.idle());
        // The server takes the permission back: the next question ends it, with the open socket.
        rig.word.no.store(true, Ordering::SeqCst);
        let t = wish(|_| {}).target;
        assert_eq!(watch(&rig.browser, id, &t, &rig.word, &|_| false, FAST).await, "server-denied");
        assert!(rig.idle());
        let mut rest = vec![];
        let _ = tokio::time::timeout(Duration::from_secs(5), open.read_to_end(&mut rest)).await.expect("the open socket was closed");
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err() || tokio::time::timeout(Duration::from_secs(5), async { TcpStream::connect(("127.0.0.1", port)).await.unwrap().read_u8().await }).await.unwrap().is_err());
        // The ordinary browser is back: the same process, its own profile, nothing left of the other.
        assert_eq!(rig.pid(), before);
        assert_eq!(rig.profiles(), 1);
        assert!(rig.browser.launch_profile(rig.root.path(), rig.browser.stop_epoch().unwrap(), |_| panic!("started again")).unwrap().1);
        assert_eq!(rig.outcomes(), ["started"]);
    });
}

#[test]
fn nothing_opens_without_a_saved_permission_a_yes_and_a_ledger_line() {
    run(async {
        let rig = Rig::new().await;
        for bad in [
            wish(|v| v["target"]["grant"] = Value::Null), wish(|v| v["target"]["documentId"] = json!("TOP:L1")), wish(|v| v["minutes"] = json!(0)), wish(|v| v["minutes"] = json!(61)),
            wish(|v| v["target"]["origin"] = json!("http://app.example.com")), wish(|v| v["extra"] = json!(["https://*.example.net"])), wish(|v| v["extra"] = json!(vec!["https://a.example.net"; 9])),
            wish(|v| v["target"]["origin"] = json!("https://app.example.com:8443")), wish(|v| v["target"]["expiresAt"] = json!(1)),
        ] {
            assert!(rig.start(&bad, || true).await.is_err(), "{bad:?}");
        }
        assert!(rig.dialogs.lock().unwrap().is_empty(), "nobody is asked for what cannot be");
        assert_eq!(rig.start(&wish(|_| {}), || false).await, Ok(None));
        // While the dialog is open: the server's no, a revocation, Stop.
        assert!(rig.start(&wish(|_| {}), || { rig.word.no.store(true, Ordering::SeqCst); true }).await.is_err());
        assert!(rig.start(&wish(|_| {}), || true).await.is_err(), "no dialog after a no");
        rig.word.no.store(false, Ordering::SeqCst);
        assert!(rig.start(&wish(|_| {}), || { rig.revoked.store(true, Ordering::SeqCst); true }).await.is_err());
        rig.revoked.store(false, Ordering::SeqCst);
        assert!(rig.start(&wish(|_| {}), || { rig.browser.request_disconnect().unwrap(); true }).await.is_err());
        // Another permission is ended here while the dialog is open: that takes them all.
        assert!(rig.start(&wish(|_| {}), || { end_all(&rig.browser); true }).await.is_err());
        assert!(rig.idle() && rig.args.lock().unwrap().is_empty());
        // A revocation after the last look at it and before there is anything to end.
        rig.revoked_after.store(5, Ordering::SeqCst);
        assert!(rig.start(&wish(|_| {}), || true).await.is_err());
        assert_eq!(rig.revoked_after.load(Ordering::SeqCst), 0);
        assert!(rig.idle() && rig.pid().is_none() && rig.profiles() == 0 && !rig.args.lock().unwrap().is_empty());
        assert!(rig.seen.lock().unwrap().is_empty(), "the browser was never spoken to");
        rig.revoked.store(false, Ordering::SeqCst);
        rig.args.lock().unwrap().clear();
        rig.ledger.lock().unwrap().clear();
        rig.ledger_broken.store(true, Ordering::SeqCst);
        assert!(rig.start(&wish(|_| {}), || true).await.is_err());
        assert_eq!(rig.dialogs.lock().unwrap().len(), 7);
        assert!(rig.idle() && rig.args.lock().unwrap().is_empty() && rig.pid().is_none());
        assert_eq!(rig.outcomes().iter().filter(|o| o.starts_with("started")).count(), 0);
        assert!(serde_json::from_value::<Wish>(json!({ "target": target(|_| {}), "minutes": 5, "allow": true })).is_err());
    });
}

#[test]
fn stop_sign_out_a_revocation_and_a_closed_browser_each_end_it_at_once() {
    run(async {
        for how in ["stop", "sign-out", "revoke", "end", "process", "connection", "time"] {
            let rig = Rig::new().await;
            let id = rig.start(&wish(|v| if how == "time" { v["target"]["expiresAt"] = json!(browser::now_ms() + 1_500) }), || true).await.unwrap().unwrap();
            let port = rig.proxy_port();
            let (mut open, _) = tunnel(port, "app.example.com").await;
            let site = rig.pid().unwrap();
            let expected = match how {
                "stop" => { assert_eq!(rig.browser.request_disconnect().unwrap(), crate::DisconnectOutcome::Dropped); "ended" }
                "sign-out" => { rig.browser.retire_owner(); "ended" }
                "revoke" => { end_all(&rig.browser); "ended" }
                "end" => { assert!(close_if(&rig.browser, |_| true)); "ended" }
                "process" => { rig.browser.0.lock().unwrap().process.as_mut().unwrap().0.kill().unwrap(); "closed" }
                "connection" => { let flight = rig.browser.begin_dispatch().unwrap().unwrap(); rig.browser.end_dispatch(flight, false); "closed" }
                _ => "expired",
            };
            if expected == "ended" {
                assert!(rig.idle(), "{how}: before anybody looks");
            }
            let t = wish(|_| {}).target;
            assert_eq!(watch(&rig.browser, id, &t, &rig.word, &|_| false, FAST).await, expected, "{how}");
            assert!(rig.idle(), "{how}");
            let mut rest = vec![];
            let _ = tokio::time::timeout(Duration::from_secs(5), open.read_to_end(&mut rest)).await.expect(how);
            assert_ne!(rig.pid(), Some(site), "{how}");
            assert_eq!(rig.profiles(), 0, "{how}");
        }
        // A revocation saved by a second copy of the app.
        let rig = Rig::new().await;
        let id = rig.start(&wish(|_| {}), || true).await.unwrap().unwrap();
        assert_eq!(watch(&rig.browser, id, &wish(|_| {}).target, &rig.word, &|id| id == "d1", FAST).await, "revoked-local");
        assert!(rig.idle());
    });
}

#[test]
fn the_sign_in_goes_along_only_when_the_person_chose_it() {
    run(async {
        let value = format!("v{}", browser::now_ms());
        let cookies = json!([
            { "name": "host", "value": value, "domain": "app.example.com", "path": "/", "expires": -1, "session": true, "secure": true, "httpOnly": true, "sameSite": "Lax" },
            { "name": "wide", "value": "w", "domain": ".example.com", "path": "/a", "expires": 1_999_999_999.5, "session": false, "secure": false, "httpOnly": false },
            { "name": "inside", "value": "i", "domain": "app.example.com", "path": "/", "partitionKey": { "topLevelSite": "https://other.example.org" } },
        ]);
        let rig = Rig::new().await;
        assert!(rig.start(&wish(|v| v["signIn"] = json!(true)), || true).await.is_err(), "no ordinary browser to take it from");
        assert!(rig.idle());
        let ordinary = rig.ordinary(cookies).await;
        rig.start(&wish(|v| v["signIn"] = json!(true)), || true).await.unwrap().unwrap();
        assert!(rig.dialogs.lock().unwrap().last().unwrap().ends_with(crate::native_presentation::message("en", "site_signin")));
        let asked: Vec<Value> = ordinary.lock().unwrap().iter().filter(|r| r["method"] == "Network.getCookies").map(|r| r["params"].clone()).collect();
        assert_eq!(asked, [json!({ "urls": [format!("{SITE}/")] })], "the first site and no other");
        let set = rig.seen.lock().unwrap().iter().find(|r| r["method"] == "Network.setCookies").unwrap()["params"]["cookies"].clone();
        assert_eq!(set, json!([
            { "name": "wide", "value": "w", "path": "/a", "secure": false, "httpOnly": false, "domain": ".example.com", "expires": 1_999_999_999.5, "url": format!("{SITE}/") },
            { "name": "host", "value": value, "path": "/", "secure": true, "httpOnly": true, "sameSite": "Lax", "url": format!("{SITE}/") },
        ]));
        assert!(!state(&rig.browser).to_string().contains(&value) && !rig.ledger.lock().unwrap().join("\n").contains(&value));
        assert_eq!(state(&rig.browser)["signedIn"], json!(true));
        assert_eq!(rig.outcomes(), ["started-signed-in"]);
    });
}

#[test]
fn a_sign_in_stays_with_the_first_site_and_an_old_profile_is_deleted() {
    let wide = json!({ "name": "wide", "value": "w", "domain": ".example.com", "secure": true });
    for (extra, kept) in [("https://cdn.example.net", true), ("https://notexample.com", true), ("https://cdn.example.com", false), ("https://example.com", false)] {
        assert_eq!(cookie(&wide, SITE, &[extra.into()]).unwrap().get("domain").is_some(), kept, "{extra}");
    }
    let root = tempfile::tempdir().unwrap();
    let all = root.path().join("browser-profile");
    for name in ["site-a", "session-b"] {
        std::fs::create_dir_all(all.join(name).join("Default")).unwrap();
    }
    let left = || std::fs::read_dir(&all).unwrap().count();
    let now = std::time::SystemTime::now();
    sweep(root.path(), now + Duration::from_millis(MAX_GRANT_MS));
    sweep(root.path(), now - Duration::from_secs(60));
    assert_eq!(left(), 2, "it may be in use");
    sweep(root.path(), now + Duration::from_millis(2 * MAX_GRANT_MS + 60_000));
    assert!(left() == 1 && all.join("session-b").exists());
    sweep(&root.path().join("none"), now);
}

// ── a real browser ───────────────────────────────────────────────────────────

/// One HTTPS site: `/` and a service worker. Prints its port.
const SERVER: &str = r#"
import http.server, ssl, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        js = self.path.startswith("/sw.js")
        body = sys.argv[3].encode() if js else b"<!doctype html><title>site</title>"
        self.send_response(200)
        self.send_header("Content-Type", "text/javascript" if js else "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
c.load_cert_chain(sys.argv[1], sys.argv[2])
s.socket = c.wrap_socket(s.socket, server_side=True)
print(s.server_port, flush=True)
s.serve_forever()
"#;

/// Asks at its very first line, while it is installed, and when the page says so: there is no moment
/// before the proxy. `no-cors`, so that an answer of any site counts as `open`. The last way goes
/// straight to a port of this computer.
const WORKER: &str = r#"
const ask = (url) => fetch(url, { mode: "no-cors" }).then(() => "open", () => "refused");
const first = ask("https://first.example.org/");
const past = ask("https://127.0.0.1:" + new URL(location.href).searchParams.get("trap") + "/");
self.addEventListener("install", (e) => e.waitUntil(ask("https://install.example.org/")));
self.addEventListener("message", (e) => e.waitUntil(
  Promise.all([first, past, ask("https://worker.example.org/")]).then((all) => e.source.postMessage(all))));
"#;

/// Every way out that request interception does not see. `udp` and `trap` are ports of this computer
/// that listen. No clock in here: `window.ways` says which step it has reached, and each answer is what
/// the browser said. So a slow computer shows as a step that is not over, never as an answer.
const WAYS: &str = r#"((udp, trap) => {
  const out = window.ways = { step: "start" };
  const socket = (to) => new Promise((r) => { const w = new WebSocket(to); w.onopen = () => r("open"); w.onerror = () => r("refused"); });
  const steps = {
    socket: () => socket("wss://socket.example.org/"),
    local: () => socket("wss://127.0.0.1:" + trap + "/"),
    transport: async () => {
      if (typeof WebTransport === "undefined") return "none";
      const t = new WebTransport("https://127.0.0.1:" + udp + "/");
      t.closed.catch(() => {});
      return t.ready.then(() => "open", () => "refused");
    },
    register: () => navigator.serviceWorker.register("/sw.js?trap=" + trap).then(() => "yes"),
    ready: () => navigator.serviceWorker.ready.then(() => "yes"),
    worker: async () => {
      const said = new Promise((r) => navigator.serviceWorker.addEventListener("message", (e) => r(e.data)));
      navigator.serviceWorker.startMessages();
      (await navigator.serviceWorker.ready).active.postMessage("go");
      return said;
    },
    candidates: async () => {
      const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:" + udp }, { urls: "stun:udp.example.org:3478" }] });
      const found = [];
      const all = new Promise((r) => { peer.onicecandidate = (e) => { if (!e.candidate) r(); else if (e.candidate.candidate) found.push(e.candidate.candidate); }; });
      peer.createDataChannel("x");
      await peer.setLocalDescription(await peer.createOffer());
      await all;
      return found.filter((c) => / udp /i.test(c)).length;
    },
  };
  window.open("https://popup.example.org/");
  const frame = document.createElement("iframe");
  frame.src = "https://frame.example.org/";
  document.body.append(frame);
  (async () => {
    for (const [name, step] of Object.entries(steps)) {
      out.step = name;
      out[name] = await step().catch((e) => "failed: " + e);
    }
    out.step = "end";
  })();
})"#;

/// How long a browser that is only slow may take. The time decides nothing about the protection: what
/// has got out fails the test at once, and this end says that nothing was shown.
const PATIENCE: Duration = Duration::from_secs(90);

struct Kill(Child);
impl Drop for Kill {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn a_real_browser_has_no_other_way_out() {
    use std::io::BufRead;
    let Some(exe) = browser::chromium_candidates().into_iter().find(|p| p.exists()) else { return };
    let dir = tempfile::tempdir().unwrap();
    let (cert, pem) = (dir.path().join("c.pem"), dir.path().join("k.pem"));
    let made = Command::new("openssl").args(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=app.example.com", "-out"]).arg(&cert).arg("-keyout").arg(&pem)
        .stdout(Stdio::null()).stderr(Stdio::null()).status();
    if !made.is_ok_and(|s| s.success()) {
        return;
    }
    let Ok(server) = Command::new("python3").args(["-I", "-c", SERVER]).arg(&cert).arg(&pem).arg(WORKER).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else { return };
    let mut server = Kill(server);
    let mut line = String::new();
    std::io::BufReader::new(server.0.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let to: SocketAddr = format!("127.0.0.1:{}", line.trim()).parse().unwrap();
    // Beyond both waits of PATIENCE (the start, then the ways out), so that a slow browser is told by
    // its own sentence below.
    run_within(PATIENCE * 2 + Duration::from_secs(60), async {
        let mut rig = Rig::new().await;
        rig.dial = Arc::new(move |_| Box::pin(TcpStream::connect(to)));
        let udp = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let udp_port = udp.local_addr().unwrap().port();
        let trap = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let trap_port = trap.local_addr().unwrap().port();
        let spawn = |profile: &Path, args: &[String]| {
            let mut child = Command::new(&exe).args(["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", "--ignore-certificate-errors", "--disable-popup-blocking"])
                .args(args).args(browser::launch_args(profile)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
            // The app's own wait for the DevTools port is short for a busy runner: the browser is
            // handed over only once it has written the port.
            let since = std::time::Instant::now();
            let port = profile.join("DevToolsActivePort");
            while !std::fs::read_to_string(&port).is_ok_and(|text| text.contains('\n')) {
                if since.elapsed() >= PATIENCE {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("the browser did not open its DevTools port".into());
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Ok(child)
        };
        let audit = |_: &str, _: &str| Ok(());
        let host = Host { browser: &rig.browser, root: rig.root.path(), policy: BrowserPolicy::default(), resolver: public(), dial: rig.dial.clone(), spawn: &spawn, revoked: &|_| false, audit: &audit };
        start(&host, &rig.word, &wish(|_| {}), |_| async { true }).await.unwrap().unwrap();
        // The bound page first: its own site opens, another one does not.
        let mut flight = rig.browser.begin_dispatch().unwrap().unwrap();
        assert_eq!(flight.conn.navigate(&format!("{SITE}/")).await.unwrap(), format!("{SITE}/"));
        assert_eq!(flight.conn.eval("document.title").await.unwrap(), json!("site"));
        // An idle connection would hold the page's requests back.
        rig.browser.end_dispatch(flight, false);
        // Then a second connection without request interception: only the proxy stands in the way.
        let profile = rig.browser.0.lock().unwrap().profile.as_ref().unwrap().path().to_owned();
        let port = browser::wait_devtools_port(&profile, PATIENCE).await.unwrap();
        let mut raw = CdpConnection::connect(&browser::discover_ws_endpoint(port).await.unwrap()).await.unwrap();
        raw.eval(&format!("{WAYS}({udp_port}, {trap_port})")).await.unwrap();
        let hosts = ["popup.example.org", "frame.example.org", "socket.example.org", "first.example.org", "install.example.org", "worker.example.org"];
        let since = std::time::Instant::now();
        let mut packet = [0u8; 1500];
        let out = loop {
            let out = raw.eval("JSON.stringify(window.ways)").await;
            // Looked at each time after the page, whatever step it has reached and also when it does not answer.
            assert!(tokio::time::timeout(Duration::from_millis(100), udp.recv_from(&mut packet)).await.is_err(), "a packet went out past the proxy");
            assert!(tokio::time::timeout(Duration::from_millis(100), trap.accept()).await.is_err(), "a connection went out past the proxy");
            let out = out.unwrap();
            let out: Value = serde_json::from_str(out.as_str().unwrap_or_default()).unwrap_or(out);
            assert!(!out.to_string().contains("\"open\""), "a way out was open: {out}");
            let refused = state(&rig.browser)["refused"].to_string();
            let missing: Vec<&str> = hosts.into_iter().filter(|h| !refused.contains(h)).collect();
            if out["step"] == json!("end") && missing.is_empty() {
                break out;
            }
            assert!(since.elapsed() < PATIENCE, "not shown, nothing got out: the browser stands at {out}, the proxy was not asked for {missing:?}");
        };
        let no = json!("refused");
        assert_eq!((&out["socket"], &out["local"], &out["worker"], &out["candidates"]), (&no, &no, &json!(["refused", "refused", "refused"]), &json!(0)), "{out}");
        assert!(out["transport"] == no || out["transport"] == json!("none"), "{out}");
        assert!(rig.browser.request_disconnect().is_ok() && rig.idle());
    });
}
