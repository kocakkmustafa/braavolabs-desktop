//! The real browser session state, a real `CdpConnection` and a scripted DevTools socket on
//! loopback; a real folder for revocations. No app handle, no browser, no network.
use super::*;
use futures_util::{SinkExt, StreamExt};
use std::{path::Path, sync::{Arc, Mutex}, time::Duration};
use tokio_tungstenite::tungstenite::Message;

const NOW: u64 = 1_766_361_600_000;
const ORIGIN: &str = "https://app.example.com";

fn target(edit: impl Fn(&mut Value)) -> Target {
    let mut v = json!({
        "decisionId": "d1", "tenantId": "t1", "userId": "u1", "companyId": "c1", "agentId": "a1", "runId": "r1", "planVersion": 1,
        "role": "MEMBER", "authorizationRevision": "role1", "policyRevision": "42", "actionHash": format!("v1:{}", "a".repeat(64)),
        "toolName": "browser.read", "origin": ORIGIN, "expiresAt": NOW + 60_000, "what": "dom", "documentId": "TOP:L1",
    });
    edit(&mut v);
    serde_json::from_value(v).unwrap()
}

fn actor(decision: &str) -> Actor {
    Actor { tenant_id: "t1".into(), user_id: "u1".into(), decision_id: decision.into() }
}

/// What the scripted page is; `frames` are the answers to `Page.getFrameTree`, the last one repeats.
#[derive(Clone)]
struct Page {
    href: String,
    frames: Vec<Value>,
    value: Value,
    silent_on: Option<&'static str>,
    error_on: Option<&'static str>,
}

fn frame(loader: &str, url: &str) -> Value {
    json!({ "id": "TOP", "loaderId": loader, "url": url })
}

impl Default for Page {
    fn default() -> Self {
        let href = format!("{ORIGIN}/a?b=1");
        Page { frames: vec![frame("L1", &href)], href, value: json!("<html>secret-body</html>"), silent_on: None, error_on: None }
    }
}

struct Rig {
    browser: BrowserHostState,
    seen: Arc<Mutex<Vec<Value>>>,
    ledger: Mutex<Vec<String>>,
    /// Outcomes the ledger refuses to save.
    broken: Mutex<Vec<&'static str>>,
    clock: Mutex<u64>,
    dir: tempfile::TempDir,
}

struct Check<'a>(&'a (dyn Fn() -> bool + Sync));
impl ServerCheck for Check<'_> {
    async fn allowed(&self, _: &Target, _: Use) -> bool {
        (self.0)()
    }
}

impl Rig {
    async fn new(page: Page) -> Rig {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/devtools/page/x", listener.local_addr().unwrap());
        let seen: Arc<Mutex<Vec<Value>>> = Default::default();
        let log = seen.clone();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let mut looks = 0;
            while let Some(Ok(Message::Text(t))) = ws.next().await {
                let req: Value = serde_json::from_str(&t).unwrap();
                log.lock().unwrap().push(req.clone());
                let method = req["method"].as_str().unwrap();
                if page.silent_on == Some(method) && req["params"].get("contextId").is_some() {
                    continue;
                }
                let result = match method {
                    "Page.getFrameTree" => {
                        looks += 1;
                        json!({ "frameTree": { "frame": page.frames[(looks - 1).min(page.frames.len() - 1)], "childFrames": [] } })
                    }
                    "Page.createIsolatedWorld" => json!({ "executionContextId": 7 }),
                    "Runtime.evaluate" if req["params"]["expression"] == "location.href" => json!({ "result": { "value": page.href } }),
                    "Runtime.evaluate" => json!({ "result": { "value": page.value } }),
                    _ => json!({}),
                };
                let reply = if page.error_on == Some(method) { json!({ "id": req["id"], "error": { "message": "gone" } }) } else { json!({ "id": req["id"], "result": result }) };
                let _ = ws.send(Message::Text(reply.to_string().into())).await;
            }
        });
        let resolver: browser::SharedResolver = Arc::new(|_| Box::pin(async { Ok(vec!["93.184.216.34".parse().unwrap()]) }));
        let conn = CdpConnection::connect_guarded_with(&url, browser::BrowserPolicy::default(), resolver).await.unwrap();
        let browser = BrowserHostState::default();
        browser.0.lock().unwrap().conn = Some(conn);
        seen.lock().unwrap().clear();
        Rig { browser, seen, ledger: Default::default(), broken: Default::default(), clock: Mutex::new(NOW), dir: tempfile::tempdir().unwrap() }
    }

    fn store(&self) -> Revocations {
        Revocations(self.dir.path().join("site-revocations"))
    }

    async fn read(&self, check: &(dyn Fn() -> bool + Sync), target: &Target) -> Result<String, String> {
        self.used(Check(check), target, Use::Read).await.map(Option::unwrap)
    }

    async fn look(&self, check: &(dyn Fn() -> bool + Sync), target: &Target) -> Result<Option<String>, String> {
        self.used(Check(check), target, Use::Look).await
    }

    async fn used<C: ServerCheck>(&self, check: C, target: &Target, how: Use) -> Result<Option<String>, String> {
        let audit = |outcome: &str, summary: &str| {
            if self.broken.lock().unwrap().contains(&outcome) {
                return Err("disk full".to_string());
            }
            self.ledger.lock().unwrap().push(format!("{outcome} {summary}"));
            Ok(())
        };
        let now = || *self.clock.lock().unwrap();
        let deps = Deps { browser: &self.browser, revocations: &self.store(), check, audit: &audit, now: &now };
        match how {
            Use::Read => read_page(&deps, target).await.map(Some),
            Use::Look => look(&deps, target).await,
        }
    }

    fn outcomes(&self) -> Vec<String> {
        self.ledger.lock().unwrap().iter().map(|l| l.split(' ').next().unwrap().to_string()).collect()
    }
    fn untouched(&self) -> bool {
        self.seen.lock().unwrap().is_empty()
    }
    fn page_script_ran(&self) -> bool {
        self.seen.lock().unwrap().iter().any(|r| r["params"].get("contextId").is_some())
    }
    fn connected(&self) -> bool {
        self.browser.0.lock().unwrap().conn.is_some()
    }
}

