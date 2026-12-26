//! BIL-02 c: the trusted verifier of the platform's signed dispatch for one supervised effect.
//!
//! Contract: platform `packages/api/src/modules/run/executor-contract.md`, "Dispatch proof" and
//! "BIL-02 signed-spend verifier (desktop)". Nothing in the server's work answer is believed until the ES256 signature verifies with a dispatch key pinned in
//! this build and every signed name is this computer's own. The phone approval is not trusted
//! directly: the server releases the work only after it was spent, so the pinned key is the one
//! trust anchor. A refusal here means: do nothing and do not settle.
//!
//! The work comes from the native executor client (computer_executor.rs), which read and timed it.
//!
//! OFF: no dispatch key exists yet, so [`PINNED`] is empty and every dispatch is refused.

use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::EffectInput;

/// A platform dispatch public key: raw uncompressed P-256 point, hex `04…`, named by `kid`.
#[derive(Clone, Copy)]
#[allow(dead_code)] // no production pin exists; built only by tests
pub struct Pin<'a> {
    pub kid: &'a str,
    pub public_key: &'a str,
}

/// The dispatch keys this release trusts. Empty until the founder provisions the platform key.
/// Never filled from the API, a file, the environment or the webview: that would trust the
/// channel the proof is meant to check. Rotation keeps the old `kid` for one release.
pub const PINNED: &[Pin<'static>] = &[];

/// Who this computer is to the platform: its enrollment and the assignments it claimed itself.
pub struct Executor {
    pub tenant_id: String,
    pub user_id: String,
    pub computer_id: String,
    pub claimed: Vec<String>,
}

/// The `GET /assignments/:id/effect` answer. Fields that are not signed are not read. The grant is
/// signed since version 2: its approval and how long the effect may still begin.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Work {
    status: String,
    effect_id: String,
    effect_hash: String,
    assignment_id: String,
    computer_id: String,
    run_id: String,
    step_id: String,
    attempt: String,
    session_id: String,
    step: Step,
    proof: Option<Proof>,
    grant: Option<Grant>,
}

impl Work {
    pub fn effect_id(&self) -> &str {
        &self.effect_id
    }
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))] // only the macOS input path reports an outcome
    pub fn effect_hash(&self) -> &str {
        &self.effect_hash
    }
    /// Whether the step is, to the character, what the person read.
    pub fn is_read(&self, review: &crate::computer_review::Review) -> bool {
        let s = &self.step.input;
        s.app == review.app && s.op == review.op && s.value.as_ref() == Some(&review.value) && (s.x, s.y) == (review.x, review.y)
    }
    /// Whether the click was approved with this approval of the phone.
    pub fn is_approved_by(&self, approval: &str) -> bool {
        self.step.input.approval_id.as_deref() == Some(approval)
    }
    pub fn start_within_ms(&self) -> Option<u64> {
        self.grant.as_ref().map(|g| g.start_within_ms)
    }
    /// Whether this is the step the user was shown before starting it. The list is not signed, so it is
    /// compared with what is: app, kind of action and name.
    pub fn is_shown(&self, app: &str, op: &str, name: &str) -> bool {
        self.step.input.app == app && self.step.input.op == op && short(&self.step.name) == name
    }
    pub fn is_attempt(&self, run: &str, step: &str, attempt: &str, session: &str) -> bool {
        self.run_id == run && self.step_id == step && self.attempt == attempt && self.session_id == session
    }
}

