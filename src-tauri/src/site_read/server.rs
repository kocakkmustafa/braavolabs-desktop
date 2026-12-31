//! The server's word on a site permission, asked by this process with the person's own session
//! (platform `site-permission-api.md`). The webview's word is never enough:
//!
//! - "task" and "always" are checked with `POST /check` for every use.
//! - "once" has no saved permission and nothing to check later. Its taken answer is the server's
//!   word for one read, so native itself asks the question and takes the answer.
//! - A question that waits (platform switch `APPROVALS_WAIT`) has no end of its own. Its number and
//!   hash are made anew when the person says yes, and only that one is signed.
//! - Only a question asked here can be decided here: the native dialog names its site, and the
//!   decision is signed with this computer's executor key.
use std::{collections::BTreeMap, sync::{Mutex, MutexGuard}, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{hash_ok, id_ok, origin_ok, Target};

const LIMIT: Duration = Duration::from_secs(20);
/// Questions kept at once. The one that ends first goes first.
const MAX_ASKS: usize = 32;
/// How long the page of a used "once" may still be named, so its reader can see that it did not change.
const AFTER_READ_MS: u64 = 30_000;

pub(crate) type Wanted<'a> = &'a (dyn Fn() -> bool + Send + Sync);

/// The signed-in session. Tests bring their own.
pub(crate) trait Server {
    fn tenant_id(&self) -> &str;
    fn user_id(&self) -> &str;
    /// One `POST` below the API base, only as long as it is `wanted`: asked right before every send. `None`: no answer.
    async fn post_while(&self, route: &str, body: &Value, limit: Duration, wanted: Wanted<'_>) -> Option<(u16, Value)>;
    async fn post(&self, route: &str, body: &Value, limit: Duration) -> Option<(u16, Value)> {
        self.post_while(route, body, limit, &|| true).await
    }
    /// `POST /request` with this session's phone and pairing handle. `Err(true)`: nobody was asked.
    async fn ask_phone(&self, question: Value) -> Result<Value, bool>;
}

/// What the grant was given under. `/check` must repeat it exactly.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    baseline: String,
    restriction: String,
    mode: String,
    cost_micros: i64,
    threshold_micros: i64,
}

impl Grant {
    pub(super) fn valid(&self) -> bool {
        [&self.baseline, &self.restriction, &self.mode].into_iter().all(|s| id_ok(s))
    }
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Lasts {
    Once,
    Task,
    Always,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Surface {
    Desktop,
    Phone,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Context {
    company_id: String,
    agent_id: String,
    run_id: String,
    plan_version: u32,
}

/// What the webview may ask for. Role, revisions and every other authority value come from the server.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Question {
    context: Context,
    origin: String,
    duration: Lasts,
    surface: Surface,
}

impl Question {
    fn valid(&self) -> bool {
        let c = &self.context;
        [&c.company_id, &c.agent_id, &c.run_id].into_iter().all(|s| id_ok(s))
            && (1..=i32::MAX as u32).contains(&c.plan_version)
            && origin_ok(&self.origin)
            && !(self.surface == Surface::Phone && self.duration == Lasts::Always)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum State {
    Asked,
    /// The server said "claimed" to this process.
    Granted,
    /// The one read was started at this time.
    Used(u64),
    Over,
}

#[derive(Clone, Debug)]
struct Asked {
    question: Question,
    tenant_id: String,
    user_id: String,
    action_hash: String,
    /// The end of the question, or of its last opening when it waits.
    expires_at: u64,
    /// Waits until the person answers: the platform's word for what the last opening stood for.
    waits: Option<String>,
    /// It changed, and no dialog that says so was answered yet.
    untold: bool,
    /// A dialog about it was open before.
    seen: bool,
    state: State,
}

impl Asked {
    /// Still to be answered, whatever the clock says.
    fn stays(&self) -> bool {
        self.waits.is_some() && self.state == State::Asked
    }

    fn as_open(&self) -> Open {
        Open {
            origin: self.question.origin.clone(),
            lasts: match self.question.duration {
                Lasts::Once => "site_once",
                Lasts::Task => "site_task",
                Lasts::Always => "site_always",
            },
            action_hash: self.action_hash.clone(),
        }
    }
}

/// The questions this process asked since its start. Never written to disk: after a restart an
/// unused "once" is asked again.
#[derive(Default)]
pub struct Asks(Mutex<BTreeMap<String, Asked>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Answer {
    decision_id: String,
    action_hash: String,
    expires_at: u64,
    #[serde(default)]
    waits: bool,
    shown: Option<String>,
}

/// `opened` of `POST /open`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "state")]
enum Opened {
    Open { origin: String, duration: Lasts, action_hash: String, expires_at: u64, shown: String },
    Later,
    Over,
}

/// What a taken answer was given under (`granted` of `POST /claim`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Granted {
    action_hash: String,
    expires_at: u64,
}

/// A waiting question, opened anew.
#[derive(Clone, Debug, PartialEq)]
enum Again {
    /// It stands for the same as the last dialog.
    Same(Open),
    /// A role, a membership or the agent changed since: the person must see it again.
    Changed(Open),
    Later,
    Over,
}

/// What came of the dialog about a question.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Word {
    /// To be signed: exactly this.
    Yes(Open),
    No,
    /// Nothing was decided and the question still waits.
    Later,
    /// It cannot be answered any more.
    Over,
}

/// Whether the use takes the one read of a "once".
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Use {
    Look,
    Read,
}

/// A question to decide on this computer: what the dialog shows and what the signature binds.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Open {
    pub origin: String,
    /// Key of the native text that says how long it lasts.
    pub lasts: &'static str,
    pub action_hash: String,
}

impl Asks {
    fn all(&self) -> MutexGuard<'_, BTreeMap<String, Asked>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Ask the person. The server's own answer goes back to the webview; `null` in it means that
    /// nobody was asked.
    pub(crate) async fn ask<S: Server>(&self, server: &S, question: Question, now: u64) -> Result<Value, &'static str> {
        if now == 0 || !question.valid() {
            return Err("bad question");
        }
        let body = json!(question);
        let reply = match question.surface {
            Surface::Phone => match server.ask_phone(body).await {
                Ok(v) => v,
                Err(true) => return Ok(json!({ "asked": null })),
                Err(false) => return Err("no answer"),
            },
            Surface::Desktop => match server.post("/site-permissions/v1/request", &body, LIMIT).await {
                Some((200, v)) => v,
                _ => return Err("no answer"),
            },
        };
        if reply.get("asked").is_some_and(Value::is_null) {
            return Ok(json!({ "asked": null }));
        }
        let a: Answer = reply.get("asked").cloned().and_then(|v| serde_json::from_value(v).ok()).ok_or("bad answer")?;
        if !id_ok(&a.decision_id) || !hash_ok(&a.action_hash) || a.expires_at <= now || a.waits && a.shown.is_none() {
            return Err("bad answer");
        }
        let mut all = self.all();
        all.retain(|_, q| q.stays() || q.expires_at > now);
        // A decision id is never used twice, so an answer about a known one is no new question.
        if all.contains_key(&a.decision_id) {
            return Err("bad answer");
        }
        while all.len() >= MAX_ASKS {
            let Some(first) = all.iter().min_by_key(|(_, q)| (q.stays(), q.expires_at)).map(|(id, _)| id.clone()) else { break };
            all.remove(&first);
        }
        all.insert(a.decision_id, Asked {
            question, tenant_id: server.tenant_id().into(), user_id: server.user_id().into(),
            action_hash: a.action_hash, expires_at: a.expires_at, waits: a.shown.filter(|_| a.waits), untold: false, seen: false, state: State::Asked,
        });
        Ok(reply)
    }

    /// The answer of a question asked here. "claimed" is said once by the server and kept here.
    pub(crate) async fn claim<S: Server>(&self, server: &S, decision_id: &str) -> Result<Value, &'static str> {
        let mine = |q: &Asked| q.tenant_id == server.tenant_id() && q.user_id == server.user_id();
        if !self.all().get(decision_id).is_some_and(|q| mine(q) && q.state == State::Asked) {
            return Err("not asked here");
        }
        let Some((200, reply)) = server.post("/site-permissions/v1/claim", &json!({ "decisionId": decision_id }), LIMIT).await else {
            return Err("no answer");
        };
        let status = reply.get("status").and_then(Value::as_str).ok_or("bad answer")?;
        let granted = reply.get("granted").filter(|_| status == "claimed");
        // Ended by the person while the server answered: it stays ended.
        if let Some(q) = self.all().get_mut(decision_id).filter(|q| q.state == State::Asked) {
            // The phone made its own opening: the answer holds for that one and for its minutes.
            if let Some(g) = granted.and_then(|v| Granted::deserialize(v).ok()).filter(|g| q.waits.is_some() && hash_ok(&g.action_hash)) {
                (q.action_hash, q.expires_at) = (g.action_hash, g.expires_at);
            }
            q.state = match (status, q.question.duration) {
                ("pending", _) => State::Asked,
                ("claimed", Lasts::Once) => State::Granted,
                // Saved on the server: from here `/check` decides.
                _ => State::Over,
            };
        }
        let mut said = json!({ "status": status });
        if reply.get("over") == Some(&json!(true)) {
            said["over"] = json!(true);
        }
        if let Some(granted) = granted {
            said["granted"] = granted.clone();
        }
        Ok(said)
    }

    /// Opens a waiting question anew: from here its yes binds the hash of this moment.
    async fn again<S: Server>(&self, server: &S, decision_id: &str, now: u64) -> Result<Again, &'static str> {
        let reply = match server.post("/site-permissions/v1/open", &json!({ "decisionId": decision_id }), LIMIT).await {
            Some((200, v)) => v,
            // The platform does not let questions wait any more: what was asked holds as long as it said.
            Some((404, _)) => return self.open(server, decision_id, now).filter(|_| self.unexpired(decision_id, now))
                .map(|open| if self.untold(decision_id) { Again::Changed(open) } else { Again::Same(open) }).ok_or("no answer"),
            _ => return Err("no answer"),
        };
        let opened = reply.get("opened").ok_or("bad answer")?;
        let mut all = self.all();
        let Some(q) = all.get_mut(decision_id).filter(|q| q.stays()) else { return Ok(Again::Over) };
        // Null: answered elsewhere, or taken back. `claim` says which.
        if opened.is_null() {
            return Ok(Again::Over);
        }
        match Opened::deserialize(opened).map_err(|_| "bad answer")? {
            Opened::Later => Ok(Again::Later),
            Opened::Over => Ok(Again::Over),
            Opened::Open { origin, duration, action_hash, expires_at, shown } => {
                if origin != q.question.origin || duration != q.question.duration || !hash_ok(&action_hash) || expires_at <= now {
                    return Err("bad answer");
                }
                (q.action_hash, q.expires_at) = (action_hash, expires_at);
                // Said until a dialog with it was answered: one that closed by itself, or never came, told nobody.
                q.untold |= q.waits.replace(shown.clone()) != Some(shown);
                Ok(if q.untold { Again::Changed(q.as_open()) } else { Again::Same(q.as_open()) })
            }
        }
    }

    /// Whether this question waits until the person answers.
    pub(super) fn waits(&self, decision_id: &str) -> bool {
        self.all().get(decision_id).is_some_and(Asked::stays)
    }

    fn untold(&self, decision_id: &str) -> bool {
        self.all().get(decision_id).is_some_and(|q| q.untold)
    }

    fn unexpired(&self, decision_id: &str, now: u64) -> bool {
        self.all().get(decision_id).is_some_and(|q| q.expires_at > now)
    }

    /// Puts the question to the person. `show` opens the dialog, with true when something changed since
    /// the last one, and says `None` when it closed without an answer. That is no answer for a question
    /// that waits, and a no for one that does not.
    pub(crate) async fn put<S: Server, F: std::future::Future<Output = Option<bool>>>(
        &self, server: &S, decision_id: &str, now: &(dyn Fn() -> u64 + Sync), mut show: impl FnMut(Open, bool) -> F,
    ) -> Result<Word, &'static str> {
        let mut open = self.open(server, decision_id, now()).ok_or("not asked here")?;
        let (waits, seen) = self.all().get_mut(decision_id).map_or((false, false), |q| (q.stays(), std::mem::replace(&mut q.seen, true)));
        if !waits {
            // It may have ended while the dialog was open.
            let yes = show(open.clone(), false).await == Some(true) && self.open(server, decision_id, now()).as_ref() == Some(&open);
            return Ok(if yes { Word::Yes(open) } else { Word::No });
        }
        let mut changed = false;
        if seen {
            (open, changed) = match self.again(server, decision_id, now()).await? {
                Again::Same(open) => (open, false),
                Again::Changed(open) => (open, true),
                Again::Later => return Ok(Word::Later),
                Again::Over => return Ok(Word::Over),
            };
        }
        loop {
            match show(open, changed).await {
                None => return Ok(Word::Later),
                Some(false) => return Ok(Word::No),
                Some(true) if changed => {
                    if let Some(q) = self.all().get_mut(decision_id) {
                        q.untold = false;
                    }
                }
                Some(true) => {}
            }
            // The dialog may have been open for days: the yes counts only when it still stands for the same.
            open = match self.again(server, decision_id, now()).await? {
                Again::Same(open) => return Ok(Word::Yes(open)),
                Again::Changed(open) => open,
                Again::Later => return Ok(Word::Later),
                Again::Over => return Ok(Word::Over),
            };
            changed = true;
        }
    }

    /// The question as it was asked here, when it can still be decided on this computer.
    pub(crate) fn open<S: Server>(&self, server: &S, decision_id: &str, now: u64) -> Option<Open> {
        let all = self.all();
        let q = all.get(decision_id)?;
        let ours = q.tenant_id == server.tenant_id() && q.user_id == server.user_id();
        (ours && q.state == State::Asked && q.question.surface == Surface::Desktop && now != 0 && (q.stays() || q.expires_at > now)).then(|| q.as_open())
    }

    /// Ended by the person: never used here again.
    pub(super) fn end(&self, decision_id: &str) {
        if let Some(q) = self.all().get_mut(decision_id) {
            q.state = State::Over;
        }
    }

    /// Whether the target is the taken "once" of this process. A read uses it up.
    fn once(&self, target: &Target, how: Use, now: u64) -> bool {
        let mut all = self.all();
        let Some(q) = all.get_mut(&target.decision_id) else { return false };
        let c = &q.question.context;
        let same = q.question.duration == Lasts::Once && q.question.origin == target.origin && q.action_hash == target.action_hash
            && q.expires_at == target.expires_at && q.tenant_id == target.tenant_id && q.user_id == target.user_id
            && c.company_id == target.company_id && c.agent_id == target.agent_id && c.run_id == target.run_id && c.plan_version == target.plan_version;
        if !same || now == 0 || q.expires_at <= now {
            return false;
        }
        match (q.state, how) {
            (State::Granted, Use::Look) => true,
            (State::Granted, Use::Read) => {
                q.state = State::Used(now);
                true
            }
            (State::Used(at), Use::Look) => now >= at && now - at <= AFTER_READ_MS,
            _ => false,
        }
    }
}