fn run<F: std::future::Future<Output = ()>>(f: F) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async { tokio::time::timeout(Duration::from_secs(20), f).await.expect("test timed out") });
}

#[test]
fn a_permitted_read_returns_the_pinned_document_and_audits_without_content() {
    run(async {
        let rig = Rig::new(Page::default()).await;
        assert_eq!(rig.read(&|| true, &target(|_| {})).await.unwrap(), "<html>secret-body</html>");
        assert_eq!(rig.outcomes(), ["started", "read"]);
        let ledger = rig.ledger.lock().unwrap().join("\n");
        assert!(ledger.contains(ORIGIN) && !ledger.contains("secret") && !ledger.contains("b=1"), "{ledger}");
        // The ledger's own masking leaves the line readable.
        assert_eq!(crate::redact(&ledger), ledger);
        let seen = rig.seen.lock().unwrap();
        let script = seen.iter().find(|r| r["params"].get("contextId").is_some()).unwrap();
        assert_eq!(script["params"]["contextId"], 7);
        assert_eq!(seen.iter().find(|r| r["method"] == "Page.createIsolatedWorld").unwrap()["params"]["frameId"], "TOP");
        drop(seen);
        assert!(rig.connected());
    });
}

#[test]
fn a_revocation_survives_a_restart_and_is_checked_before_the_server_and_the_page() {
    run(async {
        let rig = Rig::new(Page::default()).await;
        rig.store().add(&actor("d1")).unwrap();
        // Only the file is left, as in a new process.
        REVOKED.lock().unwrap().retain(|p| !p.starts_with(rig.dir.path()));
        let asked = Mutex::new(false);
        let check = || { *asked.lock().unwrap() = true; true };
        assert!(rig.read(&check, &target(|_| {})).await.is_err());
        // Another tenant or user in the request is no way around it.
        assert!(rig.read(&check, &target(|v| { v["tenantId"] = json!("t2"); v["userId"] = json!("u2"); })).await.is_err());
        assert!(!*asked.lock().unwrap() && rig.untouched());
        assert_eq!(rig.outcomes(), ["revoked-local", "revoked-local"]);
        assert!(rig.read(&|| true, &target(|v| v["decisionId"] = json!("d2"))).await.is_ok());
    });
}

#[test]
fn a_revocation_during_the_server_check_or_the_read_wins() {
    run(async {
        let rig = Rig::new(Page::default()).await;
        assert!(rig.read(&|| { rig.store().add(&actor("d1")).unwrap(); true }, &target(|_| {})).await.is_err());
        assert!(rig.untouched());

        let rig = Rig::new(Page { silent_on: Some("Runtime.evaluate"), ..Page::default() }).await;
        let permission = target(|_| {});
        let reading = rig.read(&|| true, &permission);
        let stopping = async {
            while !rig.page_script_ran() { tokio::time::sleep(Duration::from_millis(5)).await; }
            rig.store().add(&actor("d1")).unwrap();
            rig.browser.request_disconnect().unwrap();
        };
        let (out, ()) = futures_util::future::join(reading, stopping).await;
        assert!(out.is_err());
        assert_eq!(rig.outcomes(), ["started", "revoked-local"]);
        assert!(!rig.connected());
    });
}