/// The part of a name that the start screen shows.
pub fn short(name: &str) -> String {
    name.chars().take(200).collect()
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Grant {
    approval_id: String,
    start_within_ms: u64,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Proof {
    /// Missing in version 1.
    version: Option<u64>,
    alg: String,
    kid: String,
    step_digest: String,
    issued_at_ms: u64,
    expires_at_ms: u64,
    signature: String,
}

// The two structs below serialize to the contract's canonical JSON (sorted keys, no whitespace):
// keep their fields in alphabetical order of the JSON names. A step the
// server signed without one of the nulls, or with an extra key, has another digest or fails to parse.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Step {
    input: StepInput,
    name: String,
    step_index: i64,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepInput {
    /// Of the click's own approval. Null for a text, keys and a scroll: they are read in the grant.
    action_hash: Option<String>,
    app: String,
    approval_id: Option<String>,
    kind: String,
    op: String,
    png_sha256: Option<String>,
    /// Missing in version 1.
    v: Option<u64>,
    value: Option<String>,
    x: Option<i64>,
    y: Option<i64>,
}

impl StepInput {
    /// The form of version 2, the same rules as the platform's `effect-input.ts`: a click and a
    /// scroll name a point, only a click names the picture the phone showed, and the value is one
    /// this app can carry out.
    fn well_formed(&self) -> bool {
        let (click, at_point) = (self.op == "click", matches!(self.op.as_str(), "click" | "scroll"));
        let on_screen = |n: Option<i64>| n.map_or(!at_point, |n| at_point && (0..=65_535).contains(&n));
        let value = self.value.as_deref().unwrap_or("");
        let fits = match self.op.as_str() {
            // The preview revision the picture was taken under.
            "click" => value.len() <= 16 && !value.starts_with('0') && value.bytes().all(|b| b.is_ascii_digit()),
            "type" => value.encode_utf16().count() <= 65_536,
            "key" => crate::computer::is_signed_combo(value),
            "scroll" => value.split_once(',').is_some_and(|(x, y)| [x, y].iter().all(|n| n.parse::<i64>().is_ok_and(|v| v.unsigned_abs() <= 5_000 && v.to_string() == **n))),
            _ => false,
        };
        self.kind == "computer.effect" && self.v == Some(VERSION) && self.png_sha256.is_some() == click && self.png_sha256.as_deref().map_or(true, is_sha256)
            && on_screen(self.x) && on_screen(self.y) && !value.is_empty() && fits
            && self.approval_id.is_some() == click && self.action_hash.is_some() == click
            && self.approval_id.as_ref().map_or(true, |id| (1..=200).contains(&id.encode_utf16().count()))
            && self.action_hash.as_ref().map_or(true, |hash| hash.strip_prefix("v1:").is_some_and(is_sha256))
            && (1..=200).contains(&self.app.len()) && self.app.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    }
}

/// Version of the dispatch proof and of the `computer.effect` step input.
const VERSION: u64 = 2;
const PROOF_TTL_MS: u64 = 60_000;
const FUTURE_SKEW_MS: u64 = 5_000;

/// What a verified dispatch allows: one attempt of `effect_id`, begun within `ttl_ms`. For a click
/// `png_sha256` is the picture the phone approved; the preview kept here must have the same.
#[derive(Debug, PartialEq)]
pub struct Accepted {
    pub effect_id: String,
    pub ttl_ms: u64,
    pub png_sha256: Option<String>,
}

fn canonical(step: &Step) -> Option<String> {
    serde_json::to_string(step).ok()
}

/// The exact signed text: every value the server signed, in the contract's order.
fn statement(me: &Executor, w: &Work, p: &Proof, g: &Grant) -> String {
    serde_json::json!([
        "braavo.executor-dispatch", VERSION, "ES256", p.kid, me.tenant_id, me.user_id, w.computer_id, w.assignment_id, w.effect_id,
        w.effect_hash, w.run_id, w.step_id, w.attempt, w.session_id, p.step_digest, g.approval_id, g.start_within_ms,
        p.issued_at_ms, p.expires_at_ms
    ])
    .to_string()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn point(text: &str) -> Option<Vec<u8>> {
    if text.len() != 130 || !text.starts_with("04") || !text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return None;
    }
    (0..130).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok()).collect()
}

pub fn is_uuid(s: &str) -> bool {
    s.len() == 36 && s.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_digit() || (b'a'..=b'f').contains(&b) })
}

pub fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub const OTHER_VERSION: &str = "the dispatch has another version than this app understands";
pub const OLD_STEP: &str = "the step is not a supervised effect in the form this app understands";
pub const NO_PIN: &str = "no platform dispatch key is pinned in this build";
pub const NO_GRANT: &str = "the dispatch carries no phone grant";

