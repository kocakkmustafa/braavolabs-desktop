//! This computer's executor key (contract "Identity"): one P-256 key per API, tenant and user.
//! It lives only in the OS keychain. Where there is none, nothing is generated or enrolled.
//! The private half and the stored record never leave this file.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::signature::{EcdsaKeyPair, KeyPair, UnparsedPublicKey, ECDSA_P256_SHA256_FIXED, ECDSA_P256_SHA256_FIXED_SIGNING};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{call, random_uuid, Port, NORMAL};
use crate::SecretBackend;

/// Whose key it is. From the signed-in session, never from the webview.
#[derive(Clone, Debug, PartialEq)]
pub struct Owner {
    pub api: String,
    pub tenant_id: String,
    pub user_id: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    v: u8,
    api: String,
    tenant_id: String,
    user_id: String,
    computer_id: String,
    key_id: String,
    private_key: String,
    /// False until the server answered 201: a key in doubt is never used.
    enrolled: bool,
    /// The server asked for the code from the e-mail and holds nothing yet: this key is enrolled with it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    waits_for_code: bool,
}

pub struct Identity {
    pub owner: Owner,
    pub computer_id: String,
    pub key_id: String,
    pair: EcdsaKeyPair,
}

impl Identity {
    fn text(&self, op: &str, fields: &[Value]) -> String {
        let mut text = vec![json!("braavo.executor"), json!(1), json!("ES256"), json!(op), json!(self.owner.tenant_id), json!(self.owner.user_id), json!(self.computer_id), json!(self.key_id)];
        text.extend_from_slice(fields);
        Value::Array(text).to_string()
    }
    /// ES256 (raw r||s, base64url) over the contract's exact JSON array.
    pub fn sign(&self, op: &str, fields: &[Value]) -> Option<String> {
        let signature = self.pair.sign(&ring::rand::SystemRandom::new(), self.text(op, fields).as_bytes()).ok()?;
        Some(URL_SAFE_NO_PAD.encode(signature))
    }
    /// EK1-06: the caller statement. Its own domain keeps it apart from [`Identity::sign`].
    pub(super) fn sign_caller(&self, operation: &str, request: &str, at: u64, body_hash: &str) -> Option<String> {
        let text = json!(["braavo.caller", 1, "ES256", operation, self.owner.tenant_id, self.owner.user_id, "executor", self.computer_id, self.key_id, request, at, body_hash]).to_string();
        Some(URL_SAFE_NO_PAD.encode(self.pair.sign(&ring::rand::SystemRandom::new(), text.as_bytes()).ok()?))
    }
    /// The proof that the person approved `approval` on this computer (platform `decision-client.ts`).
    /// Its own domain: it can stand for no executor request, and no executor request for it.
    pub fn decision_client(&self, approval: &str, action_hash: &str, at_ms: u64) -> Option<Value> {
        let text = json!(["braavo.decision-client", 1, "ES256", "decide", self.owner.tenant_id, self.owner.user_id, approval, action_hash, "APPROVED", "desktop", self.computer_id, self.key_id, at_ms]).to_string();
        let signature = self.pair.sign(&ring::rand::SystemRandom::new(), text.as_bytes()).ok()?;
        Some(json!({ "channel": "desktop", "computerId": self.computer_id, "keyId": self.key_id, "issuedAtMs": at_ms, "signature": URL_SAFE_NO_PAD.encode(signature) }))
    }
    /// ES256 over a text another contract fixes. The caller builds the text itself, never the webview;
    /// it must not begin like the JSON arrays above (ONY-15: `braavo.relay.agreement.v1`).
    pub fn sign_text(&self, text: &str) -> Option<String> {
        let signature = self.pair.sign(&ring::rand::SystemRandom::new(), text.as_bytes()).ok()?;
        Some(URL_SAFE_NO_PAD.encode(signature))
    }
    /// The public key: uncompressed P-256, lower case hex.
    pub fn public_hex(&self) -> String {
        public_hex(&self.pair)
    }
    /// Whether [`Identity::sign`] of this key made `signature`.
    pub fn signed(&self, op: &str, fields: &[Value], signature: &str) -> bool {
        let Ok(signature) = URL_SAFE_NO_PAD.decode(signature) else { return false };
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, self.pair.public_key().as_ref()).verify(self.text(op, fields).as_bytes(), &signature).is_ok()
    }
}