#[test]
fn stop_ends_a_read_that_never_answers() {
    run(async {
        let rig = Rig::new(Page { silent_on: Some("Runtime.evaluate"), ..Page::default() }).await;
        let permission = target(|_| {});
        let stopping = async {
            while !rig.page_script_ran() { tokio::time::sleep(Duration::from_millis(5)).await; }
            rig.browser.request_disconnect().unwrap();
        };
        let (out, ()) = futures_util::future::join(rig.read(&|| true, &permission), stopping).await;
        assert!(out.is_err() && !rig.connected());
        assert_eq!(rig.outcomes(), ["started", "stopped"]);
    });
}

#[test]
fn stop_during_the_server_check_ends_the_read_even_after_a_reconnect() {
    run(async {
        let rig = Rig::new(Page::default()).await;
        let check = || {
            let conn = rig.browser.0.lock().unwrap().conn.take();
            rig.browser.request_disconnect().unwrap();
            rig.browser.0.lock().unwrap().conn = conn;
            true
        };
        assert!(rig.read(&check, &target(|_| {})).await.is_err());
        assert!(rig.untouched() && rig.connected());
        assert_eq!(rig.outcomes(), ["stopped"]);
    });
}

#[test]
fn a_document_that_changes_while_the_script_runs_is_refused() {
    let home = format!("{ORIGIN}/a");
    run(async {
        let rig = Rig::new(Page { frames: vec![frame("L1", &home), frame("L1", &home), frame("L2", &home)], ..Page::default() }).await;
        assert!(rig.read(&|| true, &target(|_| {})).await.is_err());
        assert!(rig.page_script_ran() && rig.connected());
        assert_eq!(rig.outcomes(), ["started", "failed"]);
    });
}

#[test]
fn a_server_no_and_an_expired_permission_never_touch_the_page() {
    run(async {
        let rig = Rig::new(Page::default()).await;
        assert!(rig.read(&|| false, &target(|_| {})).await.is_err());
        assert!(rig.read(&|| true, &target(|v| v["expiresAt"] = json!(NOW))).await.is_err());
        assert!(rig.read(&|| { *rig.clock.lock().unwrap() = NOW + 60_000; true }, &target(|_| {})).await.is_err());
        *rig.clock.lock().unwrap() = 0;
        assert!(rig.read(&|| true, &target(|_| {})).await.is_err());
        assert!(rig.untouched());
        assert_eq!(rig.outcomes(), ["server-denied", "expired", "expired", "expired"]);
        // An ordinary build has the commands off.
        if option_env!("BRAAVO_SITE_READ").is_none() {
            const { assert!(!ENABLED || option_env!("BRAAVO_SITE_READ").is_some()) };
        }
    });
}

#[test]
fn no_ledger_line_means_no_read_and_no_value() {
    run(async {
        let rig = Rig::new(Page::default()).await;
        *rig.broken.lock().unwrap() = vec!["started"];
        assert!(rig.read(&|| true, &target(|_| {})).await.is_err());
        assert!(rig.untouched());
        *rig.broken.lock().unwrap() = vec!["read"];
        assert!(rig.read(&|| true, &target(|_| {})).await.is_err());
    });
}

#[test]
fn child_frames_other_origins_and_other_documents_are_refused_before_the_script() {
    let home = format!("{ORIGIN}/a");
    let mut child = frame("L1", &home);
    child["parentId"] = json!("OUTER");
    let mut error_page = frame("L1", &home);
    error_page["unreachableUrl"] = json!(home);
    let cases = [
        vec![child],
        vec![error_page],
        vec![frame("L1", "https://evil.example.com/")],
        vec![frame("L1", "https://app.example.com:8443/")],
        vec![frame("L1", "http://app.example.com/")],
        vec![frame("L1", "https://user@app.example.com/")],
        vec![frame("L1", "about:blank")],
        vec![frame("L2", &home)],                      // the same address, loaded again
        vec![frame("L1", &home), frame("L2", &home)],  // a new document while the script world is made
        vec![frame("L1", &home), frame("L1", "https://evil.example.com/")],
        vec![json!({})],
    ];
    for frames in cases {
        run(async {
            let rig = Rig::new(Page { frames: frames.clone(), ..Page::default() }).await;
            assert!(rig.read(&|| true, &target(|_| {})).await.is_err(), "{frames:?}");
            assert!(!rig.page_script_ran(), "{frames:?}");
            assert_eq!(rig.outcomes(), ["started", "failed"]);
            assert!(rig.connected(), "a refusal keeps the user's session");
        });
    }
}