/// Is this work signed by a pinned key for exactly this computer, claim and step, and still fresh?
/// Returns the milliseconds left (0 = expired). Says nothing about what the step does.
pub fn authentic(pins: &[Pin<'_>], me: &Executor, work: &Work, now_ms: u64) -> Result<u64, &'static str> {
    if pins.is_empty() {
        return Err(NO_PIN);
    }
    let proof = work.proof.as_ref().ok_or("the dispatch is not signed")?;
    if proof.version != Some(VERSION) {
        return Err(OTHER_VERSION);
    }
    let grant = work.grant.as_ref().ok_or(NO_GRANT)?;
    let pin = pins.iter().find(|p| p.kid == proof.kid).ok_or("unknown dispatch key")?;
    let key = point(pin.public_key).ok_or("the pinned dispatch key is malformed")?;
    let signature = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(&proof.signature).map_err(|_| "bad dispatch signature")?;
    let text = statement(me, work, proof, grant);
    if proof.alg != "ES256" || ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, key).verify(text.as_bytes(), &signature).is_err() {
        // Also the answer for another tenant or user: the text is built from our own.
        return Err("bad dispatch signature");
    }
    // Signed by the platform from here on. Is it for us, and now?
    if work.computer_id != me.computer_id {
        return Err("the dispatch is for another computer");
    }
    if !me.claimed.contains(&work.assignment_id) {
        return Err("the dispatch is for an assignment this computer did not claim");
    }
    if work.status != "unknown" || !is_uuid(&work.effect_id) {
        return Err("bad dispatch");
    }
    let window = proof.expires_at_ms.checked_sub(proof.issued_at_ms).filter(|w| (1..=PROOF_TTL_MS).contains(w));
    if window.is_none() || proof.issued_at_ms > now_ms.saturating_add(FUTURE_SKEW_MS) {
        return Err("the dispatch window is invalid");
    }
    if !work.step.input.well_formed() {
        return Err(OLD_STEP);
    }
    if canonical(&work.step).map(|c| hex(&Sha256::digest(c.as_bytes()))).as_ref() != Some(&proof.step_digest) {
        return Err("the step differs from the signed dispatch");
    }
    Ok(proof.expires_at_ms.saturating_sub(now_ms).min(PROOF_TTL_MS))
}

/// Accept `input` only when the attached dispatch is authentic, released under a consumed phone
/// grant, and names exactly this approval, action, app, op, point and value.
pub fn verify(pins: &[Pin<'_>], me: Option<&Executor>, input: &EffectInput, now_ms: u64) -> Result<Accepted, &'static str> {
    if pins.is_empty() {
        return Err(NO_PIN);
    }
    let me = me.ok_or("no released work on this computer")?;
    let work = input.dispatch.as_ref().ok_or("no signed dispatch")?;
    let left = authentic(pins, me, work, now_ms)?.min(input.ttl_ms).min(work.start_within_ms().ok_or(NO_GRANT)?);
    if left == 0 {
        return Err("the dispatch expired");
    }
    let s = &work.step.input;
    // A text, keys and a scroll are approved by the signed grant itself, for this very effect.
    let effect_hash = format!("v1:{}", work.effect_hash);
    let approval = s.approval_id.as_ref().or(work.grant.as_ref().map(|g| &g.approval_id));
    let same = s.kind == "computer.effect" && approval == Some(&input.approval_id) && s.action_hash.as_ref().unwrap_or(&effect_hash) == &input.action_hash && s.app == input.app
        && s.op == input.op && s.x == input.x && s.y == input.y && s.value == input.value;
    if !same {
        return Err("the effect differs from the signed dispatch");
    }
    Ok(Accepted { effect_id: work.effect_id.clone(), ttl_ms: left, png_sha256: s.png_sha256.clone() })
}

pub fn wall_ms() -> u64 {
    // A clock before 1970 reads as "far future", so every dispatch is expired.
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(u64::MAX - FUTURE_SKEW_MS, |d| d.as_millis() as u64)
}

/// When a permit ends, on two clocks: the monotonic one does not count while the Mac sleeps, and
/// the wall clock can be set back. Whichever passes first ends it.
#[derive(Clone, Copy, Debug)]
pub struct Deadline {
    pub at: Instant,
    pub wall_ms: u64,
}

impl Deadline {
    pub fn after(at: Instant, wall_ms: u64, ttl_ms: u64) -> Self {
        Deadline { at: at + Duration::from_millis(ttl_ms), wall_ms: wall_ms.saturating_add(ttl_ms) }
    }
    /// What is left, on whichever clock is further along.
    pub fn left_ms(&self, now: Instant, wall_ms: u64) -> u64 {
        (self.at.saturating_duration_since(now).as_millis() as u64).min(self.wall_ms.saturating_sub(wall_ms))
    }
    pub fn passed(&self) -> bool {
        Instant::now() >= self.at || wall_ms() >= self.wall_ms
    }
}

pub const EXPIRED: &str = "approval expired";

/// The permit's window, repeated right before the input: bringing the app forward takes time, and
/// an effect must not begin after its window. `None` = not a supervised effect.
#[cfg_attr(not(any(test, native_computer)), allow(dead_code))]
pub fn in_time(until: Option<Deadline>) -> Result<(), String> {
    match until {
        Some(t) if t.passed() => Err(EXPIRED.into()),
        _ => Ok(()),
    }
}

/// The honest outcome of a native attempt. `begun` is set right before the first event could be
/// posted. Only `applied` and `failed` are settled, and the owner may run a failed effect again:
/// whatever may have been sent is `uncertain`, and too late is `denied` (the contract settles neither).
#[cfg_attr(not(any(test, native_computer)), allow(dead_code))]
pub fn outcome(begun: bool, native: Option<&str>, finished: bool) -> &'static str {
    match native {
        None if finished => "applied",
        None => "uncertain", // sent, but Stop or a takeover landed before it was recorded
        Some(_) if begun => "uncertain",
        Some(EXPIRED) => "denied",
        Some(_) => "failed",
    }
}

/// Whether `effect_id` was ever attempted here. In doubt: yes.
pub fn was_attempted(dir: &Path, effect_id: &str) -> bool {
    !is_uuid(effect_id) || dir.join(effect_id).try_exists().unwrap_or(true)
}

/// Record `effect_id` as attempted, durably and before the first input event. One file per id,
/// created exclusively: a second attempt is refused after a restart and in a second running copy
/// of the app too. Fails closed when it cannot be written. Ids are never removed: a file is one
/// byte, and pruning by age would trust the clock.
pub fn spend_once(dir: &Path, effect_id: &str) -> Result<(), String> {
    if !is_uuid(effect_id) {
        return Err("bad effect id".into());
    }
    let unsaved = |_| "the effect could not be recorded; nothing was sent".to_string();
    fs::create_dir_all(dir).map_err(unsaved)?;
    let mut file = match fs::OpenOptions::new().write(true).create_new(true).open(dir.join(effect_id)) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err("this effect was already attempted".into()),
        Err(e) => return Err(unsaved(e)),
    };
    file.write_all(b"1").and_then(|()| file.sync_all()).map_err(unsaved)?;
    #[cfg(unix)]
    fs::File::open(dir).and_then(|d| d.sync_all()).map_err(unsaved)?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
    use serde_json::{json, Value};

    pub(crate) const NOW: u64 = 1_766_361_600_000;
    pub(crate) const EFFECT: &str = "33333333-3333-4333-8333-333333333333";
    /// The picture the phone approved for [`effect`].
    pub(crate) const PICTURE: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
    const COMPUTER: &str = "11111111-1111-8111-8111-111111111111";
    const CLAIM: &str = "22222222-2222-4222-8222-222222222222";

    /// A dispatch key made for this test run only.
    pub(crate) struct TestKey(EcdsaKeyPair, ring::rand::SystemRandom, String);
    impl TestKey {
        pub(crate) fn new() -> Self {
            let rng = ring::rand::SystemRandom::new();
            let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
            let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
            let public = hex(pair.public_key().as_ref());
            TestKey(pair, rng, public)
        }
        pub(crate) fn pin(&self) -> Pin<'_> {
            Pin { kid: "test-1", public_key: &self.2 }
        }
        fn sign(&self, text: &str) -> String {
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(self.0.sign(&self.1, text.as_bytes()).unwrap())
        }
    }

    pub(crate) fn me() -> Executor {
        Executor { tenant_id: "tenant_1".into(), user_id: "user_1".into(), computer_id: COMPUTER.into(), claimed: vec![CLAIM.into()] }
    }

    fn step_input(i: &EffectInput) -> Value {
        let click = i.op == "click";
        json!({ "kind": "computer.effect", "approvalId": click.then_some(&i.approval_id), "actionHash": click.then_some(&i.action_hash), "app": i.app, "op": i.op, "x": i.x, "y": i.y, "value": i.value,
            "v": 2, "pngSha256": (i.op == "click").then(|| PICTURE.to_owned()) })
    }

    /// The server's answer for `input`, changed by `edit` before it is signed by `key` for `owner`.
    pub(crate) fn signed(key: &TestKey, owner: &Executor, input: &EffectInput, issued: u64, edit: impl Fn(&mut Value)) -> Work {
        let mut v = json!({ "status": "unknown", "effectId": EFFECT, "effectHash": "b".repeat(64), "assignmentId": CLAIM, "computerId": COMPUTER,
            "runId": "run_1", "stepId": "step_1", "attempt": "2025-12-22T00:00:00.000Z", "sessionId": "44444444-4444-4444-8444-444444444444",
            "step": { "stepIndex": 2, "name": "Write", "input": step_input(input) },
            "grant": { "approvalId": "p16_1", "startBy": "2025-12-22T00:01:00.000Z", "startWithinMs": 60_000 },
            "proof": { "version": 2, "alg": "ES256", "kid": "test-1", "stepDigest": "", "issuedAtMs": issued, "expiresAtMs": issued + 60_000, "signature": "" } });
        edit(&mut v);
        let mut work: Work = serde_json::from_value(v).unwrap();
        let digest = hex(&Sha256::digest(canonical(&work.step).unwrap().as_bytes()));
        let proof = work.proof.as_mut().unwrap();
        proof.step_digest = digest;
        // A grant taken out by `edit` cannot be signed; the signature is then never looked at.
        let none = Grant { approval_id: String::new(), start_within_ms: 0 };
        let text = statement(owner, &work, work.proof.as_ref().unwrap(), work.grant.as_ref().unwrap_or(&none));
        work.proof.as_mut().unwrap().signature = key.sign(&text);
        work
    }

    pub(crate) fn effect() -> EffectInput {
        EffectInput { approval_id: "ap1".into(), action_hash: format!("v1:{}", "a".repeat(64)), control_id: "c1".into(), app: "com.apple.Notes".into(), op: "click".into(), x: Some(3), y: Some(4), value: Some("1".into()), ttl_ms: 60_000, dispatch: None, place: None, background: false }
    }

    fn check(key: &TestKey, input: &EffectInput, now: u64) -> Result<Accepted, &'static str> {
        verify(&[key.pin()], Some(&me()), input, now)
    }

    #[test]
    fn accepts_only_what_a_pinned_key_signed_for_this_computer() {
        let key = TestKey::new();
        let mut input = effect();
        input.dispatch = Some(signed(&key, &me(), &effect(), NOW, |_| ()));
        assert_eq!(check(&key, &input, NOW + 1).unwrap(), Accepted { effect_id: EFFECT.into(), ttl_ms: 59_999, png_sha256: Some(PICTURE.into()) });

        assert_eq!(verify(&[], Some(&me()), &input, NOW).unwrap_err(), "no platform dispatch key is pinned in this build");
        assert_eq!(verify(&[key.pin()], None, &input, NOW).unwrap_err(), "no released work on this computer");
        assert_eq!(verify(&[Pin { kid: "other", ..key.pin() }], Some(&me()), &input, NOW).unwrap_err(), "unknown dispatch key");
        assert_eq!(check(&TestKey::new(), &input, NOW).unwrap_err(), "bad dispatch signature");
        for bad in ["", "04", &key.2.to_uppercase(), &key.2[2..]] {
            assert!(verify(&[Pin { kid: "test-1", public_key: bad }], Some(&me()), &input, NOW).is_err(), "{bad}");
        }
        for (tenant, user) in [("tenant_2", "user_1"), ("tenant_1", "user_2")] {
            let other = Executor { tenant_id: tenant.into(), user_id: user.into(), ..me() };
            assert_eq!(verify(&[key.pin()], Some(&other), &input, NOW).unwrap_err(), "bad dispatch signature");
        }
        let elsewhere = Executor { computer_id: "11111111-1111-8111-8111-111111111112".into(), ..me() };
        assert_eq!(verify(&[key.pin()], Some(&elsewhere), &input, NOW).unwrap_err(), "the dispatch is for another computer");
        let unclaimed = Executor { claimed: vec![], ..me() };
        assert_eq!(verify(&[key.pin()], Some(&unclaimed), &input, NOW).unwrap_err(), "the dispatch is for an assignment this computer did not claim");

        input.dispatch.as_mut().unwrap().proof.as_mut().unwrap().alg = "none".into();
        assert_eq!(check(&key, &input, NOW).unwrap_err(), "bad dispatch signature");
        input.dispatch.as_mut().unwrap().proof = None;
        assert_eq!(check(&key, &input, NOW).unwrap_err(), "the dispatch is not signed");
        input.dispatch = None;
        assert_eq!(check(&key, &input, NOW).unwrap_err(), "no signed dispatch");
    }

    #[test]
    fn every_signed_field_is_covered_by_the_signature() {
        let key = TestKey::new();
        let edits: [fn(&mut Work); 12] = [
            |w| w.effect_id = "33333333-3333-4333-8333-333333333334".into(),
            |w| w.effect_hash = "c".repeat(64),
            |w| w.assignment_id = "22222222-2222-4222-8222-222222222223".into(),
            |w| w.run_id.push('x'),
            |w| w.step_id.push('x'),
            |w| w.attempt.push('x'),
            |w| w.session_id.push('x'),
            |w| w.grant.as_mut().unwrap().approval_id.push('x'),
            |w| w.grant.as_mut().unwrap().start_within_ms += 1,
            |w| w.proof.as_mut().unwrap().issued_at_ms += 1,
            |w| w.proof.as_mut().unwrap().expires_at_ms -= 1,
            |w| w.proof.as_mut().unwrap().step_digest = "d".repeat(64),
        ];
        for (n, edit) in edits.iter().enumerate() {
            let mut input = effect();
            let mut work = signed(&key, &me(), &effect(), NOW, |_| ());
            edit(&mut work);
            input.dispatch = Some(work);
            assert_eq!(check(&key, &input, NOW).unwrap_err(), "bad dispatch signature", "edit {n}");
        }
    }

    #[test]
    fn a_different_effect_or_step_is_refused() {
        let key = TestKey::new();
        let work = signed(&key, &me(), &effect(), NOW, |_| ());
        let edits: [fn(&mut EffectInput); 8] = [
            |i| i.approval_id = "ap2".into(),
            |i| i.action_hash = "h2".into(),
            |i| i.app = "com.apple.Mail".into(),
            |i| i.op = "scroll".into(),
            |i| i.x = Some(4),
            |i| i.y = None,
            |i| i.value = Some("2".into()),
            |i| i.value = None,
        ];
        for (n, edit) in edits.iter().enumerate() {
            let mut input = effect();
            input.dispatch = Some(work.clone());
            edit(&mut input);
            assert_eq!(check(&key, &input, NOW).unwrap_err(), "the effect differs from the signed dispatch", "edit {n}");
        }
        // The step was swapped along with the request, but the signed digest still names the old one.
        let mut input = effect();
        input.value = Some("2".into());
        let mut swapped = work.clone();
        swapped.step.input.value = Some("2".into());
        input.dispatch = Some(swapped);
        assert_eq!(check(&key, &input, NOW).unwrap_err(), "the step differs from the signed dispatch");
        // A signed step of another kind never becomes a native effect.
        let mut input = effect();
        input.dispatch = Some(signed(&key, &me(), &effect(), NOW, |v| v["step"]["input"]["kind"] = "shell".into()));
        assert_eq!(check(&key, &input, NOW).unwrap_err(), OLD_STEP);
        // An empty value and no value are different approvals.
        let mut none = effect();
        none.value = None;
        let mut input = effect();
        input.value = Some(String::new());
        input.dispatch = Some(signed(&key, &me(), &none, NOW, |_| ()));
        assert!(check(&key, &input, NOW).is_err());
    }

    #[test]
    fn a_text_is_approved_by_the_signed_grant_of_this_effect_only() {
        let key = TestKey::new();
        let typing = EffectInput { approval_id: "p16_1".into(), action_hash: format!("v1:{}", "b".repeat(64)), op: "type".into(), x: None, y: None, value: Some("hi\n".into()), ..effect() };
        let work = signed(&key, &me(), &typing, NOW, |_| ());
        let ask = |edit: fn(&mut EffectInput)| {
            let mut i = EffectInput { dispatch: Some(work.clone()), ..typing.clone() };
            edit(&mut i);
            check(&key, &i, NOW).map(|a| a.png_sha256)
        };
        assert_eq!(ask(|_| ()), Ok(None));
        let edits: [fn(&mut EffectInput); 4] = [|i| i.approval_id = "ap1".into(), |i| i.action_hash = format!("v1:{}", "a".repeat(64)), |i| i.value = Some("hi".into()), |i| i.value = Some("hi\r\n".into())];
        for edit in edits {
            assert_eq!(ask(edit).unwrap_err(), "the effect differs from the signed dispatch");
        }
        let review = crate::computer_review::Review { kind: crate::computer_review::KIND.into(), app: typing.app.clone(), op: "type".into(), value: "hi\n".into(), x: None, y: None, target: crate::computer_review::tests::note() };
        assert!(work.is_read(&review));
        assert!(!work.is_read(&crate::computer_review::Review { value: "hi".into(), ..review.clone() }));
        assert!(!work.is_read(&crate::computer_review::Review { x: Some(1), ..review }));
    }

    #[test]
    fn the_window_is_short_and_only_ever_shrinks() {
        let key = TestKey::new();
        let with = |issued: u64, ttl: u64, edit: fn(&mut Value)| {
            let mut i = effect();
            i.ttl_ms = ttl;
            i.dispatch = Some(signed(&key, &me(), &effect(), issued, edit));
            i
        };
        let plain = with(NOW, 60_000, |_| ());
        assert_eq!(check(&key, &plain, NOW + 59_999).unwrap().ttl_ms, 1);
        assert_eq!(check(&key, &plain, NOW + 60_000).unwrap_err(), "the dispatch expired");
        assert_eq!(check(&key, &plain, u64::MAX - FUTURE_SKEW_MS).unwrap_err(), "the dispatch expired");
        assert_eq!(check(&key, &plain, NOW - 5_000).unwrap().ttl_ms, 60_000);
        assert_eq!(check(&key, &plain, NOW - 5_001).unwrap_err(), "the dispatch window is invalid");
        assert_eq!(check(&key, &with(NOW, 7, |_| ()), NOW).unwrap().ttl_ms, 7);
        assert!(check(&key, &with(NOW, 0, |_| ()), NOW).is_err());
        assert_eq!(check(&key, &with(NOW, 60_000, |v| v["grant"]["startWithinMs"] = 900.into()), NOW).unwrap().ttl_ms, 900);
        assert!(check(&key, &with(NOW, 60_000, |v| v["grant"]["startWithinMs"] = 0.into()), NOW).is_err());
        assert_eq!(check(&key, &with(NOW, 60_000, |v| v["grant"] = Value::Null), NOW).unwrap_err(), NO_GRANT);
        for long in [60_001u64, 0] {
            let mut i = effect();
            i.dispatch = Some(signed(&key, &me(), &effect(), NOW, |v| v["proof"]["expiresAtMs"] = (NOW + long).into()));
            assert_eq!(check(&key, &i, NOW).unwrap_err(), "the dispatch window is invalid");
        }
    }

    #[test]
    fn a_settled_answer_and_a_bad_effect_id_are_refused() {
        let key = TestKey::new();
        for edit in [(|v| v["status"] = "settled".into()) as fn(&mut Value), |v| v["effectId"] = "../../x".into()] {
            let mut i = effect();
            i.dispatch = Some(signed(&key, &me(), &effect(), NOW, edit));
            assert_eq!(check(&key, &i, NOW).unwrap_err(), "bad dispatch");
        }
    }

    /// The platform's own file (`packages/api/src/modules/run/__tests__/fixtures`), byte for byte.
    #[test]
    fn matches_the_platform_vectors() {
        let v: Value = serde_json::from_str(include_str!("../../src/__tests__/fixtures/dispatch-proof.v2.json")).unwrap();
        let pin = Pin { kid: v["kid"].as_str().unwrap(), public_key: v["publicKey"].as_str().unwrap() };
        // The way of a real answer: read, checked, then asked for exactly what it says.
        let run = |raw: &Value| -> Result<Accepted, String> {
            let work: Work = serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
            let s = work.step.input.clone();
            let approval_id = s.approval_id.unwrap_or_else(|| raw["grant"]["approvalId"].as_str().unwrap().into());
            let action_hash = s.action_hash.unwrap_or_else(|| format!("v1:{}", raw["effectHash"].as_str().unwrap()));
            let input = EffectInput { background: false, place: None, approval_id, action_hash, control_id: "c1".into(), app: s.app, op: s.op, x: s.x, y: s.y, value: s.value, ttl_ms: 60_000, dispatch: Some(work) };
            verify(&[pin], Some(&me()), &input, v["nowMs"].as_u64().unwrap()).map_err(String::from)
        };
        let accepted = v["accepted"].as_array().unwrap();
        assert_eq!(accepted.len(), 4);
        for case in accepted {
            let work: Work = serde_json::from_value(case["work"].clone()).unwrap();
            assert_eq!(canonical(&work.step).unwrap(), case["canonical"].as_str().unwrap());
            assert_eq!(statement(&me(), &work, work.proof.as_ref().unwrap(), work.grant.as_ref().unwrap()), case["statement"].as_str().unwrap());
            let got = run(&case["work"]).unwrap();
            assert_eq!((got.effect_id.as_str(), got.ttl_ms), (EFFECT, 15_000));
            assert_eq!(json!(got.png_sha256), case["work"]["step"]["input"]["pngSha256"]);
        }
        let refused = v["refused"].as_array().unwrap();
        assert_eq!(refused.len(), 29);
        for case in refused {
            assert!(run(&case["work"]).is_err(), "{}", case["name"]);
        }
        let why = |name: &str| run(&refused.iter().find(|c| c["name"].as_str().unwrap().starts_with(name)).unwrap()["work"]).unwrap_err();
        assert_eq!(why("the old proof"), OTHER_VERSION);
        assert_eq!(why("signed as version 1 but called version 2"), "bad dispatch signature");
        assert_eq!(why("signed old step input"), OLD_STEP);
        for name in ["signed typing that names another approval", "signed click without its approval", "signed click without a picture", "signed scroll without a point", "signed typing without a text"] {
            assert_eq!(why(name), OLD_STEP);
        }
        assert_eq!(why("another picture"), "the step differs from the signed dispatch");
        assert_eq!(why("no grant"), NO_GRANT);
    }

    /// The rules of the platform's `effect-input.ts`, on both sides of every limit.
    #[test]
    fn a_step_this_app_cannot_carry_out_is_refused_even_when_signed() {
        let key = TestKey::new();
        let allowed = |op: &str, x: Option<i64>, value: &str| {
            let mut step = EffectInput { op: op.into(), x, y: x, value: Some(value.into()), ..effect() };
            if op != "click" {
                (step.approval_id, step.action_hash) = ("p16_1".into(), format!("v1:{}", "b".repeat(64)));
            }
            let work = signed(&key, &me(), &step, NOW, |_| ());
            check(&key, &EffectInput { dispatch: Some(work), ..step }, NOW).map(|_| ())
        };
        let long = "a".repeat(65_536);
        for (op, x, value) in [("click", Some(65_535), "281474976710655"), ("scroll", Some(0), "0,-5000"), ("type", None, long.as_str()), ("type", None, "cmd+space"),
            ("key", None, "cmd+shift+s"), ("key", None, "cmd+ctrl+alt+shift+f8"), ("key", None, "return"), ("key", None, "-")] {
            assert_eq!(allowed(op, x, value), Ok(()), "{op} {}", value.len());
        }
        let longer = "a".repeat(65_537);
        for (op, x, value) in [("click", Some(65_536), "1"), ("click", Some(-1), "1"), ("click", None, "1"), ("click", Some(1), "01"), ("click", Some(1), "r1"), ("click", Some(1), "12345678901234567"),
            ("scroll", None, "0,1"), ("scroll", Some(1), "0,5001"), ("scroll", Some(1), "-9223372036854775808,0"), ("scroll", Some(1), "0,-0"), ("scroll", Some(1), "+1,0"), ("scroll", Some(1), "1"), ("scroll", Some(1), "1,2,3"),
            ("type", Some(1), "a"), ("type", None, ""), ("type", None, longer.as_str()), ("drag", None, "a"),
            ("key", None, "shift+cmd+s"), ("key", None, "CMD+s"), ("key", None, "cmd+cmd+s"), ("key", None, "cmd"), ("key", None, "cmd+"), ("key", None, "s+cmd"), ("key", None, "cmd+space"), ("key", None, "cmd+ctrl+q")] {
            assert_eq!(allowed(op, x, value), Err(OLD_STEP), "{op} {x:?} {}", value.len());
        }
        for edit in [(|v| v["step"]["input"]["actionHash"] = "h1".into()) as fn(&mut Value), |v| v["step"]["input"]["app"] = "com apple".into(), |v| v["step"]["input"]["approvalId"] = "".into()] {
            let mut i = effect();
            i.dispatch = Some(signed(&key, &me(), &effect(), NOW, edit));
            assert_eq!(check(&key, &i, NOW).unwrap_err(), OLD_STEP);
        }
    }

    #[test]
    fn nothing_is_trusted_in_this_build() {
        assert!(PINNED.is_empty());
    }

    #[test]
    fn an_effect_is_spent_once_across_restarts_and_fails_closed() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("effects");
        spend_once(&dir, EFFECT).unwrap();
        assert_eq!(spend_once(&dir, EFFECT).unwrap_err(), "this effect was already attempted");
        spend_once(&dir, "33333333-3333-4333-8333-333333333334").unwrap();
        for bad in ["", "../x", "33333333-3333-4333-8333-33333333333G"] {
            assert_eq!(spend_once(&dir, bad).unwrap_err(), "bad effect id");
        }
        let blocked = tmp.path().join("file");
        fs::write(&blocked, "").unwrap();
        assert!(spend_once(&blocked, EFFECT).is_err());
    }

    #[test]
    fn only_an_attempt_that_never_began_is_failed() {
        assert_eq!(outcome(true, None, true), "applied");
        assert_eq!(outcome(true, None, false), "uncertain");
        assert_eq!(outcome(false, Some("preview changed"), true), "failed");
        assert_eq!(outcome(true, Some("no event source"), true), "uncertain");
        assert_eq!(outcome(true, Some(EXPIRED), true), "uncertain");
        assert_eq!(outcome(false, Some(EXPIRED), true), "denied");
    }

    #[test]
    fn a_window_ends_on_whichever_clock_passes_first() {
        let (soon, later) = (Instant::now() + Duration::from_secs(30), wall_ms() + 30_000);
        assert!(in_time(None).is_ok());
        assert!(in_time(Some(Deadline { at: soon, wall_ms: later })).is_ok());
        // Asleep: the monotonic clock stood still while the wall clock went on.
        assert_eq!(in_time(Some(Deadline { at: soon, wall_ms: wall_ms() })).unwrap_err(), EXPIRED);
        // The wall clock was set back.
        assert!(in_time(Some(Deadline { at: Instant::now(), wall_ms: later })).is_err());
    }

    // The native action needs a running app and real input, so its wiring is pinned in the source.
    #[test]
    fn the_native_path_keeps_its_last_gates() {
        let lib = include_str!("lib.rs").replace("\r\n", "\n");
        let part = |from: &str, to: &str| lib.split_once(from).unwrap().1.split_once(to).unwrap().0.to_owned();
        let native = part("\nfn native_action(", "\nasync fn computer_dispatch(");
        assert_eq!(native.matches("computer_dispatch::in_time(until)?;").count(), 5);
        // Off macOS the last question before every key, scroll and click ends with the time.
        let current = native.split_once("let current = ||").unwrap().1.split_once("\n            };\n").unwrap().0;
        assert!(current.ends_with("if !cfg!(target_os = \"macos\") && op_owned != \"type\" { computer_dispatch::in_time(until)?; }\n                Ok(())"));
        assert!(native.contains("let still = || if cfg!(target_os = \"macos\") && !background { Ok(()) } else { current() };"));
        assert!(native.contains("|| { in_front()?; exact_place()?; still() }") && native.contains("|| { in_front()?; still()?; if locate()? == (px, py) { still() }"));
        assert_eq!(native.matches("may_begin()?;").count(), 4);
        assert!(native.contains("if op_owned != \"type\" || !begun { computer_dispatch::in_time(until)?; }"));
        let apply = part("\nasync fn computer_effect_apply(", "\npub fn run()");
        let (gate, act) = (apply.find("state.begin_effect(").unwrap(), apply.find("native_action(").unwrap());
        assert!(gate < act && apply.contains("Some(permit)"));
        // The deadline is the permit's own, and the approved picture is compared before anything else happens.
        let at = |text: &str| native.find(text).unwrap();
        assert!(at("frame.is_picture(p.png_sha256.as_deref())?;") < at("current()?;"));
        assert!(at("permit.as_ref().map(computer::EffectPermit::deadline)") < at("current()?;"));
    }
}