/// A fresh identity that no store knows, for the tests of other modules.
#[cfg(test)]
pub fn test_identity() -> Identity {
    let rng = ring::rand::SystemRandom::new();
    let der = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, der.as_ref(), &rng).unwrap();
    let owner = Owner { api: "https://api.invalid".into(), tenant_id: "t".into(), user_id: "u".into() };
    Identity { computer_id: computer_id_for(&owner, &public_hex(&pair)), key_id: "k1".into(), owner, pair }
}
#[cfg(test)]
impl Identity {
    pub fn signed_text(&self, text: &str, signature: &str) -> bool {
        URL_SAFE_NO_PAD.decode(signature).is_ok_and(|s| UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, self.pair.public_key().as_ref()).verify(text.as_bytes(), &s).is_ok())
    }
}

/// Derived from tenant, user and public key, never chosen (UUID version 8).
pub fn computer_id_for(owner: &Owner, public_key: &str) -> String {
    let text = json!(["braavo.executor", 1, "computer-id", owner.tenant_id, owner.user_id, public_key]).to_string();
    let mut h: [u8; 32] = Sha256::digest(text.as_bytes()).into();
    h[6] = (h[6] & 0x0f) | 0x80;
    h[8] = (h[8] & 0x3f) | 0x80;
    super::uuid_text(&h[..16])
}

fn public_hex(pair: &EcdsaKeyPair) -> String {
    crate::computer_dispatch::hex(pair.public_key().as_ref())
}

fn account(owner: &Owner) -> String {
    let text = json!([owner.api, owner.tenant_id, owner.user_id]).to_string();
    format!("executor.key.{}", crate::computer_dispatch::hex(&Sha256::digest(text.as_bytes())))
}

const NO_STORE: &str = "no safe credential store on this computer";
const BAD_KEY: &str = "the stored computer key is not valid for this account";
const UNKNOWN: &str = "the enrollment result is unknown";
/// The server e-mails a code to the owner, and the same key is enrolled with it.
pub const CODE_REQUIRED: &str = "the server asks for the code from the e-mail";
/// A build that proves its calls: connecting is a question of its own.
pub const NOT_CONNECTED: &str = "this computer is not connected yet";
pub const CODE_INVALID: &str = "the code is wrong or has expired";
pub const TOO_OFTEN: &str = "too many codes were asked for";
pub const NO_CODE: &str = "the server did not send a code";

/// The computer id of this Mac for this account, if it has a key.
pub fn here(backend: &dyn SecretBackend, owner: &Owner) -> Option<String> {
    load(backend, owner).ok().flatten().map(|(r, _)| r.computer_id)
}

fn load(backend: &dyn SecretBackend, owner: &Owner) -> Result<Option<(Record, Identity)>, &'static str> {
    if !backend.secure() {
        return Err(NO_STORE);
    }
    let Some(text) = backend.get(&account(owner)).map_err(|_| NO_STORE)? else { return Ok(None) };
    let read = || {
        let r: Record = serde_json::from_str(&text).ok()?;
        let der = URL_SAFE_NO_PAD.decode(&r.private_key).ok()?;
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &der, &ring::rand::SystemRandom::new()).ok()?;
        let ours = r.v == 1 && r.api == owner.api && r.tenant_id == owner.tenant_id && r.user_id == owner.user_id
            && r.computer_id == computer_id_for(owner, &public_hex(&pair));
        let me = Identity { owner: owner.clone(), computer_id: r.computer_id.clone(), key_id: r.key_id.clone(), pair };
        ours.then_some((r, me))
    };
    read().map(Some).ok_or(BAD_KEY)
}

fn save(backend: &dyn SecretBackend, owner: &Owner, record: &Record) -> Result<(), &'static str> {
    let text = serde_json::to_string(record).map_err(|_| NO_STORE)?;
    backend.set(&account(owner), &text).map_err(|_| NO_STORE)?;
    if backend.get(&account(owner)).ok().flatten().as_ref() != Some(&text) {
        return Err(NO_STORE);
    }
    Ok(())
}

fn remove(backend: &dyn SecretBackend, owner: &Owner) -> Result<(), &'static str> {
    backend.delete(&account(owner)).map_err(|_| NO_STORE)?;
    match backend.get(&account(owner)) {
        Ok(None) => Ok(()),
        _ => Err(NO_STORE),
    }
}