#[test]
fn page_answers_that_are_not_the_wanted_text_are_refused() {
    let gone = Page { error_on: Some("Page.createIsolatedWorld"), ..Page::default() };
    let pages = [Page { value: Value::Null, ..Page::default() }, Page { value: json!({ "a": 1 }), ..Page::default() }, gone];
    for page in pages {
        run(async {
            let rig = Rig::new(page.clone()).await;
            assert!(rig.read(&|| true, &target(|_| {})).await.is_err());
            assert!(rig.connected());
        });
    }
    run(async {
        let rig = Rig::new(Page { value: json!("https://evil.example.com/"), ..Page::default() }).await;
        assert!(rig.read(&|| true, &target(|v| v["what"] = json!("url"))).await.is_err());
        let rig = Rig::new(Page { value: json!("https://app.example.com/a?b=1"), ..Page::default() }).await;
        assert_eq!(rig.read(&|| true, &target(|v| v["what"] = json!("url"))).await.unwrap(), "https://app.example.com/a?b=1");
    });
}

#[test]
fn the_users_address_policy_still_applies() {
    run(async {
        let rig = Rig::new(Page { href: "https://paypal.com/".into(), ..Page::default() }).await;
        assert!(rig.read(&|| true, &target(|_| {})).await.is_err());
        assert!(!rig.page_script_ran());
    });
}

#[test]
fn the_document_id_is_given_only_for_the_wanted_origin() {
    run(async {
        let rig = Rig::new(Page::default()).await;
        assert_eq!(on_page(&rig.browser, Step::Document(ORIGIN)).await, (Ok(Some("TOP:L1".into())), 0));
        assert_eq!(on_page(&rig.browser, Step::Document("https://example.com")).await, (Ok(None), 0));
        rig.browser.request_disconnect().unwrap();
        assert_eq!(on_page(&rig.browser, Step::Document(ORIGIN)).await, (Ok(None), 0));
    });
}

#[test]
fn the_document_id_needs_the_permission_and_leaves_a_ledger_line() {
    let place = |v: &mut Value| v["documentId"] = Value::Null;
    run(async {
        let rig = Rig::new(Page::default()).await;
        assert!(rig.look(&|| false, &target(place)).await.is_err());
        assert!(rig.look(&|| true, &target(|_| {})).await.is_err(), "a target that already names a document");
        rig.store().add(&actor("d2")).unwrap();
        assert!(rig.look(&|| true, &target(|v| { place(v); v["decisionId"] = json!("d2"); })).await.is_err());
        assert!(rig.untouched());
        assert_eq!(rig.outcomes(), ["server-denied", "revoked-local"]);
        assert_eq!(rig.look(&|| true, &target(place)).await, Ok(Some("TOP:L1".into())));
        assert_eq!(rig.look(&|| true, &target(|v| { place(v); v["origin"] = json!("https://example.com"); })).await, Ok(None));
        assert_eq!(rig.outcomes()[2..], ["look", "looked", "look", "looked"]);
        *rig.broken.lock().unwrap() = vec!["look"];
        rig.seen.lock().unwrap().clear();
        assert!(rig.look(&|| true, &target(place)).await.is_err() && rig.untouched());
    });
}

#[test]
fn a_malformed_target_is_refused_and_unknown_fields_do_not_parse() {
    run(async {
        let rig = Rig::new(Page::default()).await;
        let edits: [(&str, Value); 11] = [
            ("documentId", Value::Null), ("grant", json!({ "baseline": "a b", "restriction": "ask", "mode": "ask", "costMicros": 0, "thresholdMicros": 0 })),
            ("decisionId", json!("../x")), ("documentId", json!("")), ("planVersion", json!(0)), ("role", json!("GUEST")), ("actionHash", json!("v1:A")),
            ("toolName", json!("browser.eval")), ("origin", json!("https://app.example.com/")), ("origin", json!("http://app.example.com")), ("origin", json!("https://*.example.com")),
        ];
        for (key, value) in edits {
            assert!(rig.read(&|| true, &target(|v| v[key] = value.clone())).await.is_err(), "{key} {value}");
        }
        assert!(rig.untouched() && rig.outcomes().is_empty());
    });
    let report = |v: Value| serde_json::from_value::<Report>(v);
    assert!(report(json!({ "decisionId": "d", "outcome": "read", "note": "page text" })).is_err());
    assert!(report(json!({ "decisionId": "d", "outcome": "page text" })).is_err());
    assert!(report(json!({ "decisionId": "d", "outcome": "read", "origin": "https://a.example/page text" })).unwrap().line().is_none());
    let (outcome, line) = report(json!({ "decisionId": "d", "outcome": "server-denied", "origin": ORIGIN, "what": "url" })).unwrap().line().unwrap();
    assert_eq!(outcome, "server-denied");
    assert!(line.starts_with("address of https://app.example.com"), "{line}");
}

