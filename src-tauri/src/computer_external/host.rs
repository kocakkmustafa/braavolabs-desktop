//! The macOS side of computer_external.rs: who may ask, the socket, and the requests open now.

use crate::computer::ExternalSource;
use crate::computer_executor::Chosen;
use futures_util::future::{select, Either};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{oneshot, Semaphore};

/// The longest request line. The longest text the native dialog can show whole is far below.
const LINE_MAX: u64 = 64 * 1024;
const LINE_WAIT: Duration = Duration::from_secs(5);
const ANSWER_WAIT: Duration = Duration::from_secs(20);
/// As long as a control session: nothing can still be allowed after that.
const CALL_MAX: Duration = Duration::from_secs(crate::computer::SESSION_MAX_SECS);
const WRONG_TOKEN_PAUSE: Duration = Duration::from_secs(1);
/// The switch of this build. A page cannot set it: without it no key is made and no socket is opened,
/// whatever the page asks for.
const SWITCH: Option<&str> = option_env!("BRAAVO_BIL11_EXTERNAL");
const SWITCHED_OFF: &str = "external computer control is off in this build";
/// Programs whose key is good, at one time.
const CONNECTIONS: usize = 4;
/// Connections that have not shown a good key yet. A newer one takes the place of the oldest.
const STRANGERS: usize = 16;
const SOURCES: usize = 16;
/// Requests one program may send in a minute. The page reads the host again for each of them.
const PER_MINUTE: usize = 30;

/// One program the user let ask. The token itself is never stored.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    id: String,
    kind: String,
    label: String,
    token_sha256: String,
}

impl Record {
    fn source(&self) -> Option<ExternalSource> {
        source(&self.kind, &self.label)
    }
}

/// What the pane shows of it.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct SourceView {
    pub id: String,
    pub kind: String,
    pub label: String,
}

/// Shown once, right after it was made.
#[derive(Serialize)]
pub struct Added {
    pub source: SourceView,
    pub token: String,
    pub socket: String,
}

fn source(kind: &str, label: &str) -> Option<ExternalSource> {
    serde_json::from_value::<ExternalSource>(json!({ "kind": kind, "label": label })).ok().filter(ExternalSource::valid)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn random(bytes: usize) -> Result<String, String> {
    use ring::rand::SecureRandom;
    let mut out = vec![0u8; bytes];
    ring::rand::SystemRandom::new().fill(&mut out).map_err(|_| "no random numbers")?;
    Ok(hex(&out))
}

fn digest(token: &str) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, token.as_bytes()).as_ref())
}

/// Beside computer.json, the other setting of this feature.
pub fn sources_file(home: &Path) -> PathBuf {
    home.join(".braavo").join("computer-sources.json")
}

/// Missing reads as empty. Unreadable is an error: saving over it would drop somebody's access.
fn read(file: &Path) -> Result<Vec<Record>, String> {
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err("the list of outside programs cannot be read".into()),
    };
    let all: Vec<Record> = serde_json::from_str(&text).map_err(|_| "the list of outside programs cannot be read")?;
    Ok(all)
}

fn write(file: &Path, all: &[Record]) -> Result<(), String> {
    let failed = |_| "the list of outside programs cannot be saved".to_string();
    let dir = file.parent().ok_or("no home folder")?;
    std::fs::create_dir_all(dir).map_err(failed)?;
    // 0600 from its first byte, and never half a list.
    let mut next = tempfile::NamedTempFile::new_in(dir).map_err(failed)?;
    next.write_all(serde_json::to_string(all).map_err(|e| e.to_string())?.as_bytes()).map_err(failed)?;
    next.as_file().sync_all().map_err(failed)?;
    next.persist(file).map_err(|e| failed(e.error))?;
    Ok(())
}