/// What is left of this account's key after [`forget`].
#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Forgotten {
    /// Closed on the server, or unknown there, and removed here.
    Removed,
    /// There was none.
    Nothing,
    /// Never used again, but the server did not confirm that it is closed, or its copy
    /// here could not be removed. Asking again finishes it,
    /// and so does the next enrollment.
    Unconfirmed,
}

/// Close this account's key on the server and remove it here. First of all it is marked as not
/// enrolled, the state a lost enrollment leaves too: whatever happens after that, a crash included,
/// the key signs nothing again and is closed before there is another. Returns the computer it named:
/// in every case its undelivered outcomes can never be sent.
pub async fn forget(backend: &dyn SecretBackend, owner: &Owner, port: &dyn Port) -> Result<(Forgotten, Option<String>), &'static str> {
    let mut record = match load(backend, owner) {
        Ok(Some((record, _))) => record,
        // In both of these a copy read earlier may still be in memory: it may not sign on either.
        Ok(None) => {
            port.key_changed();
            return Ok((Forgotten::Nothing, None));
        }
        // Damaged: it can sign nothing and names no computer for certain. Only the copy here can go.
        Err(e) if e == BAD_KEY => {
            let gone = remove(backend, owner);
            port.key_changed();
            return gone.map(|()| (Forgotten::Removed, None));
        }
        // The store does not answer. The key stays, but not a copy of it that signs without the store.
        Err(e) => {
            port.key_changed();
            return Err(e);
        }
    };
    // One that waits for the code from the e-mail too: it is not to be enrolled after this.
    if record.enrolled || record.waits_for_code {
        record.enrolled = false;
        record.waits_for_code = false;
        let kept = save(backend, owner, &record);
        // Also when the store did not confirm the mark: it may stand there, so no copy in memory may sign on.
        port.key_changed();
        // Written, but the first look at it got no answer: the second one decides.
        if kept.is_err() && !matches!(load(backend, owner), Ok(Some((r, _))) if !r.enrolled && !r.waits_for_code) {
            return Err(NO_STORE);
        }
    }
    // 409 also means that the server never had it, or closed it before.
    match call(port, "DELETE", format!("/computers/{}", record.computer_id), None, NORMAL).await {
        // The key is dead by now. If only its copy here stays, nothing may go on with it either.
        Some((200 | 409, _)) => Ok((if remove(backend, owner).is_ok() { Forgotten::Removed } else { Forgotten::Unconfirmed }, Some(record.computer_id))),
        _ => Ok((Forgotten::Unconfirmed, Some(record.computer_id))),
    }
}

/// The enrolled identity of this account, if there is one. Sends and creates nothing.
pub fn enrolled(backend: &dyn SecretBackend, owner: &Owner) -> Result<Option<Identity>, &'static str> {
    Ok(load(backend, owner)?.filter(|(r, _)| r.enrolled).map(|(_, me)| me))
}

/// Whether a key stands here that signs nothing any more and is not certainly closed: asking again to
/// forget it finishes that. One that waits for the code from the e-mail is not meant.
pub fn unfinished(backend: &dyn SecretBackend, owner: &Owner) -> Result<bool, &'static str> {
    Ok(load(backend, owner)?.is_some_and(|(r, _)| !r.enrolled && !r.waits_for_code))
}

/// The enrolled identity, enrolling a new key once when there is none.
pub async fn enroll(backend: &dyn SecretBackend, owner: &Owner, port: &dyn Port) -> Result<Identity, &'static str> {
    enroll_with(backend, owner, port, None).await
}

