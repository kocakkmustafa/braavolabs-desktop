//! The code at sign-in (GUV-01). The server answers a right password with a handle; the handle and
//! the code then give the ordinary sign-in answer. The handle stays here, in memory, for the one
//! sign-in that is open: the page sends only the code. It ends with that sign-in, with a new one,
//! with any change of the session and after ten minutes.
use super::*;
use std::time::Instant;

pub(super) const PATH: &str = "/auth/second-step";
const LIFE: Duration = Duration::from_secs(600);
const MAX_HANDLE: usize = 4096;

struct Held {
    handle: String,
    /// The handle goes back only to the API it came from.
    base: Url,
    until: Instant,
}

#[derive(Default)]
struct Open {
    /// Counts sign-ins: an answer that belongs to an older one changes nothing.
    turn: u64,
    held: Option<Held>,
}

/// Never takes another lock, so it may be called while the credential epoch is held.
#[derive(Default)]
pub(super) struct Slot(Mutex<Open>);

impl Slot {
    fn open(&self) -> std::sync::MutexGuard<'_, Open> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Drop what is held and start a new turn.
    pub(super) fn forget(&self) -> u64 {
        let mut open = self.open();
        open.turn += 1;
        open.held = None;
        open.turn
    }

    pub(super) fn current(&self, turn: u64) -> bool {
        self.open().turn == turn
    }

    /// A sign-in was refused: keep the handle of a question, drop one that has run out.
    pub(super) fn refused(&self, turn: u64, base: &Url, status: StatusCode, answer: &Value) {
        let mut open = self.open();
        if open.turn != turn {
            return;
        }
        match answer["code"].as_str() {
            Some("SECOND_STEP_REQUIRED") if status == StatusCode::FORBIDDEN => {
                open.held = answer["details"]["secondStepHandle"]
                    .as_str()
                    .filter(|h| !h.is_empty() && h.len() <= MAX_HANDLE)
                    .map(|h| Held {
                        handle: h.to_owned(),
                        base: base.clone(),
                        until: Instant::now() + LIFE,
                    });
            }
            Some("SECOND_STEP_EXPIRED") => open.held = None,
            _ => {}
        }
    }

    /// What goes to the server for the code the page sent, and the turn it belongs to. Only the
    /// code is taken from the page. `None`: no sign-in at this API is waiting for a code.
    pub(super) fn answer(&self, base: &Url, page: Option<&Value>) -> Option<(u64, Value)> {
        let mut open = self.open();
        let now = Instant::now();
        if open.held.as_ref().is_some_and(|h| h.until <= now) {
            open.held = None;
        }
        let held = open.held.as_ref().filter(|h| same_base(&h.base, base))?;
        let code = page.and_then(|b| b.get("code")).cloned();
        Some((
            open.turn,
            serde_json::json!({ "handle": held.handle, "code": code }),
        ))
    }

    #[cfg(test)]
    pub(super) fn turn(&self) -> u64 {
        self.open().turn
    }

    #[cfg(test)]
    pub(super) fn run_out(&self) {
        if let Some(held) = self.open().held.as_mut() {
            held.until = Instant::now();
        }
    }
}

/// The server's own answer for a handle that has run out; nothing was sent.
pub(super) fn expired() -> ApiResponse {
    let status = StatusCode::BAD_REQUEST;
    ApiResponse {
        status: status.as_u16(),
        status_text: status_text(status),
        headers: HashMap::new(),
        body: serde_json::json!({ "code": "SECOND_STEP_EXPIRED", "error": "This sign-in has expired" })
            .to_string(),
    }
}