struct Call {
    source: String,
    who: ExternalSource,
    answer: oneshot::Sender<Value>,
    /// It wants something done; `session` only asks which session is live.
    asks: bool,
    /// Something may have been sent for it.
    begun: Arc<AtomicBool>,
    /// The run and the step it named, when it asked for a step.
    names: Option<(String, String)>,
    /// What the user let go to the phone for this request.
    passed: Option<Passed>,
}

/// One yes on this Mac, used up by the first try.
enum Passed {
    /// Exactly the step the question showed.
    Step(Chosen),
    /// The click that follows the look the question showed: its run and its app.
    Click(String, String),
}
impl Passed {
    fn covers(&self, step: &Chosen) -> bool {
        match self {
            Self::Step(shown) => shown == step,
            Self::Click(run, app) => step.op == "click" && step.run_id == *run && step.app == *app,
        }
    }
}

/// Hands an event to the main window. False when there is none.
type Emit = Arc<dyn Fn(&str, Value) -> bool + Send + Sync>;

struct Shared {
    /// [`SWITCH`] is `1`; only a test sets it by hand.
    on: bool,
    calls: Mutex<HashMap<String, Call>>,
    /// One writer of the list at a time.
    list: Mutex<()>,
    server: Mutex<Option<Server>>,
    /// When each program asked during the last minute.
    recent: Mutex<HashMap<String, Vec<Instant>>>,
    /// Who has not shown a good key yet, oldest first. Dropping the sender closes that connection.
    strangers: Mutex<VecDeque<(u64, oneshot::Sender<()>)>>,
    arrivals: AtomicU64,
    places: Arc<Semaphore>,
}

/// The place of a connection among the strangers, given back when it ends in any way.
struct Seat<'a>(&'a Shared, u64);
impl Drop for Seat<'_> {
    fn drop(&mut self) {
        hold(&self.0.strangers).retain(|(n, _)| *n != self.1);
    }
}

struct Server {
    task: tokio::task::JoinHandle<()>,
    socket: PathBuf,
}

#[derive(Clone)]
pub struct ExternalState(Arc<Shared>);

impl Default for ExternalState {
    fn default() -> Self {
        Self::switched(SWITCH == Some("1"))
    }
}

fn hold<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(|e| e.into_inner())
}

fn refusal(code: &str, reason: &str) -> Value {
    json!({ "ok": false, "requestId": null, "code": code, "reason": reason })
}

/// A request whose key is good.
struct Known {
    record: Record,
    who: ExternalSource,
    request: serde_json::Map<String, Value>,
}

impl ExternalState {
    fn switched(on: bool) -> Self {
        Self(Arc::new(Shared {
            on,
            calls: Mutex::default(),
            list: Mutex::default(),
            server: Mutex::default(),
            recent: Mutex::default(),
            strangers: Mutex::default(),
            arrivals: AtomicU64::new(0),
            places: Arc::new(Semaphore::new(CONNECTIONS)),
        }))
    }
    fn allowed(&self) -> Result<(), String> {
        self.0.on.then_some(()).ok_or_else(|| SWITCHED_OFF.to_string())
    }

    pub fn list(&self, file: &Path) -> Result<Vec<SourceView>, String> {
        Ok(read(file)?.into_iter().map(|r| SourceView { id: r.id, kind: r.kind, label: r.label }).collect())
    }

    pub fn add(&self, file: &Path, home: &Path, kind: &str, label: &str) -> Result<Added, String> {
        self.allowed()?;
        let _one = hold(&self.0.list);
        source(kind, label).ok_or("invalid name")?;
        let mut all = read(file)?;
        if all.len() >= SOURCES {
            return Err("too many outside programs".into());
        }
        // Two programs with one name could not be told apart in the dialog or the log.
        if all.iter().any(|r| r.kind == kind && r.label.eq_ignore_ascii_case(label)) {
            return Err("name in use".into());
        }
        let token = format!("bvx_{}", random(32)?);
        let record = Record { id: random(8)?, kind: kind.into(), label: label.into(), token_sha256: digest(&token) };
        let source = SourceView { id: record.id.clone(), kind: record.kind.clone(), label: record.label.clone() };
        all.push(record);
        write(file, &all)?;
        Ok(Added { source, token, socket: socket(home).to_string_lossy().into_owned() })
    }