/// The check of every use: the session's own account, then the server or the taken "once".
pub(super) struct Live<'a, S> {
    pub server: &'a S,
    pub asks: &'a Asks,
    pub now: &'a (dyn Fn() -> u64 + Sync),
}

impl<S: Server + Sync> super::ServerCheck for Live<'_, S> {
    async fn allowed(&self, target: &Target, how: Use) -> bool {
        if target.tenant_id != self.server.tenant_id() || target.user_id != self.server.user_id() {
            return false;
        }
        match &target.grant {
            None => self.asks.once(target, how, (self.now)()),
            Some(grant) => checked(self.server, target, grant).await,
        }
    }
}

/// `POST /check`. Anything but a clear yes is a no.
async fn checked<S: Server>(server: &S, t: &Target, g: &Grant) -> bool {
    let body = json!({ "decisionId": t.decision_id, "authority": {
        "companyId": t.company_id, "agentId": t.agent_id, "runId": t.run_id, "planVersion": t.plan_version, "role": t.role,
        "authorizationRevision": t.authorization_revision, "policyRevision": t.policy_revision, "toolName": t.tool_name, "origin": t.origin,
        "baseline": g.baseline, "restriction": g.restriction, "mode": g.mode, "costMicros": g.cost_micros, "thresholdMicros": g.threshold_micros,
    } });
    matches!(server.post("/site-permissions/v1/check", &body, LIMIT).await, Some((200, v)) if v["allowed"] == json!(true))
}

/// The person's decision (`POST /approvals/:id/decide`). `client` is the signed proof of an approval;
/// without one it is a refusal, which needs none. True: the server took it. An approval leaves only while it is `wanted`; a refusal always.
pub(crate) async fn decide<S: Server>(server: &S, decision_id: &str, client: Option<Value>, wanted: Wanted<'_>) -> bool {
    let refusal = client.is_none();
    let body = match client {
        Some(client) => json!({ "decision": "APPROVED", "client": client }),
        None => json!({ "decision": "REJECTED" }),
    };
    matches!(server.post_while(&format!("/approvals/{decision_id}/decide"), &body, LIMIT, &|| refusal || wanted()).await, Some((200, _)))
}