/// [`enroll`] with the code from the e-mail. It counts only for the key that waits for it, is not part
/// of the signed text and is stored nowhere.
pub async fn enroll_with(backend: &dyn SecretBackend, owner: &Owner, port: &dyn Port, code: Option<&str>) -> Result<Identity, &'static str> {
    if code.is_some_and(|c| c.len() != 8 || !c.bytes().all(|b| b.is_ascii_digit())) {
        return Err(CODE_INVALID);
    }
    let mut waiting = None;
    if let Some((record, me)) = load(backend, owner)? {
        if record.enrolled {
            return Ok(me);
        }
        if record.waits_for_code {
            waiting = Some((record, me));
        } else {
            // An earlier reply was lost, so nobody knows whether this key counts: close it for good.
            // 409 also means that the server never had it.
            match call(port, "DELETE", format!("/computers/{}", record.computer_id), None, NORMAL).await {
                Some((200 | 409, _)) => backend.delete(&account(owner)).map_err(|_| NO_STORE)?,
                _ => return Err(UNKNOWN),
            }
        }
    }
    let code = code.filter(|_| waiting.is_some());
    let (mut record, me) = waiting.map_or_else(|| new_key(owner), Ok)?;
    // Stored before it is sent, so a lost reply can never leave an enrolled key nobody can close.
    record.waits_for_code = false;
    save(backend, owner, &record)?;
    let public_key = public_hex(&me.pair);
    let at = port.wall_ms();
    let mut fields = vec![json!(public_key), json!(at)];
    let mut body = json!({ "computerId": me.computer_id, "keyId": me.key_id, "publicKey": public_key, "issuedAtMs": at });
    if port.caller() {
        fields.push(json!("desktop"));
        body["app"] = json!("desktop");
    }
    body["signature"] = json!(me.sign("enroll", &fields).ok_or("signing failed")?);
    if let Some(code) = code {
        body["code"] = json!(code);
    }
    match call(port, "POST", "/enroll".into(), Some(body), NORMAL).await {
        Some((201, v)) if v == json!({ "computerId": me.computer_id, "keyId": me.key_id }) => {}
        // Not a refusal of the key: the same one is sent again with the code.
        Some((409, v)) if v["error"] == "code_required" || v["error"] == "code_invalid" => {
            record.waits_for_code = true;
            save(backend, owner, &record)?;
            return Err(if v["error"] == "code_invalid" { CODE_INVALID } else { CODE_REQUIRED });
        }
        Some((400..=499, _)) => {
            let _ = backend.delete(&account(owner));
            return Err("the server refused to enroll this computer");
        }
        _ => return Err(UNKNOWN),
    }
    // Another copy of the app may have enrolled at the same time: the stored key is the one that counts.
    if load(backend, owner)?.map(|(r, _)| r.computer_id).as_ref() != Some(&me.computer_id) {
        return Err(UNKNOWN);
    }
    record.enrolled = true;
    save(backend, owner, &record).map_err(|_| UNKNOWN)?;
    port.key_changed();
    Ok(me)
}

fn new_key(owner: &Owner) -> Result<(Record, Identity), &'static str> {
    let rng = ring::rand::SystemRandom::new();
    let der = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).map_err(|_| "no key could be made")?;
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, der.as_ref(), &rng).map_err(|_| "no key could be made")?;
    let me = Identity { owner: owner.clone(), computer_id: computer_id_for(owner, &public_hex(&pair)), key_id: random_uuid()?, pair };
    let record = Record {
        v: 1, api: owner.api.clone(), tenant_id: owner.tenant_id.clone(), user_id: owner.user_id.clone(), computer_id: me.computer_id.clone(),
        key_id: me.key_id.clone(), private_key: URL_SAFE_NO_PAD.encode(der.as_ref()), enrolled: false, waits_for_code: false,
    };
    Ok((record, me))
}

/// A key as an enrollment leaves it: its computer, its id and its public half.
#[cfg(test)]
pub(crate) fn enrolled_for_test(backend: &dyn SecretBackend, owner: &Owner) -> (String, String, Vec<u8>) {
    let (mut record, me) = new_key(owner).unwrap();
    record.enrolled = true;
    save(backend, owner, &record).unwrap();
    (me.computer_id, me.key_id, me.pair.public_key().as_ref().to_vec())
}

/// Have a code e-mailed for the key that waits for one. It replaces the code before it.
pub async fn send_code(backend: &dyn SecretBackend, owner: &Owner, port: &dyn Port) -> Result<(), &'static str> {
    let Some((_, me)) = load(backend, owner)?.filter(|(r, _)| r.waits_for_code) else { return Err(NO_CODE) };
    let body = json!({ "computerId": me.computer_id, "publicKey": public_hex(&me.pair) });
    match port.call("POST", "/enroll/code".into(), Some(body), NORMAL).await {
        Some((202, _)) => Ok(()),
        Some((429, _)) => Err(TOO_OFTEN),
        _ => Err(NO_CODE),
    }
}