    /// Its token stops working, and what it is asking for right now is over.
    pub fn remove(&self, file: &Path, id: &str) -> Result<(), String> {
        let _one = hold(&self.0.list);
        let mut all = read(file)?;
        let before = all.len();
        all.retain(|r| r.id != id);
        if all.len() != before {
            write(file, &all)?;
        }
        hold(&self.0.calls).retain(|_, call| call.source != id);
        hold(&self.0.recent).remove(id);
        Ok(())
    }

    /// The one request to act that this source has open right now. The gate and the dispatch ask, so
    /// the webview cannot make a source up, and an approval ends with the request it was given for.
    pub fn open(&self, who: &ExternalSource) -> Option<String> {
        hold(&self.0.calls).iter().find(|(_, call)| call.asks && call.who == *who).map(|(id, _)| id.clone())
    }
    pub fn is_open(&self, call: &str) -> bool {
        hold(&self.0.calls).contains_key(call)
    }
    /// Right before something is sent for this request. False: it is over, so nothing may be sent.
    pub fn begin(&self, call: &str) -> bool {
        hold(&self.0.calls).get(call).map(|call| call.begun.store(true, SeqCst)).is_some()
    }
    /// Before the question on this Mac: the request named exactly this step. An earlier yes ends here.
    pub fn asks_for(&self, call: &str, step: &Chosen) -> bool {
        hold(&self.0.calls).get_mut(call).is_some_and(|call| {
            call.passed = None;
            call.names.as_ref().is_some_and(|(run, id)| *run == step.run_id && *id == step.step_id)
        })
    }
    /// The user said on this Mac that this step may go to the phone. False: the request is over.
    pub fn pass(&self, call: &str, step: &Chosen) -> bool {
        hold(&self.0.calls).get_mut(call).map(|call| call.passed = Some(Passed::Step(step.clone()))).is_some()
    }
    /// Uses the yes up, also when it was for something else. After a look one click of its run is left.
    pub fn take_pass(&self, call: &str, step: &Chosen) -> bool {
        hold(&self.0.calls).get_mut(call).is_some_and(|call| {
            let ok = call.passed.take().is_some_and(|passed| passed.covers(step));
            if ok && step.op == "look" {
                call.passed = Some(Passed::Click(step.run_id.clone(), step.app.clone()));
            }
            ok
        })
    }
    /// A program asks for a step of this run right now, so the page may not call it the user's own.
    pub fn names_run(&self, run: &str) -> bool {
        hold(&self.0.calls).values().any(|call| call.names.as_ref().is_some_and(|(r, _)| r == run))
    }
    /// One more request of this program, unless it has asked too often.
    fn may_ask(&self, source: &str) -> bool {
        let mut recent = hold(&self.0.recent);
        let times = recent.entry(source.to_string()).or_default();
        times.retain(|t| t.elapsed() < Duration::from_secs(60));
        let ok = times.len() < PER_MINUTE;
        if ok {
            times.push(Instant::now());
        }
        ok
    }

    /// Who got the answer; None when the caller is gone.
    pub fn answer(&self, call: &str, outcome: Value) -> Option<ExternalSource> {
        let call = hold(&self.0.calls).remove(call)?;
        call.answer.send(outcome).is_ok().then_some(call.who)
    }

