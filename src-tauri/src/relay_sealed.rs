//! ONY-15: this computer's identity for sealed companion sessions. OFF without
//! `BRAAVO_SEALED_RELAY=1` in the build. The key is the executor key; it stays in
//! `computer_executor::key`. The webview can name a session, an agreement key and an epoch, never
//! the text that is signed.

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::computer_executor::key::{self, Identity};
use crate::{config_dir, executor_port, make_backend, MAIN_WINDOW_LABEL};

fn on() -> bool {
    option_env!("BRAAVO_SEALED_RELAY") == Some("1")
}
const OFF: &str = "sealed companion sessions are not in this build";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Computer {
    computer_id: String,
    key_id: String,
    public_key: String,
}

/// One key at a time: two starts at once must not enroll two keys.
#[derive(Default)]
pub struct SealedState(tokio::sync::Mutex<()>);

/// The contract's agreement statement (platform docs/relay-sealed-envelope.md) for this computer's
/// own key id, or None when a part could not be one of the relay's.
fn statement(me: &Identity, session: &str, agreement: &str, epoch: u64) -> Option<String> {
    let session_ok = session.len() <= 64
        && session.strip_prefix("sess_").is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
    let agreement_ok = agreement.len() == 43 && agreement.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !session_ok || !agreement_ok || epoch == 0 || epoch > (1 << 53) - 1 {
        return None;
    }
    Some(format!("braavo.relay.agreement.v1\nexecutor.{}.{}\n{agreement}\n{session}\n{epoch}", me.computer_id, me.key_id))
}

/// The enrolled identity of the signed-in account; a first use enrolls it.
#[tauri::command]
pub async fn relay_sealed_identity(app: AppHandle, window: tauri::WebviewWindow, one: State<'_, SealedState>) -> Result<Computer, String> {
    if window.label() != MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    if !on() { return Err(OFF.into()); }
    let _one = one.0.lock().await;
    let dir = config_dir(&app)?;
    let backend = make_backend(&dir);
    let (owner, port) = executor_port(&app, &dir, backend.as_ref(), None)?;
    let me = key::enroll(backend.as_ref(), &owner, &*port).await.map_err(String::from)?;
    Ok(Computer { public_key: me.public_hex(), computer_id: me.computer_id, key_id: me.key_id })
}

/// Bind an agreement key of one session to this computer. `computer_id` is the one the session was
/// started with: after a change of account nothing is signed for the old session.
#[tauri::command]
pub async fn relay_sealed_sign(app: AppHandle, window: tauri::WebviewWindow, computer_id: String, session_id: String, agreement_pub: String, epoch: u64) -> Result<String, String> {
    if window.label() != MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    if !on() { return Err(OFF.into()); }
    let dir = config_dir(&app)?;
    let backend = make_backend(&dir);
    let (owner, _) = executor_port(&app, &dir, backend.as_ref(), None)?;
    let me = key::enrolled(backend.as_ref(), &owner).map_err(String::from)?
        .filter(|me| me.computer_id == computer_id).ok_or("this computer has no key for this account")?;
    let text = statement(&me, &session_id, &agreement_pub, epoch).ok_or("not a relay agreement")?;
    me.sign_text(&text).ok_or_else(|| "signing failed".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_contracts_statement_is_ever_signed() {
        let me = key::test_identity();
        let agreement = "A".repeat(43);
        let kid = format!("executor.{}.{}", me.computer_id, me.key_id);
        assert_eq!(statement(&me, "sess_0-a", &agreement, 7).unwrap(), format!("braavo.relay.agreement.v1\n{kid}\n{agreement}\nsess_0-a\n7"));
        for (session, agreement, epoch) in [
            ("other_1", agreement.as_str(), 7), ("sess_", &agreement, 7), ("sess_1\n2", &agreement, 7),
            ("sess_1", "short", 7), ("sess_1", &"\n".repeat(43), 7), ("sess_1", &agreement, 0), ("sess_1", &agreement, u64::MAX),
        ] {
            assert!(statement(&me, session, agreement, epoch).is_none(), "{session:?} {epoch}");
        }
        let text = statement(&me, "sess_1", &agreement, 1).unwrap();
        assert!(me.signed_text(&text, &me.sign_text(&text).unwrap()));
        assert!(!me.signed_text("another", &me.sign_text(&text).unwrap()));
    }
}