// ── the store itself ─────────────────────────────────────────────────────────

fn store(dir: &Path) -> Revocations {
    Revocations(dir.join("site-revocations"))
}

#[test]
fn revocations_are_kept_per_decision_and_listed_per_user() {
    let dir = tempfile::tempdir().unwrap();
    assert!(!store(dir.path()).has("d1"));
    assert_eq!(store(dir.path()).list("t1", "u1").unwrap(), Vec::<String>::new());
    store(dir.path()).add(&actor("d1")).unwrap();
    store(dir.path()).add(&actor("d1")).unwrap();
    store(dir.path()).add(&actor("D1")).unwrap();
    store(dir.path()).add(&Actor { user_id: "u2".into(), ..actor("d9") }).unwrap();
    // Only the files count from here, as in a new process.
    REVOKED.lock().unwrap().retain(|p| !p.starts_with(dir.path()));
    let after_restart = store(dir.path());
    assert!(after_restart.has("d1") && after_restart.has("D1") && after_restart.has("d9") && !after_restart.has("d2"));
    assert_eq!(after_restart.list("t1", "u1").unwrap(), ["D1", "d1"]);
    assert_eq!(after_restart.list("t2", "u1").unwrap(), Vec::<String>::new());
    assert!(store(dir.path()).add(&actor("a/b")).is_err());
    // No temporary file is left behind.
    assert_eq!(fs::read_dir(dir.path().join("site-revocations")).unwrap().count(), 3);
}

#[test]
fn a_damaged_entry_still_counts_as_revoked() {
    let dir = tempfile::tempdir().unwrap();
    let s = store(dir.path());
    s.add(&actor("d1")).unwrap();
    REVOKED.lock().unwrap().retain(|p| !p.starts_with(dir.path()));
    fs::write(s.0.join(digest("d1")), b"{").unwrap();
    assert!(s.has("d1"));
    assert_eq!(s.list("t1", "u1").unwrap(), Vec::<String>::new());
    s.add(&actor("d1")).unwrap();
}

#[test]
fn a_store_that_cannot_be_read_refuses_everything() {
    let dir = tempfile::tempdir().unwrap();
    let s = store(dir.path());
    fs::write(&s.0, b"not a folder").unwrap();
    assert!(s.has("anything") && s.add(&actor("d1")).is_err() && s.list("t1", "u1").is_err());
    // What could not be saved still holds until the app ends.
    fs::remove_file(&s.0).unwrap();
    assert!(store(dir.path()).has("d1") && !store(dir.path()).has("d2"));
}

#[cfg(unix)]
#[test]
fn a_link_in_place_of_the_folder_or_an_entry_does_not_lift_a_revocation() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let s = store(dir.path());
    symlink(dir.path().join("nowhere"), &s.0).unwrap();
    assert!(s.has("d1") && s.add(&actor("d1")).is_err() && s.list("t1", "u1").is_err());
    REVOKED.lock().unwrap().retain(|p| !p.starts_with(dir.path()));
    fs::remove_file(&s.0).unwrap();
    fs::create_dir(&s.0).unwrap();
    symlink("nowhere", s.0.join(digest("d1"))).unwrap();
    assert!(s.has("d1"));
}

#[test]
fn a_ledger_line_that_cannot_be_written_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let entry = crate::build_audit_entry(1, 1, "site.read", "-", "started", "x", "");
    let log = dir.path().join("audit.log");
    crate::audit_write_line(&log, &entry).unwrap();
    crate::audit_write_line(&log, &entry).unwrap();
    assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 2);
    assert!(crate::audit_write_line(dir.path(), &entry).is_err());
    // A line cut short by a full disk must not swallow the next one.
    fs::write(&log, b"{\"seq\":9,\"summary\":\"\xc2").unwrap();
    crate::audit_write_line(&log, &entry).unwrap();
    assert_eq!(crate::max_seq_in_log(&crate::read_ledger(&log).unwrap()), 1);
}

mod live;
pub(crate) use live::whole_path;