    /// Needs a tokio runtime around it.
    pub fn listen(&self, file: PathBuf, home: &Path, emit: Emit) -> Result<(), String> {
        self.allowed()?;
        let mut server = hold(&self.0.server);
        if server.as_ref().is_some_and(|s| !s.task.is_finished()) {
            // The page was loaded again: nobody can answer what the old one was asked.
            hold(&self.0.calls).clear();
            return Ok(());
        }
        let socket = socket(home);
        let listener = bind(&socket)?;
        let state = self.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                };
                let (state, file, emit) = (state.clone(), file.clone(), emit.clone());
                tokio::spawn(async move {
                    let mut stream = stream;
                    let _ = state.serve(&mut stream, &file, &emit).await;
                });
            }
        });
        *server = Some(Server { task, socket });
        Ok(())
    }

    /// Nothing new comes in, and what is open is over.
    pub fn close(&self) {
        if let Some(server) = hold(&self.0.server).take() {
            server.task.abort();
            let _ = std::fs::remove_file(&server.socket);
        }
        hold(&self.0.calls).clear();
    }

    async fn serve(&self, stream: &mut UnixStream, file: &Path, emit: &Emit) -> std::io::Result<()> {
        // The folder keeps other users out already.
        if stream.peer_cred()?.uid() != unsafe { libc::geteuid() } {
            return Ok(());
        }
        let (read_half, mut write_half) = stream.split();
        let mut reader = BufReader::new(read_half);
        let heard = {
            let (_seat, pushed_out) = self.sit();
            match select(Box::pin(self.hear(&mut reader, file)), pushed_out).await {
                Either::Left((heard, _)) => heard,
                Either::Right(_) => return Ok(()),
            }
        };
        let mut _place = None;
        let answer = match heard {
            Err(refused) => Some(refused),
            Ok(known) => match self.0.places.clone().try_acquire_owned() {
                Err(_) => Some(refusal("busy", "too many programs are asking")),
                Ok(place) => {
                    _place = Some(place);
                    self.ask(known, &mut reader, file, emit).await
                }
            },
        };
        let Some(answer) = answer else { return Ok(()) }; // nobody is there any more
        let mut text = serde_json::to_vec(&answer)?;
        text.push(b'\n');
        tokio::time::timeout(ANSWER_WAIT, write_half.write_all(&text)).await??;
        Ok(())
    }

    /// A place among those without a key. The oldest one leaves when there are too many, so nobody
    /// keeps the others out by only holding connections open.
    fn sit(&self) -> (Seat<'_>, oneshot::Receiver<()>) {
        let (stay, pushed_out) = oneshot::channel();
        let number = self.0.arrivals.fetch_add(1, SeqCst);
        let mut strangers = hold(&self.0.strangers);
        strangers.push_back((number, stay));
        if strangers.len() > STRANGERS {
            strangers.pop_front();
        }
        (Seat(&self.0, number), pushed_out)
    }

    /// One line, and whose key is in it. The error is the answer.
    async fn hear(&self, reader: &mut BufReader<tokio::net::unix::ReadHalf<'_>>, file: &Path) -> Result<Known, Value> {
        let mut line = Vec::new();
        let whole = tokio::time::timeout(LINE_WAIT, reader.take(LINE_MAX).read_until(b'\n', &mut line)).await;
        if !matches!(whole, Ok(Ok(_))) || line.last() != Some(&b'\n') {
            return Err(refusal("malformed", "one request line is needed"));
        }
        let malformed = || Err(refusal("malformed", "request is not a valid external computer request"));
        let Ok(Value::Object(mut request)) = serde_json::from_slice::<Value>(&line) else { return malformed() };
        let token = request.remove("token");
        // Only this side says who is asking.
        if request.contains_key("source") {
            return malformed();
        }
        let known = token.as_ref().and_then(Value::as_str).map(digest);
        let record = read(file).unwrap_or_default().into_iter().find(|r| Some(&r.token_sha256) == known.as_ref());
        let Some((record, who)) = record.and_then(|r| r.source().map(|who| (r, who))) else {
            tokio::time::sleep(WRONG_TOKEN_PAUSE).await;
            return Err(refusal("unauthorized", "this program has no access to computer control"));
        };
        Ok(Known { record, who, request })
    }

    /// None: the caller left before there was an answer.
    async fn ask(&self, known: Known, reader: &mut BufReader<tokio::net::unix::ReadHalf<'_>>, file: &Path, emit: &Emit) -> Option<Value> {
        let Known { record, who, mut request } = known;
        if !self.may_ask(&record.id) {
            return Some(refusal("busy", "too many requests; wait a minute"));
        }
        let action = |key: &str| request.get("action").and_then(|a| a.get(key)).and_then(Value::as_str);
        let asks = action("op") != Some("session");
        let names = if action("op") == Some("step") { action("runId").zip(action("stepId")).map(|(r, s)| (r.to_string(), s.to_string())) } else { None };
        request.insert("source".into(), json!({ "kind": record.kind, "label": record.label }));
        let Ok(id) = random(16) else { return Some(refusal("off", "no random numbers")) };
        let (answer, answered) = oneshot::channel();
        let begun = Arc::new(AtomicBool::new(false));
        {
            // One request to act at a time, so an approval can only belong to one.
            let mut calls = hold(&self.0.calls);
            if asks && calls.values().any(|call| call.asks && call.source == record.id) {
                return Some(refusal("busy", "another request of this program is open"));
            }
            calls.insert(id.clone(), Call { source: record.id.clone(), who, answer, asks, begun: begun.clone(), names, passed: None });
        }
        // Between the read of the list and the line above the access may have been removed, or all of it closed.
        let still = hold(&self.0.server).is_some() && read(file).is_ok_and(|all| all.contains(&record));
        if !still || !emit("computer-external-request", json!({ "callId": id, "request": request })) {
            hold(&self.0.calls).remove(&id);
            return Some(refusal("off", "external computer control is off"));
        }
        let mut more = [0u8; 1];
        // Closing the connection, or sending anything more, takes the request back.
        let left = Box::pin(reader.read(&mut more));
        // The page did not say how it ended. What had begun may have been sent.
        let cut = |code, reason| Some(if begun.load(SeqCst) { refusal("unconfirmed", "it is not known whether the action was done") } else { refusal(code, reason) });
        let out = match tokio::time::timeout(CALL_MAX, select(answered, left)).await {
            Ok(Either::Left((Ok(value), _))) => return Some(value),
            Ok(Either::Left((Err(_), _))) => cut("off", "external computer control is off"),
            Ok(Either::Right(_)) => None,
            Err(_) => cut("denied", "timed out waiting for the user"),
        };
        hold(&self.0.calls).remove(&id);
        emit("computer-external-gone", json!({ "callId": id }));
        out
    }
}

/// Its own folder, 0700, so the socket is never open to others, not even while it is made.
fn socket(home: &Path) -> PathBuf {
    home.join(".braavo").join("computer-external").join("ask.sock")
}

fn bind(socket: &Path) -> Result<UnixListener, String> {
    let failed = |_| "outside programs cannot be served on this Mac".to_string();
    let dir = socket.parent().ok_or("no home folder")?;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(failed)?;
    let found = std::fs::symlink_metadata(dir).map_err(failed)?;
    if !found.is_dir() || found.uid() != unsafe { libc::geteuid() } {
        return Err("outside programs cannot be served on this Mac".into());
    }
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(failed)?;
    if let Ok(old) = std::fs::symlink_metadata(socket) {
        if !old.file_type().is_socket() {
            return Err("outside programs cannot be served on this Mac".into());
        }
        // A second copy of the app must not take the place of the one that answers.
        if std::os::unix::net::UnixStream::connect(socket).is_ok() {
            return Err("another copy of Braavolabs serves outside programs".into());
        }
        std::fs::remove_file(socket).map_err(failed)?;
    }
    let listener = UnixListener::bind(socket).map_err(failed)?;
    // The folder is the border; the socket says the same for itself.
    if let Err(e) = std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600)) {
        let _ = std::fs::remove_file(socket);
        return Err(failed(e));
    }
    Ok(listener)
}

#[cfg(test)]
mod tests;
