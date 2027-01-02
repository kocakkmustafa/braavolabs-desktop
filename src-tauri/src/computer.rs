//! Plan 5.8: governed computer control (macOS first).
//!
//! The host side of src/computer.ts. The webview asks the gate for approval; this module is
//! the enforcement point:
//! - the never-controllable apps and blocked key combinations (mirrored in computer.ts; a TS
//!   test keeps the lists equal),
//! - the user's allow list (`~/.braavo/computer.json` → `{"allowApps": ["com.apple.Notes"]}`),
//! - the session (started by the user; at most 50 actions and 15 minutes),
//! - bringing the approved app to the front and refusing when it does not stay there,
//! - refusing to type into a password field,
//! - the actual screenshot (`screencapture`, the target app's window only) and input (CGEvent).
//!
//! Screen Recording and Accessibility are the user's to grant in System Settings; the app
//! only reports their state and opens the right pane.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const SESSION_MAX_ACTIONS: u32 = 50;
pub const SESSION_MAX_SECS: u64 = 15 * 60;

pub const BLOCKED_APPS: &[&str] = &[
    "com.apple.systempreferences", "com.apple.Settings", "com.apple.keychainaccess", "com.apple.Passwords",
    "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "org.alacritty", "net.kovidgoyal.kitty",
    "com.mitchellh.ghostty", "com.github.wez.wezterm", "co.zeit.hyper", "com.apple.ScriptEditor2", "com.apple.Automator",
    "com.apple.shortcuts", "com.apple.AppStore", "com.apple.ActivityMonitor", "com.apple.DiskUtility", "com.apple.installer",
    "com.apple.MigrateAssistant", "com.apple.SecurityAgent", "com.apple.loginwindow", "com.apple.LocalAuthentication.UIAgent",
    "com.apple.coreautha", "com.apple.UserNotificationCenter", "com.apple.Passbook",
    "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "com.lastpass.LastPass",
    "com.dashlane.dashlanephonefinal", "org.keepassxc.keepassxc", "com.yubico.yubioath",
    "com.braavolabs.desktop",
];

pub const BROWSER_PREFIXES: &[&str] = &[
    "com.apple.Safari", "com.google.Chrome", "org.mozilla.firefox", "com.microsoft.edgemac", "com.brave.Browser",
    "company.thebrowser.", "com.operasoftware.", "com.vivaldi.", "org.chromium.", "app.zen-browser.",
];

/// Words that mark a finance or identity app (lower-case; matched against bundle id and name).
pub const FINANCE_IDENTITY_WORDS: &[&str] = &[
    "bank", "banka", "wallet", "cüzdan", "cuzdan", "crypto", "kripto", "coin", "paypal", "revolut", "ledger", "trezor",
    "exodus", "kraken", "robinhood", "broker", "borsa", "trading", "edevlet", "e-devlet", "devlet", "identity", "kimlik",
    "passport", "pasaport", "authenticator",
];
/// Whole-word only (they are common inside other words).
pub const FINANCE_IDENTITY_WHOLE: &[&str] = &["wise", "gov"];

pub const BLOCKED_KEYS: &[&str] = &["cmd+space", "ctrl+space", "cmd+alt+escape", "cmd+ctrl+q", "cmd+shift+q", "cmd+alt+shift+q", "cmd+ctrl+power", "cmd+alt+power"];

fn words(s: &str) -> Vec<String> {
    s.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(String::from).collect()
}

/// Why an app can never be controlled (static text for the gate), or None.
pub fn blocked_reason(bundle_id: Option<&str>, name: Option<&str>) -> Option<&'static str> {
    let id = match bundle_id {
        Some(id) if !id.trim().is_empty() => id.trim(),
        _ => return Some("computer control needs the target app"),
    };
    if BLOCKED_APPS.iter().any(|b| b.eq_ignore_ascii_case(id)) {
        return Some("this app cannot be controlled (system, security or Braavolabs itself)");
    }
    if BROWSER_PREFIXES.iter().any(|p| id.starts_with(p)) {
        return Some("web pages are driven only through the Braavo browser, whose URL policy blocks banking, payment and government sites");
    }
    // Windows and Linux have no bundle ids; an app is named after its program there (BIL-10).
    match crate::computer_platform::never(id) {
        Some(true) => return Some("web pages are driven only through the Braavo browser, whose URL policy blocks banking, payment and government sites"),
        Some(false) => return Some("this app cannot be controlled (system, security or Braavolabs itself)"),
        None => {}
    }
    for s in [Some(id), name].into_iter().flatten() {
        let lower = s.to_lowercase();
        if FINANCE_IDENTITY_WORDS.iter().any(|w| lower.contains(w)) || words(s).iter().any(|w| FINANCE_IDENTITY_WHOLE.contains(&w.as_str())) {
            return Some("this looks like a finance or identity app and cannot be controlled");
        }
    }
    None
}

/// The gate's hard-deny for computer.* (before anything is surfaced for approval).
pub fn deny_reason(app: Option<&str>, interact_kind: Option<&str>, value: Option<&str>) -> Option<&'static str> {
    if let Some(r) = blocked_reason(app, None) {
        return Some(r);
    }
    if interact_kind == Some("key") && key_blocked(value.unwrap_or("")) {
        return Some("launcher or log-out key combination blocked");
    }
    None
}

/// A combination of [`BLOCKED_KEYS`] in any spelling: order and letter case do not matter.
pub(crate) fn key_blocked(combo: &str) -> bool {
    let lower = combo.to_ascii_lowercase();
    BLOCKED_KEYS.contains(&lower.as_str()) || parse_combo(&lower).is_some_and(|keys| BLOCKED_KEYS.iter().any(|b| parse_combo(b) == Some(keys)))
}

/// A combination in the one spelling a signed step may use (modifiers in the order cmd, ctrl, alt,
/// shift, then one key), and not a blocked one.
pub fn is_signed_combo(combo: &str) -> bool {
    let key = ["cmd+", "ctrl+", "alt+", "shift+"].iter().fold(combo, |rest, m| rest.strip_prefix(m).unwrap_or(rest));
    key_code(key).is_some() && !key_blocked(combo)
}

/// `{"allowApps": [...]}` from ~/.braavo/computer.json; anything malformed reads as empty.
pub fn parse_allow(text: Option<&str>) -> Vec<String> {
    let v: serde_json::Value = text.and_then(|t| serde_json::from_str(t).ok()).unwrap_or_default();
    v.get("allowApps")
        .and_then(|a| a.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str()).map(|s| s.trim().to_string()).filter(|s| is_bundle_id(s)).take(100).collect())
        .unwrap_or_default()
}

pub fn is_bundle_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 200 && s.contains('.') && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
}

/// The System Settings privacy pane for a permission kind. Anything unknown means Accessibility.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // BRA-544: used only by the macOS path
pub fn settings_anchor(pane: &str) -> &'static str {
    match pane {
        "screen" => "Privacy_ScreenCapture",
        "microphone" => "Privacy_Microphone",
        _ => "Privacy_Accessibility",
    }
}

// ── external request source (BIL-11) ────────────────────────────────────────

/// Where a request from outside the user's own pane says it comes from. The name is the caller's
/// claim, never proof of identity: it only makes the request look different and keeps its reads
/// apart. `deny_unknown_fields` and `valid` keep it to one short printable line.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Sdk,
    Relay,
    Mcp,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExternalSource {
    pub kind: SourceKind,
    pub label: String,
}

impl ExternalSource {
    /// Same rule as `label` in src/computer-external.ts: 1 to 48 ASCII characters, single spaces,
    /// and nothing the audit log would redact as a key.
    pub fn valid(&self) -> bool {
        (1..=48).contains(&self.label.len())
            && self.label.split(' ').all(|w| !w.is_empty() && w.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:@/-".contains(&b)))
            && self.label.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-').all(|run| run.len() < 32 && !run.starts_with("sk-"))
    }
    /// What an external request may ask for (same list as the intake). Every input is checked against
    /// the picture it was chosen on.
    pub fn may(op: &str) -> bool {
        matches!(op, "screenshot" | "click" | "double_click" | "right_click" | "type" | "key" | "scroll")
    }
    /// How the audit log names it, as the intake does.
    pub fn tag(&self) -> String {
        format!("[external {}:{}]", format!("{:?}", self.kind).to_lowercase(), self.label)
    }
    /// Part of the token binding: an approval for one source is not spendable by another or by the pane.
    pub fn binding(&self) -> String {
        format!("external|{:?}|{:?}", self.kind, self.label)
    }
    /// The lines the native approval dialog shows ABOVE the action, so it never looks like a pane
    /// approval. Labels are translated by native_presentation.
    pub fn dialog_lines(&self, is_read: bool) -> Vec<String> {
        let kind = match self.kind {
            SourceKind::Sdk => "SDK",
            SourceKind::Relay => "Relay",
            SourceKind::Mcp => "MCP",
        };
        let mut lines = vec![
            crate::native_presentation::message("en", "external_request").to_string(),
            format!("Claimed source: {kind} \"{}\"", self.label),
        ];
        if is_read {
            lines.push(crate::native_presentation::message("en", "external_read_once").to_string());
        }
        lines
    }
}

// ── session ─────────────────────────────────────────────────────────────────

#[derive(Clone)]
#[cfg_attr(not(native_computer), allow(dead_code))]
pub struct Preview {
    pub app: String,
    pub size: (f64, f64),
    pub captured: Instant,
    pub digest: [u8; 32],
    /// The capture itself, only in the memory of this process and only while the preview counts: what a caret
    /// is measured against (`verify_again`).
    pub png: Vec<u8>,
    /// The title of the window at the moment of the capture: the phone shows it with the picture.
    pub title: String,
    /// The redacted picture of this very capture (computer_frame.rs), the one a phone can approve.
    pub picture: Option<crate::computer_frame::Picture>,
    /// BIL-11: where keys would have gone during this capture. Only for a capture of an outside program.
    pub place: Option<crate::computer_review::Place>,
}

/// How long an input can be chosen on a preview.
#[cfg_attr(not(any(test, native_computer)), allow(dead_code))]
pub const PREVIEW_FOR: std::time::Duration = std::time::Duration::from_secs(60);
/// More than two blinks of a caret of macOS, which is there for half a second in about every second.
#[cfg_attr(not(any(test, native_computer)), allow(dead_code))]
pub const CARET: std::time::Duration = std::time::Duration::from_millis(2400);

/// A capture that stands still: two in a row are the same. A caret fades in and out, and a picture of the
/// fading may never come again. What never stands still gives its last capture, and that is most likely
/// refused later (`verify_again`).
#[cfg(any(test, native_computer))]
pub fn steady(capture: impl Fn() -> Option<Vec<u8>>) -> Option<Vec<u8>> {
    let mut last = capture()?;
    for _ in 0..8 {
        std::thread::sleep(std::time::Duration::from_millis(80));
        let next = capture()?;
        if next == last {
            break;
        }
        last = next;
    }
    Some(last)
}

#[cfg(any(test, native_computer))]
impl Preview {
    // Window Services may report success with transparent black when it
    // cannot read the window. Identical unreadable images are never proof.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))] // Windows: `encode_window`
    pub fn visible(alpha: &[u8]) -> bool {
        alpha.iter().any(|&a| a != 0)
    }

    pub fn fingerprint(png: &[u8]) -> [u8; 32] {
        use sha2::{Digest, Sha256};
        Sha256::digest(png).into()
    }

    // Exact equality is conservative: even encoding differences require a
    // new user selection. Never treat a failed read as an unchanged frame.
    pub fn verify(&self, fresh: Option<&[u8]>) -> Result<(), String> {
        if fresh.is_some_and(|bytes| !bytes.is_empty() && Self::fingerprint(bytes) == self.digest) {
            Ok(())
        } else {
            Err(crate::computer_review::CHANGED.into())
        }
    }

    /// As `verify`, for at most `wait`: the window must show the very same picture once more, byte for byte.
    /// A caret that blinks is gone and comes back, so its window passes at the moment it looks as it did.
    /// Only a difference that is no larger than a caret, and stays at one place, is waited for at all. Every
    /// other one is refused at once, also when it would be gone a moment later.
    /// `fresh` is a new capture, `current` the questions that must hold before each further one.
    pub fn verify_again(&self, wait: std::time::Duration, fresh: impl Fn() -> Option<Vec<u8>>, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
        let end = Instant::now() + wait;
        let (mut shown, mut place) = (None, None);
        loop {
            let now = fresh();
            let same = self.verify(now.as_deref());
            if same.is_ok() || Instant::now() >= end {
                return same;
            }
            if shown.is_none() {
                shown = crate::computer_frame::pixels(&self.png);
            }
            let other = now.as_deref().and_then(crate::computer_frame::pixels);
            let (Some(shown), Some(other)) = (&shown, &other) else { return same };
            let Some(spot) = shown.differs(other) else { return same };
            let all = place.map_or(spot, |p: crate::computer_frame::Spot| p.with(spot));
            if !all.is_caret(shown.scale(self.size)) {
                return same;
            }
            place = Some(all);
            std::thread::sleep(std::time::Duration::from_millis(30));
            current()?;
        }
    }

    /// Is this the capture whose picture the phone approved? `approved` comes from the signed step.
    pub fn is_picture(&self, approved: Option<&str>) -> Result<(), String> {
        match approved {
            Some(hash) if self.picture.as_ref().is_some_and(|p| p.sha256 == hash) => Ok(()),
            _ => Err(crate::computer_review::CHANGED_YES.into()),
        }
    }
}

#[derive(Clone)]
pub struct Session {
    pub id: String,
    pub control_id: String,
    pub manual: bool,
    pub started: Instant,
    pub actions: u32,
    pub read_granted: bool,
    /// BIL-07: whether that read was approved as one in the background. Only such reads need no new yes.
    pub read_behind: bool,
    /// Id of the window the last screenshot showed; click/scroll are bound to it.
    #[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: read only by the macOS path
    pub shot_window: Option<u32>,
    pub preview: Option<Preview>,
    /// Who asked for the last successful screenshot; None is the user's own pane. Its preview and
    /// window serve that source only.
    capture_source: Option<ExternalSource>,
    /// BIL-08: the list of steps already says that a limit ended this session.
    pub limit_listed: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub control_id: String,
    pub manual: bool,
    pub id: String,
    pub actions: u32,
    pub max_actions: u32,
    pub remaining_secs: u64,
    pub read_granted: bool,
    pub read_behind: bool,
    /// What the revision of a capture made now would be, see [`Session::revision`].
    pub revision: u64,
}

impl Session {
    /// The number a phone approval of a click names its capture by. It counts the actions from a
    /// start that comes from the session id, so a capture of another session, which may show another
    /// screen, never has the same number. Below 2^53, for the webview and the platform.
    pub fn revision(&self) -> u64 {
        let id = ring::digest::digest(&ring::digest::SHA256, self.id.as_bytes());
        id.as_ref().iter().take(6).fold(0, |n, b| (n << 8) | u64::from(*b)) + u64::from(self.actions)
    }
    pub fn new(id: String) -> Self {
        Session { control_id: id.clone(), manual: false, id, started: Instant::now(), actions: 0, read_granted: false, read_behind: false, shot_window: None, preview: None, capture_source: None, limit_listed: false }
    }
    // A supervised click consumes exactly one successful capture, including
    // on failure to focus or validate the window. No implicit retry.
    #[cfg(test)]
    pub fn take_preview(&mut self, app: &str, revision: Option<&str>) -> Result<Preview, String> {
        self.take_preview_for(app, revision, None)
    }
    /// As `take_preview`, for a click asked by `source`. The pane needs its session read grant. An
    /// external source needs its own latest capture, which was approved by itself.
    #[cfg(any(test, native_computer))]
    pub fn take_preview_for(&mut self, app: &str, revision: Option<&str>, source: Option<&ExternalSource>) -> Result<Preview, String> {
        self.preview_for(app, revision, source)?;
        self.preview.take().ok_or_else(|| crate::computer_review::CHANGED_NONE.into())
    }
    /// The same capture, only looked at: the dialog says where an input from outside goes.
    pub fn preview_for(&self, app: &str, revision: Option<&str>, source: Option<&ExternalSource>) -> Result<&Preview, String> {
        let Some(frame) = self.preview.as_ref() else {
            return Err(crate::computer_review::CHANGED_NONE.into());
        };
        if frame.captured.elapsed() >= PREVIEW_FOR || frame.app != app
            || revision != Some(self.revision().to_string().as_str()) || self.shot_window.is_none()
            || self.capture_source.as_ref() != source || (source.is_none() && !self.read_granted) {
            return Err(crate::computer_review::CHANGED_NONE.into());
        }
        Ok(frame)
    }
    /// The pane's own capture of `app` that [`Session::take_preview`] would still take, as the platform
    /// names it, with the picture for the phone. It stays where it is.
    pub fn shown(&self, app: &str) -> Option<crate::computer_executor::Shown> {
        let frame = self.preview.as_ref().filter(|f| f.app == app && self.read_granted && self.capture_source.is_none())?;
        let age = Some(frame.captured.elapsed()).filter(|age| *age < Duration::from_secs(60))?;
        let picture = frame.picture.clone()?;
        Some(crate::computer_executor::Shown {
            computer_session_id: self.control_id.clone(), window_id: self.shot_window?, window_title: frame.title.clone(), revision: self.revision(), png_sha256: picture.sha256.clone(),
            points_width: frame.size.0.round() as u32, points_height: frame.size.1.round() as u32, age_ms: age.as_millis() as u64, background: false, picture: Some(picture),
        })
    }
    /// Remember the window of the last screenshot (None after a failed one).
    #[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: used only by the macOS path
    pub fn bind_screenshot(&mut self, window: Option<u32>) {
        self.shot_window = window;
    }
    /// Book one finished action. After a screenshot attempt the binding always follows its
    /// outcome: the new window on success, none after a failure, so a click can never stay
    /// bound to an older image.
    #[cfg(test)]
    pub fn record_action(&mut self, is_read: bool, ok: bool, window: Option<u32>) {
        self.record_action_for(is_read, ok, window, None);
    }
    /// As `record_action`, for an action asked by `source`. An approved external screenshot is one
    /// read: it never opens the session read grant, for the pane or for anyone else.
    #[cfg_attr(not(native_computer), allow(dead_code))]
    pub fn record_action_for(&mut self, is_read: bool, ok: bool, window: Option<u32>, source: Option<&ExternalSource>) {
        self.actions += 1;
        if is_read {
            self.bind_screenshot(if ok { window } else { None });
            self.capture_source = if ok { source.cloned() } else { None };
            if ok && source.is_none() {
                self.read_granted = true;
            }
        }
    }
    /// May this screenshot run without its own token? Only the pane, after its own approved read.
    pub fn read_open_for(&self, source: Option<&ExternalSource>) -> bool {
        source.is_none() && self.read_granted
    }
    /// The window a click or scroll of `source` is bound to: only one that source captured itself.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))]
    pub fn shot_window_for(&self, source: Option<&ExternalSource>) -> Option<u32> {
        if self.capture_source.as_ref() == source { self.shot_window } else { None }
    }
    /// Why the session cannot take another action, or None.
    pub fn exhausted(&self) -> Option<&'static str> {
        if self.started.elapsed() >= Duration::from_secs(SESSION_MAX_SECS) {
            return Some("the computer-control session ended (15 minutes)");
        }
        if self.actions >= SESSION_MAX_ACTIONS {
            return Some("the computer-control session ended (50 actions)");
        }
        None
    }
    pub fn view(&self) -> SessionView {
        SessionView {
            id: self.id.clone(),
            control_id: self.control_id.clone(),
            manual: self.manual,
            actions: self.actions,
            max_actions: SESSION_MAX_ACTIONS,
            remaining_secs: SESSION_MAX_SECS.saturating_sub(self.started.elapsed().as_secs()),
            read_granted: self.read_granted,
            read_behind: self.read_behind,
            revision: self.revision(),
        }
    }
}

// ── supervised effect permit (BIL-02) ───────────────────────────────────────

/// Longest a spend proof may wait between arming and the effect.
pub const PERMIT_MAX_SECS: u64 = 60;
const SETTLED_KEEP: usize = 512; // two ids per effect

/// One approved effect, bound to exactly what the phone approved. Armed only after a trusted
/// spend verifier accepted the signed one-use spend; consumed by exactly one native attempt.
#[derive(Clone, Debug)]
pub struct EffectPermit {
    /// The server's one-use id of this effect (signed in the dispatch).
    pub effect_id: String,
    pub approval_id: String,
    pub action_hash: String,
    pub control_id: String,
    pub app: String,
    pub op: String,
    pub x: Option<i64>,
    pub y: Option<i64>,
    pub value_digest: [u8; 32],
    /// The picture the phone approved (signed in the step). Set for a click, and only there.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))] // compared on the macOS input path
    pub png_sha256: Option<String>,
    /// Where the person was shown that a text, keys or a scroll go. Set for those, and only there.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))] // compared on the macOS input path
    pub place: Option<crate::computer_review::Place>,
    /// BIL-07: the phone was asked for a step that does not take the focus. Never carried out the other way.
    #[cfg_attr(not(any(test, native_computer)), allow(dead_code))] // read on the macOS input path
    pub background: bool,
    pub expires: Instant,
    /// The same end on the wall clock, which also counts while the Mac sleeps.
    pub expires_wall_ms: u64,
}

#[cfg_attr(not(any(test, native_computer)), allow(dead_code))]
pub fn value_digest(value: Option<&str>) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(value.unwrap_or("").as_bytes()).into()
}

impl EffectPermit {
    pub fn deadline(&self) -> crate::computer_dispatch::Deadline {
        crate::computer_dispatch::Deadline { at: self.expires, wall_ms: self.expires_wall_ms }
    }
}

/// The settlement the phone approval is matched against. Typed text never appears.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Settlement {
    pub approval_id: String,
    pub action_hash: String,
    pub applied: bool,
    pub outcome: &'static str,
    /// A fixed sentence, never what was typed: why nothing was sent, when the person can do something.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<&'static str>,
}

#[derive(Default)]
pub struct EffectLedger {
    permit: Option<EffectPermit>,
    settled: Vec<String>,
}

impl EffectLedger {
    /// Arm one permit. Refused while another is pending, for an id already settled, or when
    /// the window is not strictly inside the maximum.
    pub fn arm(&mut self, permit: EffectPermit) -> Result<(), &'static str> {
        let now = Instant::now();
        if permit.effect_id.is_empty() || permit.approval_id.is_empty() || permit.action_hash.is_empty() || permit.control_id.is_empty() {
            return Err("permit is incomplete");
        }
        if permit.expires <= now || permit.expires > now + Duration::from_secs(PERMIT_MAX_SECS) {
            return Err("permit window is invalid");
        }
        if self.permit.as_ref().is_some_and(|p| !p.deadline().passed()) {
            return Err("another effect is pending");
        }
        // An expired, never-taken permit is retired for good, not silently overwritten, and
        // only then is the new id checked, so the same id cannot be re-armed after expiry.
        self.retire();
        if self.settled.contains(&permit.approval_id) {
            return Err("approval already settled");
        }
        if self.settled.contains(&permit.effect_id) {
            return Err("effect already settled");
        }
        self.permit = Some(permit);
        Ok(())
    }

    /// Take the permit for one attempt. It is spent whatever the outcome (match, mismatch or
    /// expiry): no retry, no replay, and the approval id can never be armed again.
    pub fn take(&mut self, control_id: &str, app: &str, op: &str, x: Option<i64>, y: Option<i64>, value: Option<&str>) -> Result<EffectPermit, &'static str> {
        let p = self.permit.take().ok_or("no approved effect")?;
        let live = !p.deadline().passed();
        let same = p.control_id == control_id && p.app == app && p.op == op && p.x == x && p.y == y && p.value_digest == value_digest(value);
        self.mark(&p);
        if !live {
            return Err("approval expired");
        }
        if !same {
            return Err("request differs from the approved effect");
        }
        Ok(p)
    }

    /// Drop any pending permit (Stop, handoff, new session). Marks it settled so it cannot return.
    pub fn retire(&mut self) {
        if let Some(p) = self.permit.take() {
            self.mark(&p);
        }
    }

    /// Retire the pending permit only if it is the one named. A late disarm from an ended turn
    /// must never remove a permit a later turn armed.
    pub fn retire_matching(&mut self, approval_id: &str, action_hash: &str) {
        if self.permit.as_ref().is_some_and(|p| p.approval_id == approval_id && p.action_hash == action_hash) {
            self.retire();
        }
    }

    fn mark(&mut self, p: &EffectPermit) {
        for id in [&p.approval_id, &p.effect_id] {
            if self.settled.len() >= SETTLED_KEEP {
                self.settled.remove(0);
            }
            self.settled.push(id.clone());
        }
    }
}

// ── keys ────────────────────────────────────────────────────────────────────

/// macOS virtual key codes (ANSI layout) for the keys an agent may press.
pub fn key_code(name: &str) -> Option<u16> {
    let letters = [
        ("a", 0), ("s", 1), ("d", 2), ("f", 3), ("h", 4), ("g", 5), ("z", 6), ("x", 7), ("c", 8), ("v", 9), ("b", 11),
        ("q", 12), ("w", 13), ("e", 14), ("r", 15), ("y", 16), ("t", 17), ("1", 18), ("2", 19), ("3", 20), ("4", 21),
        ("6", 22), ("5", 23), ("=", 24), ("9", 25), ("7", 26), ("-", 27), ("8", 28), ("0", 29), ("]", 30), ("o", 31),
        ("u", 32), ("[", 33), ("i", 34), ("p", 35), ("l", 37), ("j", 38), ("'", 39), ("k", 40), (";", 41), ("\\", 42),
        (",", 43), ("/", 44), ("n", 45), ("m", 46), (".", 47), ("`", 50),
        ("return", 36), ("tab", 48), ("space", 49), ("delete", 51), ("backspace", 51), ("escape", 53),
        ("forwarddelete", 117), ("home", 115), ("end", 119), ("pageup", 116), ("pagedown", 121),
        ("left", 123), ("right", 124), ("down", 125), ("up", 126),
        ("f1", 122), ("f2", 120), ("f3", 99), ("f4", 118), ("f5", 96), ("f6", 97), ("f7", 98), ("f8", 100),
    ];
    letters.iter().find(|(n, _)| *n == name).map(|(_, c)| *c)
}

/// "cmd+shift+s" → (modifier flags, key code). Modifiers: cmd, ctrl, alt, shift.
pub fn parse_combo(combo: &str) -> Option<(u64, u16)> {
    let mut flags = 0u64;
    let mut key = None;
    for part in combo.split('+') {
        match part {
            "cmd" => flags |= 0x0010_0000,
            "ctrl" => flags |= 0x0004_0000,
            "alt" => flags |= 0x0008_0000,
            "shift" => flags |= 0x0002_0000,
            other => {
                if key.is_some() {
                    return None;
                }
                key = Some(key_code(other)?);
            }
        }
    }
    key.map(|k| (flags, k))
}

/// Width and height from a PNG's IHDR chunk.
#[cfg_attr(not(native_computer), allow(dead_code))] // BRA-544: used only by the macOS path
pub fn png_size(png: &[u8]) -> Option<(u32, u32)> {
    if png.len() < 24 || &png[1..4] != b"PNG" {
        return None;
    }
    Some((u32::from_be_bytes(png[16..20].try_into().ok()?), u32::from_be_bytes(png[20..24].try_into().ok()?)))
}

// ── Window capture (pure parts) ─────────────────────────────────────────────

/// One entry of the on-screen window list, in points (front-to-back order from the system).
#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: filled only by the macOS path
pub struct WindowInfo {
    pub id: u32,
    pub owner_pid: i32,
    pub layer: i32,
    pub on_screen: bool,
    /// kCGWindowAlpha (1.0 when the system gives none).
    pub alpha: f64,
    /// kCGWindowSharingState: 0 = not shared (cannot be captured).
    pub sharing: i32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// The raw fields of one window-list entry; None where the system gave no value.
#[derive(Clone, Debug, Default)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // YENI-18: filled only by the macOS path
pub struct RawWindow {
    pub id: Option<f64>,
    pub owner_pid: Option<f64>,
    pub layer: Option<f64>,
    pub alpha: Option<f64>,
    pub sharing: Option<f64>,
    pub on_screen: Option<bool>,
    pub bounds: Option<ScreenRect>,
}

/// A window-list entry as a WindowInfo; None without id, owner, layer or bounds. A missing
/// flag takes the value that keeps the window a possible cover: on-screen (the list is
/// on-screen only), opaque (alpha 1.0) and shared.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // YENI-18: used only by the macOS path
pub fn window_from_raw(raw: &RawWindow) -> Option<WindowInfo> {
    let (Some(id), Some(pid), Some(layer), Some((x, y, width, height))) = (raw.id, raw.owner_pid, raw.layer, raw.bounds) else { return None };
    Some(WindowInfo {
        id: id as u32,
        owner_pid: pid as i32,
        layer: layer as i32,
        on_screen: raw.on_screen.unwrap_or(true),
        alpha: raw.alpha.unwrap_or(1.0),
        sharing: raw.sharing.unwrap_or(1.0) as i32,
        x,
        y,
        width,
        height,
    })
}

/// Smallest window edge (points) worth capturing; filters out invisible helper windows.
#[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: used only by the macOS path
const MIN_WINDOW_EDGE: f64 = 40.0;

/// The window to capture: the topmost normal (layer 0), on-screen window owned by one of the
/// target app's processes. None when there is none: the caller must then refuse, never fall
/// back to the whole screen.
#[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: used only by the macOS path
pub fn pick_window(windows: &[WindowInfo], target_pids: &[i32]) -> Option<WindowInfo> {
    windows
        .iter()
        .find(|w| {
            target_pids.contains(&w.owner_pid) && w.layer == 0 && w.on_screen && w.alpha > 0.0 && w.sharing != 0 && w.width >= MIN_WINDOW_EDGE && w.height >= MIN_WINDOW_EDGE
        })
        .cloned()
}

/// A screen rectangle in points: (x, y, width, height).
pub type ScreenRect = (f64, f64, f64, f64);

/// The click/scroll must act on the very window the screenshot showed.
#[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: used only by the macOS path
pub fn check_bound_window(captured: Option<u32>, current_id: u32) -> Result<(), &'static str> {
    if captured == Some(current_id) {
        Ok(())
    } else {
        Err("the target window is not the one in the last screenshot; take a new screenshot")
    }
}

/// The topmost visible window (any layer) at a screen point must be the captured window
/// itself: another app's window, and also another window of the target app that the
/// screenshot did not show (sheet, panel), counts as a cover.
#[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: used only by the macOS path
pub fn check_not_covered(windows: &[WindowInfo], bound_id: u32, sx: f64, sy: f64) -> Result<(), &'static str> {
    let top = windows.iter().find(|w| w.on_screen && w.alpha > 0.0 && sx >= w.x && sx < w.x + w.width && sy >= w.y && sy < w.y + w.height);
    match top {
        Some(w) if w.id == bound_id => Ok(()),
        Some(_) => Err(crate::computer_review::COVERED),
        None => Err("no window at that point; the action was cancelled"),
    }
}

/// Where macOS puts a menu that is open: kCGPopUpMenuWindowLevel of CGWindowLevel.h. That is a pop-up
/// button's list, a context menu, a menu of the menu bar and the completions of a text; a submenu never
/// stands there without the menu it belongs to. Everything else has a level of its own and is no menu:
/// palettes and torn-off menus (3), panels (8, 19), the menu bar and an icon in it (24, 25), overlays
/// (102), tooltips (AppKit gives them 103), help (200).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // only macOS says which window is a menu
pub const MENU_LAYER: i32 = 101;

/// BIL-07: while the process `pid` has a menu open, nothing is done in its windows from behind. The menu
/// has the keyboard, and a person could press nothing beside it without closing it first. An empty list
/// is one that could not be read (something is always on the screen), and then nobody knows.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // only macOS acts in the background
pub fn check_no_menu(windows: &[WindowInfo], pid: i32) -> Result<(), &'static str> {
    no_menu_of(windows, &[pid], crate::computer_review::NOT_BEHIND)
}

/// The same for a step in front: the preview shows the window and no menu, so what was approved is not
/// meant for one. `pids`: every process of the app.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // the drivers of Windows and Linux do not name menus
pub fn check_no_menu_in_front(windows: &[WindowInfo], pids: &[i32]) -> Result<(), &'static str> {
    no_menu_of(windows, pids, crate::computer_review::NO_WINDOW)
}

fn no_menu_of(windows: &[WindowInfo], pids: &[i32], unread: &'static str) -> Result<(), &'static str> {
    if windows.is_empty() {
        return Err(unread);
    }
    let open = |w: &WindowInfo| pids.contains(&w.owner_pid) && w.layer == MENU_LAYER && w.on_screen && w.alpha > 0.0;
    if windows.iter().any(open) { Err(crate::computer_review::MENU_OPEN) } else { Ok(()) }
}

/// Whether a part of a text would choose in a menu instead of being written: a Tab or a line end, each a
/// part of its own (`type_chunks`). In front the letters before it may open a list of completions, and
/// those go on.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn chooses_in_menu(part: &str) -> bool {
    part.chars().any(char::is_control)
}

/// Escape alone closes a menu and chooses nothing in it: the one key that is pressed in front while one is open.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn closes_menu(combo: &str) -> bool {
    parse_combo(&combo.to_ascii_lowercase()) == Some((0, ESCAPE))
}

/// The place of Escape on every Mac keyboard.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const ESCAPE: u16 = 53;

/// The screen point must lie on one of the displays.
#[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: used only by the macOS path
pub fn check_on_screen(screens: &[ScreenRect], sx: f64, sy: f64) -> Result<(), &'static str> {
    if screens.iter().any(|&(x, y, w, h)| sx >= x && sx < x + w && sy >= y && sy < y + h) {
        Ok(())
    } else {
        Err("that point is off the screen; the action was cancelled")
    }
}

/// All checks for one pointer action: same window as the screenshot, the point inside the
/// window and on a display, and nothing of another app on top of it. Returns the screen point.
#[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: used only by the macOS path
pub fn authorize_point(
    frame: &WindowInfo,
    captured: Option<u32>,
    windows: &[WindowInfo],
    screens: &[ScreenRect],
    x: f64,
    y: f64,
) -> Result<(f64, f64), String> {
    check_bound_window(captured, frame.id)?;
    let (sx, sy) = window_point_to_screen(frame, x, y).ok_or_else(|| "the point is outside the target window; the action was cancelled".to_string())?;
    check_on_screen(screens, sx, sy)?;
    check_not_covered(windows, frame.id, sx, sy)?;
    Ok((sx, sy))
}

/// Bring an app to the front and wait until it is there, about two seconds at most. macOS lets only the app in
/// front hand the front on: while another one is there, `app` answers no at once and nothing ever comes. Then
/// this app comes forward first and hands it on, but only in a step a person was `asked` about: a look the
/// session may take by itself takes the keyboard from nobody. `may` is asked last before each of the two.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn forward_through(
    asked: bool,
    may: impl Fn() -> Result<(), String>,
    there: impl Fn() -> bool,
    app: impl Fn() -> bool,
    own: impl Fn() -> bool,
    own_there: impl Fn() -> bool,
    rest: impl Fn(std::time::Duration),
) -> Result<bool, String> {
    let ms = std::time::Duration::from_millis;
    if there() {
        return Ok(true);
    }
    may()?;
    if !app() {
        if !asked {
            return Ok(false);
        }
        may()?;
        if !own() {
            return Ok(false);
        }
        for _ in 0..10 {
            if own_there() { break; }
            rest(ms(50));
        }
        may()?;
        if !app() {
            return Ok(false);
        }
    }
    for _ in 0..15 {
        rest(ms(100));
        if there() {
            // Let the window settle before the event lands.
            rest(ms(150));
            return Ok(true);
        }
    }
    Ok(false)
}

/// Where the Notification Center of macOS keeps its window. While a notification shows, that window is on
/// the screen in full size, also over all the places where nothing is drawn.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const NOTICE_LAYER: i32 = 23;

/// `authorize_point`, but the window of the Notification Center covers only where it takes a click itself.
/// `notices` knows it by its program, never by a name; `hit` is the window macOS would give a click there.
/// A notification at the point, any other window, and an answer that is missing refuse as before.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub fn authorize_beside_notices(
    frame: &WindowInfo,
    captured: Option<u32>,
    windows: &[WindowInfo],
    screens: &[ScreenRect],
    x: f64,
    y: f64,
    notices: impl Fn(i32) -> bool,
    hit: impl Fn(f64, f64) -> Option<u32>,
) -> Result<(f64, f64), String> {
    let all = authorize_point(frame, captured, windows, screens, x, y);
    // The list is not trusted alone: macOS must give the click to this window too.
    if let Ok(point) = &all {
        return if hit(point.0, point.1) == Some(frame.id) { all } else { Err(crate::computer_review::COVERED_HIT.into()) };
    }
    if all.as_ref().err().map(String::as_str) != Some(crate::computer_review::COVERED) {
        return all;
    }
    let rest: Vec<_> = windows.iter().filter(|w| w.layer != NOTICE_LAYER || !notices(w.owner_pid)).cloned().collect();
    let point = authorize_point(frame, captured, &rest, screens, x, y)?;
    if hit(point.0, point.1) == Some(frame.id) { Ok(point) } else { all }
}

/// `screencapture` arguments for one window: no sound, no shadow, PNG, that window id only.
/// Never `-m` (the whole main display).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // YENI-18: used only by the macOS path
pub fn capture_args(window_id: u32, out: &std::path::Path) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = ["-x", "-o", "-t", "png", "-l"].iter().map(Into::into).collect();
    args.push(window_id.to_string().into());
    args.push(out.as_os_str().to_owned());
    args
}

/// A point in the captured window (points, origin at the window's top-left, as in the
/// screenshot divided by its scale) to a screen point. None when the point is outside the
/// window: the action must then be refused.
#[cfg_attr(not(native_computer), allow(dead_code))] // YENI-18: used only by the macOS path
pub fn window_point_to_screen(frame: &WindowInfo, x: f64, y: f64) -> Option<(f64, f64)> {
    if !(x.is_finite() && y.is_finite()) || x < 0.0 || y < 0.0 || x >= frame.width || y >= frame.height {
        return None;
    }
    Some((frame.x + x, frame.y + y))
}

/// A private temp file for one capture: a fresh 0700 directory with an unpredictable
/// 128-bit name, and a 0600 file created exclusively inside it (no symlink followed). Both
/// are removed when this is dropped, on error paths too.
#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // YENI-18: used only by the macOS path
pub struct PrivateTemp {
    dir: std::path::PathBuf,
    file: std::path::PathBuf,
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // YENI-18: used only by the macOS path
impl PrivateTemp {
    pub fn create() -> std::io::Result<Self> {
        Self::create_in(&std::env::temp_dir())
    }

    pub fn create_in(base: &std::path::Path) -> std::io::Result<Self> {
        Self::create_named(base, &random_hex()?)
    }

    fn create_named(base: &std::path::Path, name: &str) -> std::io::Result<Self> {
        Self::create_with(base, name, "shot.png")
    }

    fn create_with(base: &std::path::Path, name: &str, file_name: &str) -> std::io::Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        let dir = base.join(format!("braavo-{name}"));
        // mkdir fails when the name exists (file, directory or symlink): nothing is reused.
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let file = dir.join(file_name);
        let guard = PrivateTemp { dir, file };
        create_private_file(&guard.file)?; // on error `guard` drops and removes the directory
        Ok(guard)
    }

    pub fn path(&self) -> &std::path::Path {
        &self.file
    }

    pub fn read(&self) -> std::io::Result<Vec<u8>> {
        std::fs::read(&self.file)
    }
}

#[cfg(unix)]
impl Drop for PrivateTemp {
    fn drop(&mut self) {
        // Only this private directory: its entries (a side file screencapture left, a symlink,
        // a subdirectory) are removed without following links, then the directory itself.
        if let Ok(entries) = std::fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                match std::fs::symlink_metadata(&path) {
                    Ok(m) if m.is_dir() => {
                        let _ = std::fs::remove_dir_all(&path);
                    }
                    _ => {
                        let _ = std::fs::remove_file(&path);
                    }
                }
            }
        }
        let _ = std::fs::remove_dir(&self.dir);
    }
}

/// 128 random bits as 32 hex characters, from the system random device.
#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // YENI-18: used only by the macOS path
fn random_hex() -> std::io::Result<String> {
    use std::io::Read;
    let mut bytes = [0u8; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Create a new file, mode 0600, failing when the path already exists (also as a symlink).
#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // YENI-18: used only by the macOS path
fn create_private_file(path: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(path).map(|_| ())
}

#[cfg(any(native_computer, test))]
pub(crate) fn type_chunks(text: &str, current: impl Fn() -> Result<(), String>, mut send: impl FnMut(&str) -> Result<(), String>) -> Result<(), String> {
    // A Tab or a line end can move the focus, so it is a part of its own: the check before the next
    // part then sees where the rest would go. macOS takes about 20 UTF-16 units of one event and drops
    // the rest without a word, so a part has at most 16, and a character is never cut in two.
    let mut chunk = String::new();
    let mut units = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        chunk.push(c);
        units += c.len_utf16();
        if c == '\r' && chars.peek() == Some(&'\n') {
            continue; // one line end, not two
        }
        if c.is_control() || chars.peek().map_or(true, |next| next.is_control() || units + next.len_utf16() > 16) {
            current()?; // Keep each key-down/up pair together.
            units = 0;
            send(&std::mem::take(&mut chunk))?;
        }
    }
    Ok(())
}

/// Longer than this without the questions of the caller, and they are asked within a part too.
#[cfg(any(test, not(target_os = "macos")))]
pub(crate) const ASK_AGAIN: std::time::Duration = std::time::Duration::from_millis(500);

/// A text one character at a time, for a system that cannot be held still (Windows). `note` names where the
/// keyboard is before `current` judges that place; `still` asks for every character whether it is there yet,
/// and `go` is the last question, right before `send`. So a focus the app itself moves ends the text, and
/// only a Tab or a line end of the text may move it: the place behind it is noted and judged again. The
/// window in front (`front`) stays the one of the beginning, whatever moves the keyboard.
#[cfg(any(test, target_os = "windows"))]
pub(crate) fn type_each<P, W: PartialEq>(
    text: &str,
    front: impl Fn() -> W,
    note: impl Fn() -> Option<P>,
    current: impl Fn() -> Result<(), String>,
    still: impl Fn(&P) -> Result<(), String>,
    go: impl Fn() -> Result<(), String>,
    send: impl Fn(&str) -> Result<(), String>,
) -> Result<(), String> {
    use crate::computer_review::{rest_refused, MOVED, NO_FIELD};
    let window = front();
    let (place, sent) = (std::cell::RefCell::new(None), std::cell::Cell::new(false));
    let current = || {
        if place.borrow().is_none() {
            *place.borrow_mut() = note();
        }
        current()
    };
    let one = |c: &str| -> Result<(), String> {
        still(place.borrow().as_ref().ok_or(NO_FIELD)?)?;
        if front() != window {
            return Err(MOVED.into());
        }
        go()?;
        send(c)?;
        sent.set(true);
        Ok(())
    };
    type_chunks(text, current, |part| {
        if part.chars().any(char::is_control) {
            one(part)?; // a line end of two characters is one key
            *place.borrow_mut() = None;
            return Ok(());
        }
        let mut asked = std::time::Instant::now();
        for c in part.chars() {
            if asked.elapsed() > ASK_AGAIN {
                current()?;
                asked = std::time::Instant::now();
            }
            one(c.encode_utf8(&mut [0; 4]))?;
        }
        Ok(())
    })
    .map_err(|why| rest_refused(sent.get(), &why))
}

#[cfg(test)]
mod type_each_tests {
    use super::{type_each, ASK_AGAIN};
    use crate::computer_review::{rest_refused, MOVED, NO_FIELD, PART_SENT};
    use std::cell::{Cell, RefCell};

    /// A window with fields: where the keyboard is, and what each field got.
    #[derive(Default)]
    struct Window {
        front: Cell<usize>,
        at: Cell<usize>,
        got: RefCell<[String; 2]>,
        asked: RefCell<Vec<&'static str>>,
        stopped: Cell<bool>,
    }
    impl Window {
        /// `then` is what the app does with a character that arrived.
        fn types(&self, text: &str, then: impl Fn(&str)) -> Result<(), String> {
            let asks = |what| self.asked.borrow_mut().push(what);
            type_each(
                text,
                || self.front.get(),
                || { asks("note"); Some(self.at.get()) },
                || { asks("current"); Ok(()) },
                |was| { asks("still"); if self.at.get() == *was { Ok(()) } else { Err(MOVED.into()) } },
                || { asks("go"); if self.stopped.get() { Err("stopped; nothing was sent".into()) } else { Ok(()) } },
                |c| {
                    asks("send");
                    self.got.borrow_mut()[self.at.get()].push_str(c);
                    then(c);
                    Ok(())
                },
            )
        }
        fn has(&self) -> [String; 2] {
            self.got.borrow().clone()
        }
    }

    #[test]
    fn a_focus_the_app_moves_ends_the_text() {
        // In the middle of a part, at its end, and after the first character of the next one.
        for (after, first) in [("c", "abc"), ("p", "abcdefghijklmnop"), ("q", "abcdefghijklmnopq")] {
            let window = Window::default();
            let end = window.types("abcdefghijklmnopqrstuvwxyz", |c| if c == after { window.at.set(1) });
            assert_eq!(end, Err(format!("{PART_SENT}{MOVED}")), "{after}");
            assert_eq!(window.has(), [first.to_string(), String::new()], "{after}");
        }
    }

    #[test]
    fn a_stop_ends_the_text_at_the_next_character() {
        let window = Window::default();
        let end = window.types("abcdefgh", |c| window.stopped.set(c == "c"));
        assert_eq!(end, Err(format!("{PART_SENT}stopped")));
        assert_eq!(window.has()[0], "abc");
        window.stopped.set(true);
        assert_eq!(window.types("x", |_| ()), Err("stopped; nothing was sent".into()), "nothing went out");
        assert_eq!(window.has()[0], "abc");
    }

    #[test]
    fn every_character_is_sent_whole_with_its_own_questions() {
        let window = Window::default();
        let text = format!("a{}é\r\nb", "😀".repeat(9));
        let sent = RefCell::new(Vec::new());
        window.types(&text, |c| sent.borrow_mut().push(c.to_string())).unwrap();
        assert_eq!(window.has()[0], text);
        let mut whole = vec!["a"];
        whole.extend(["😀"; 9]);
        whole.extend(["é", "\r\n", "b"]);
        assert_eq!(*sent.borrow(), whole);
        let asked = window.asked.borrow();
        for (at, _) in asked.iter().enumerate().filter(|(_, what)| **what == "send") {
            assert_eq!(asked[at - 2..at], ["still", "go"]);
        }
        assert_eq!(asked[..2], ["note", "current"], "noted before it is judged");
    }

    #[test]
    fn only_a_tab_or_a_line_end_of_the_text_may_move_the_keyboard() {
        for key in ["\t", "\n"] {
            let window = Window::default();
            window.types(&format!("name{key}more"), |c| if c == key { window.at.set(1) }).unwrap();
            assert_eq!(window.has(), [format!("name{key}"), "more".into()]);
            let asked = window.asked.borrow();
            assert!(asked.windows(2).filter(|two| *two == ["note", "current"]).count() == 2, "the place behind it is judged too");
        }
    }

    #[test]
    fn a_line_end_or_a_tab_that_opens_another_window_ends_the_text() {
        for key in ["\n", "\r\n", "\t", "e"] {
            let window = Window::default();
            let end = window.types(&format!("name{key}more"), |c| if c == key { window.front.set(1) });
            assert_eq!(end, Err(format!("{PART_SENT}{MOVED}")), "{key:?}");
            let sent = if key == "e" { "name".to_string() } else { format!("name{key}") };
            assert_eq!(window.has()[0], sent, "{key:?}");
        }
    }

    #[test]
    fn a_place_nobody_names_gets_nothing() {
        let end = type_each("a", || (), || None::<()>, || Ok(()), |_| Ok(()), || Ok(()), |_| panic!("nothing to send"));
        assert_eq!(end, Err(NO_FIELD.into()));
    }

    #[test]
    fn slow_answers_bring_the_questions_of_the_caller_back_within_a_part() {
        let asked = Cell::new(0);
        let slow = Cell::new(true);
        let current = || { asked.set(asked.get() + 1); if asked.get() > 1 { Err("gone".into()) } else { Ok(()) } };
        let got = RefCell::new(String::new());
        let end = type_each("abc", || (), || Some(()), current, |_| { if slow.take() { std::thread::sleep(ASK_AGAIN + ASK_AGAIN / 10); } Ok(()) }, || Ok(()), |c| { got.borrow_mut().push_str(c); Ok(()) });
        assert_eq!((end, got.borrow().as_str()), (Err(rest_refused(true, "gone")), "a"));
    }
}

#[test]
fn a_tab_or_a_line_end_is_a_part_of_its_own() {
    let mut sent = Vec::new();
    type_chunks("name\tsecret\n\nx\r\n1234567890123456é", || Ok(()), |s| { sent.push(s.to_string()); Ok(()) }).unwrap();
    assert_eq!(sent, ["name", "\t", "secret", "\n", "\n", "x", "\r\n", "1234567890123456", "é"]);
    let checks = std::cell::Cell::new(0);
    type_chunks("", || { checks.set(checks.get() + 1); Ok(()) }, |_| panic!("nothing to send")).unwrap();
    assert_eq!(checks.get(), 0);
}

#[test]
fn no_part_is_longer_than_one_event_carries() {
    let parts = |text: &str| {
        let mut sent = Vec::new();
        type_chunks(text, || Ok(()), |s| { sent.push(s.to_string()); Ok(()) }).unwrap();
        assert_eq!(sent.concat(), text, "nothing is lost");
        assert!(sent.iter().all(|s| s.encode_utf16().count() <= 16));
        sent.iter().map(|s| s.chars().count()).collect::<Vec<_>>()
    };
    assert_eq!(parts(&"😀".repeat(20)), [8, 8, 4]);
    assert_eq!(parts(&format!("a{}", "😀".repeat(8))), [8, 1], "15 units, a pair is not cut");
    assert_eq!(parts(&"é".repeat(33)), [16, 16, 1]);
}

#[test]
fn computer_stop_between_text_chunks_prevents_further_input() {
    let stopped = std::cell::Cell::new(false);
    let mut sent = Vec::new();
    let result = type_chunks("1234567890123456discard", || {
        if stopped.get() { Err("stopped".into()) } else { Ok(()) }
    }, |s| {
        sent.push(s.to_string());
        stopped.set(true);
        Ok(())
    });
    assert_eq!(sent, ["1234567890123456"]);
    assert!(result.is_err());
}

#[test]
fn supervised_frame_rejects_transparent_or_missing_content() {
    assert!(!Preview::visible(&[0; 256]));
    assert!(!Preview::visible(&[]));
    assert!(Preview::visible(&[0, 255, 255, 0]));
}

/// A window as PNG, from its pixels. None for a picture of one colour: a protected, sleeping or not yet
/// drawn window looks like that, and it proves nothing about what the window shows.
#[cfg(any(test, target_os = "windows", target_os = "linux"))]
pub fn encode_window(rgba: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
    if width == 0 || height == 0 || rgba.len() != width as usize * height as usize * 4 || rgba.chunks_exact(4).all(|p| p == &rgba[..4]) {
        return None;
    }
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.write_header().ok()?.write_image_data(rgba).ok()?;
    Some(out)
}

#[test]
fn a_window_of_one_colour_is_no_picture() {
    assert!(encode_window(&[0, 0, 0, 255].repeat(6), 3, 2).is_none());
    let mut two = [0, 0, 0, 255].repeat(6);
    two[4] = 9;
    assert_eq!(png_size(&encode_window(&two, 3, 2).unwrap()), Some((3, 2)));
    assert!(encode_window(&two, 2, 2).is_none() && encode_window(&[], 0, 0).is_none());
}

// ── Windows host (BIL-10) ───────────────────────────────────────────────────

#[cfg(target_os = "windows")]
#[path = "computer_windows.rs"]
pub mod host;

// ── Linux host (BIL-10), X11 only ───────────────────────────────────────────

#[cfg(target_os = "linux")]
#[path = "computer_x11.rs"]
pub mod host;

// ── macOS host ──────────────────────────────────────────────────────────────

#[cfg(target_os = "macos")]
pub mod host {
    use core_foundation::base::{CFGetTypeID, CFRelease, CFType, CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::number::CFNumber;
    use core_foundation::string::{CFString, CFStringRef};
    use core_graphics::window::{
        copy_window_info, kCGNullWindowID, kCGWindowIsOnscreen, kCGWindowLayer, kCGWindowListExcludeDesktopElements, kCGWindowListOptionOnScreenOnly,
        kCGWindowListOptionIncludingWindow, kCGWindowName, kCGWindowNumber, kCGWindowOwnerPID, kCGWindowBounds, kCGWindowAlpha, kCGWindowSharingState,
    };
    use super::{authorize_beside_notices, capture_args, pick_window, window_from_raw, PrivateTemp, RawWindow, ScreenRect, WindowInfo};
    use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton, EventField, ScrollEventUnit};
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
    use core_graphics::display::CGDisplay;
    use core_graphics::geometry::CGPoint;
    use std::process::Command;
    use std::time::{Duration, Instant};

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
        fn AXUIElementSetMessagingTimeout(element: CFTypeRef, seconds: f32) -> i32;
        fn AXIsProcessTrustedWithOptions(options: CFTypeRef) -> u8;
        fn AXUIElementCreateSystemWide() -> CFTypeRef;
        fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
        fn AXValueGetValue(value: CFTypeRef, kind: u32, out: *mut std::ffi::c_void) -> u8;
        fn AXUIElementCopyAttributeValue(element: CFTypeRef, attribute: CFStringRef, value: *mut CFTypeRef) -> i32;
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> u8;
        fn CGRequestScreenCaptureAccess() -> u8;
        fn CGBitmapContextCreate(data: *mut std::ffi::c_void, width: usize, height: usize, bits: usize,
            stride: usize, space: core_graphics::sys::CGColorSpaceRef, info: u32) -> core_graphics::sys::CGContextRef;
        fn CGContextDrawImage(context: core_graphics::sys::CGContextRef, rect: core_graphics::geometry::CGRect, image: core_graphics::sys::CGImageRef);
        fn CGContextRelease(context: core_graphics::sys::CGContextRef);
    }

    use crate::computer_step::ran;
    /// How long `open` and one picture may take.
    const OPEN: Duration = Duration::from_secs(5);
    const CAPTURE: Duration = Duration::from_secs(10);

    /// No question to an app waits longer than this. It counts for all elements in this process that have no limit
    /// of their own (AXUIElement.h, AXUIElementSetMessagingTimeout).
    pub fn limit_accessibility() {
        // SAFETY: a created element is owned once; nothing is asked of any app.
        unsafe {
            let all = AXUIElementCreateSystemWide();
            if all.is_null() { return; }
            AXUIElementSetMessagingTimeout(all, 2.0);
            CFRelease(all);
        }
    }

    pub fn accessibility_granted() -> bool {
        unsafe { AXIsProcessTrusted() != 0 }
    }
    pub fn screen_granted() -> bool {
        unsafe { CGPreflightScreenCaptureAccess() != 0 }
    }
    /// Ask macOS to list the app in the pane (and show its own prompt once).
    pub fn request_accessibility() -> bool {
        let opts = CFDictionary::from_CFType_pairs(&[(CFString::new("AXTrustedCheckOptionPrompt"), CFBoolean::true_value())]);
        unsafe { AXIsProcessTrustedWithOptions(opts.as_CFTypeRef()) != 0 }
    }
    pub fn request_screen() -> bool {
        unsafe { CGRequestScreenCaptureAccess() != 0 }
    }
    pub fn open_settings(pane: &str) -> Result<(), String> {
        let anchor = super::settings_anchor(pane);
        let mut open = Command::new("/usr/bin/open");
        open.arg(format!("x-apple.systempreferences:com.apple.preference.security?{anchor}"));
        ran(&mut open, OPEN).map(|_| ()).ok_or_else(|| crate::computer_review::SLOW.into())
    }

    /// (bundle id, name) of the frontmost app.
    pub fn frontmost() -> Option<(String, String)> {
        use objc2_app_kit::NSWorkspace;
        let ws = NSWorkspace::sharedWorkspace();
        let app = ws.frontmostApplication()?;
        let id = app.bundleIdentifier().map(|s| s.to_string()).unwrap_or_default();
        let name = app.localizedName().map(|s| s.to_string()).unwrap_or_default();
        Some((id, name))
    }

    /// Regular (Dock) apps that are running: (bundle id, name).
    pub fn running_apps() -> Vec<(String, String)> {
        use objc2_app_kit::{NSApplicationActivationPolicy, NSWorkspace};
        let ws = NSWorkspace::sharedWorkspace();
        let mut out: Vec<(String, String)> = ws
            .runningApplications()
            .iter()
            .filter(|a| a.activationPolicy() == NSApplicationActivationPolicy::Regular)
            .filter_map(|a| Some((a.bundleIdentifier()?.to_string(), a.localizedName().map(|s| s.to_string()).unwrap_or_default())))
            .collect();
        out.sort_by_key(|a| a.1.to_lowercase());
        out.dedup_by(|a, b| a.0 == b.0);
        out
    }

    /// Bring the approved app forward (LaunchServices, no Automation prompt) and wait until
    /// it really is frontmost. False when it does not get there within 1.5 s.
    /// `may` is asked last before that: a Stop can have come while macOS was slow to say what is in front.
    pub fn bring_forward(bundle_id: &str, may: impl Fn() -> Result<(), String>) -> Result<bool, String> {
        if frontmost().map(|(id, _)| id == bundle_id).unwrap_or(false) {
            return Ok(true);
        }
        may()?;
        if !ran(Command::new("/usr/bin/open").args(["-b", bundle_id]), OPEN).is_some_and(|s| s.success()) {
            return Ok(false);
        }
        let until = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < until {
            std::thread::sleep(Duration::from_millis(100));
            if frontmost().map(|(id, _)| id == bundle_id).unwrap_or(false) {
                // Let the window settle before the event lands.
                std::thread::sleep(Duration::from_millis(150));
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// The same for one process: never opens or starts anything. `asked`: see `forward_through`.
    pub fn bring_forward_pid(pid: i32, asked: bool, may: impl Fn() -> Result<(), String>) -> Result<bool, String> {
        use objc2_app_kit::{NSApplicationActivationOptions as Options, NSRunningApplication, NSWorkspace};
        let front = |pid: i32| NSWorkspace::sharedWorkspace().frontmostApplication().is_some_and(|a| a.processIdentifier() == pid);
        let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else { return Ok(false) };
        #[allow(deprecated)] // the only way for an app to come forward by itself; without it macOS refuses
        let own = || NSRunningApplication::currentApplication().activateWithOptions(Options::ActivateIgnoringOtherApps);
        let me = std::process::id() as i32;
        super::forward_through(asked, &may, || front(pid), || app.activateWithOptions(Options::ActivateAllWindows), own, || front(me), std::thread::sleep)
    }

    fn ax_string(el: CFTypeRef, name: &str) -> Option<String> {
        ax_read(el, name).ok().flatten()
    }

    /// As `ax_string`, with the error of macOS.
    fn ax_read(el: CFTypeRef, name: &str) -> Result<Option<String>, i32> {
        let mut v: CFTypeRef = std::ptr::null();
        let attr = CFString::new(name);
        let err = unsafe { AXUIElementCopyAttributeValue(el, attr.as_concrete_TypeRef(), &mut v) };
        if err != 0 {
            return Err(err);
        }
        if v.is_null() {
            return Ok(None);
        }
        Ok(unsafe {
            if CFGetTypeID(v) == CFString::type_id() {
                Some(CFString::wrap_under_create_rule(v as CFStringRef).to_string())
            } else {
                CFRelease(v);
                None
            }
        })
    }

    /// The app did not answer in time (`kAXErrorCannotComplete`). Its silence is no answer.
    const SILENT: i32 = -25204;

    /// Whether an element is a password field; `ask` reads one attribute. `None`: the app did not answer in time.
    pub fn password_field(ask: impl Fn(&str) -> Result<Option<String>, i32>) -> Option<bool> {
        for name in ["AXSubrole", "AXRole"] {
            match ask(name) {
                Err(SILENT) => return None,
                Ok(Some(what)) if what == "AXSecureTextField" => return Some(true),
                _ => {}
            }
        }
        Some(false)
    }

    /// As `password_field`, for an element of an app.
    pub fn is_password_field(el: CFTypeRef) -> Option<bool> {
        password_field(|name| ax_read(el, name))
    }

    /// True when the focused element is a password field, or without Accessibility. An app that does
    /// not name its focused element counts as not secure: a person approved this text here. A signed
    /// effect asks `focused_secure` and refuses that too.
    pub fn focused_is_secure() -> bool {
        !accessibility_granted() || focused_secure().unwrap_or(false)
    }

    /// As `focused_is_secure`; `None` when the system does not name the focused element, or its app
    /// does not answer in time.
    pub fn focused_secure() -> Option<bool> {
        if !accessibility_granted() {
            return None;
        }
        unsafe {
            let sys = AXUIElementCreateSystemWide();
            if sys.is_null() {
                return None;
            }
            let mut focused: CFTypeRef = std::ptr::null();
            let attr = CFString::new("AXFocusedUIElement");
            let err = AXUIElementCopyAttributeValue(sys, attr.as_concrete_TypeRef(), &mut focused);
            CFRelease(sys);
            if err != 0 || focused.is_null() {
                return None;
            }
            let secure = is_password_field(focused);
            CFRelease(focused);
            secure
        }
    }

    /// An attribute that is no text, released when dropped.
    fn ax_value(el: CFTypeRef, name: &str) -> Option<CFType> {
        let mut v: CFTypeRef = std::ptr::null();
        let err = unsafe { AXUIElementCopyAttributeValue(el, CFString::new(name).as_concrete_TypeRef(), &mut v) };
        (err == 0 && !v.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(v) })
    }

    /// Two numbers of an AXValue: a point (kind 1) or a size (kind 2).
    fn ax_pair(el: CFTypeRef, name: &str, kind: u32) -> Option<(f64, f64)> {
        let v = ax_value(el, name)?;
        let mut out = [0f64; 2];
        (unsafe { AXValueGetValue(v.as_CFTypeRef(), kind, out.as_mut_ptr().cast()) } != 0).then_some((out[0], out[1]))
    }

    /// The element that has the focus in the whole system, whatever app is in front: this is where a
    /// key goes. `None`: the system does not name it.
    pub fn system_focus() -> Option<crate::computer_review::Element> {
        if !accessibility_granted() {
            return None;
        }
        let sys = unsafe { AXUIElementCreateSystemWide() };
        if sys.is_null() {
            return None;
        }
        let sys = unsafe { CFType::wrap_under_create_rule(sys) };
        ax_value(sys.as_CFTypeRef(), "AXFocusedUIElement").map(crate::computer_review::Element)
    }

    /// The role and label of a focused element, unless it is the window itself, the element, and the
    /// title of the window it is in.
    pub type Focus = (Option<(String, String)>, crate::computer_review::Element, String);

    /// The element that has the focus in the app of `window`, which need not be in front, with its role
    /// and label. No role and label: the window itself has the focus. An error when the app names no
    /// focus, for a password field, and when the focus is in another window than the one a person is shown.
    pub fn focused_field(window: &WindowInfo) -> Result<Focus, &'static str> {
        use crate::computer_review::{NO_FIELD, NO_WINDOW, PASSWORD};
        if !accessibility_granted() {
            return Err(NO_FIELD);
        }
        let app = unsafe { AXUIElementCreateApplication(window.owner_pid) };
        if app.is_null() {
            return Err(NO_FIELD);
        }
        let app = unsafe { CFType::wrap_under_create_rule(app) };
        let focused = ax_value(app.as_CFTypeRef(), "AXFocusedUIElement").ok_or(NO_FIELD)?;
        let el = focused.as_CFTypeRef();
        let role = ax_string(el, "AXRole").unwrap_or_default();
        // Not known is no yes.
        if is_password_field(el).ok_or(NO_FIELD)? {
            return Err(PASSWORD);
        }
        if role.is_empty() || role == "AXApplication" {
            return Err(NO_FIELD);
        }
        let itself = role == "AXWindow";
        let inside = if itself { focused.clone() } else { ax_value(el, "AXWindow").ok_or(NO_FIELD)? };
        let (at, size) = (ax_pair(inside.as_CFTypeRef(), "AXPosition", 1), ax_pair(inside.as_CFTypeRef(), "AXSize", 2));
        let near = |a: Option<(f64, f64)>, b: (f64, f64)| a.is_some_and(|a| (a.0 - b.0).abs() < 1.0 && (a.1 - b.1).abs() < 1.0);
        if !near(at, (window.x, window.y)) || !near(size, (window.width, window.height)) {
            return Err(NO_WINDOW);
        }
        // The title of the very window with the focus: another one of the same size can lie on top of it.
        let title = ax_string(inside.as_CFTypeRef(), "AXTitle").unwrap_or_default();
        if itself {
            return Ok((None, crate::computer_review::Element(focused), title));
        }
        let named = |name: &str| ax_string(el, name).filter(|t| !t.trim().is_empty());
        let label = named("AXTitle").or_else(|| named("AXDescription")).or_else(|| named("AXPlaceholderValue")).unwrap_or_default();
        let role = named("AXRoleDescription").unwrap_or(role);
        Ok((Some((role, label)), crate::computer_review::Element(focused), title))
    }

    /// The title of one window as the system knows it; empty when it has none.
    pub fn window_title(id: u32) -> String {
        let Some(list) = copy_window_info(kCGWindowListOptionIncludingWindow, id) else { return String::new() };
        list.iter().next().and_then(|item| {
            let d: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(*item as CFDictionaryRef) };
            d.find(unsafe { CFString::wrap_under_get_rule(kCGWindowName) }).and_then(|v| v.downcast::<CFString>()).map(|t| t.to_string())
        }).unwrap_or_default()
    }

    /// Process ids of the running app with this bundle id.
    pub(crate) fn pids_of(bundle_id: &str) -> Vec<i32> {
        use objc2_app_kit::NSWorkspace;
        NSWorkspace::sharedWorkspace()
            .runningApplications()
            .iter()
            .filter(|a| a.bundleIdentifier().map(|s| s.to_string()).as_deref() == Some(bundle_id))
            .map(|a| a.processIdentifier())
            .collect()
    }

    fn num(d: &CFDictionary<CFString, CFType>, key: &str) -> Option<f64> {
        d.find(CFString::new(key))?.downcast::<CFNumber>()?.to_f64()
    }

    /// On-screen windows, front to back, in points.
    pub(crate) fn list_windows() -> Vec<WindowInfo> {
        let opts = kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements;
        let Some(arr) = copy_window_info(opts, kCGNullWindowID) else { return Vec::new() };
        let mut out = Vec::new();
        for item in arr.iter() {
            let d: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(*item as CFDictionaryRef) };
            let key = |k: CFStringRef| unsafe { CFString::wrap_under_get_rule(k) };
            let get = |k: CFStringRef| d.find(key(k)).and_then(|v| v.downcast::<CFNumber>()).and_then(|n| n.to_f64());
            let bounds = d.find(key(unsafe { kCGWindowBounds })).and_then(|v| v.downcast::<CFDictionary>()).and_then(|b| {
                let b: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_get_rule(b.as_concrete_TypeRef()) };
                Some((num(&b, "X")?, num(&b, "Y")?, num(&b, "Width")?, num(&b, "Height")?))
            });
            let raw = RawWindow {
                id: get(unsafe { kCGWindowNumber }),
                owner_pid: get(unsafe { kCGWindowOwnerPID }),
                layer: get(unsafe { kCGWindowLayer }),
                alpha: get(unsafe { kCGWindowAlpha }),
                sharing: get(unsafe { kCGWindowSharingState }),
                on_screen: d.find(key(unsafe { kCGWindowIsOnscreen })).and_then(|v| v.downcast::<CFBoolean>()).map(bool::from),
                bounds,
            };
            if let Some(w) = window_from_raw(&raw) {
                out.push(w);
            }
        }
        out
    }

    /// The target app's topmost normal window; an error (never the whole screen) otherwise.
    pub fn target_window(bundle_id: &str) -> Result<WindowInfo, String> {
        pick_window(&list_windows(), &pids_of(bundle_id)).ok_or_else(|| format!("no visible window of {bundle_id} to capture"))
    }

    #[link(name = "ImageIO", kind = "framework")]
    extern "C" {
        fn CGImageDestinationCreateWithData(data: core_foundation::data::CFMutableDataRef, kind: CFStringRef, count: usize, options: CFDictionaryRef) -> CFTypeRef;
        fn CGImageDestinationAddImage(dest: CFTypeRef, image: CFTypeRef, options: CFDictionaryRef);
        fn CGImageDestinationFinalize(dest: CFTypeRef) -> bool;
    }

    /// The supervised path encodes both frames identically in memory. No
    /// fallback to a display capture, another window or a temporary file.
    pub fn supervised_frame(id: u32) -> Option<Vec<u8>> {
        crate::computer_step::within(CAPTURE, move || frame_now(id))?
    }
    fn frame_now(id: u32) -> Option<Vec<u8>> {
        if screen_granted() { pixels(id) } else { None }
    }
    /// macOS gives a process its own windows without a permission: what the live tests look at.
    pub(crate) fn pixels(id: u32) -> Option<Vec<u8>> {
        use core_foundation::data::{CFData, CFDataCreateMutable};
        use core_graphics::window::{CGWindowListCreateImage, kCGWindowImageBoundsIgnoreFraming, kCGWindowListOptionIncludingWindow};
        use std::ptr::null;
        if id == kCGNullWindowID { return None; }
        // Each non-null Create result is owned once under the CF create rule.
        // The data outlives the encoder and is read only after finalization.
        unsafe {
            let image = CGWindowListCreateImage(core_graphics::display::CGRectNull, kCGWindowListOptionIncludingWindow, id, kCGWindowImageBoundsIgnoreFraming);
            if image.is_null() { return None; }
            let _owner = CFType::wrap_under_create_rule(image.cast());
            // Render only alpha into a zeroed sample. Keep the buffer alive
            // until the context is released; an unsupported draw stays zero.
            use core_graphics::geometry::{CGRect, CGSize};
            let mut alpha = [0u8; 16 * 16];
            const ALPHA_ONLY: u32 = 7;
            let context = CGBitmapContextCreate(alpha.as_mut_ptr().cast(), 16, 16, 8, 16, std::ptr::null_mut(), ALPHA_ONLY);
            if context.is_null() { return None; }
            CGContextDrawImage(context, CGRect::new(&CGPoint::new(0.0, 0.0), &CGSize::new(16.0, 16.0)), image);
            CGContextRelease(context);
            if !super::Preview::visible(&alpha) { return None; }
            let buffer = CFDataCreateMutable(null(), 0);
            if buffer.is_null() { return None; }
            let data = CFData::wrap_under_create_rule(buffer);
            let kind = CFString::new("public.png");
            let encoder = CGImageDestinationCreateWithData(buffer, kind.as_concrete_TypeRef(), 1, null());
            if encoder.is_null() { return None; }
            let encoder = CFType::wrap_under_create_rule(encoder);
            CGImageDestinationAddImage(encoder.as_CFTypeRef(), image.cast(), null());
            if !CGImageDestinationFinalize(encoder.as_CFTypeRef()) { return None; }
            drop(encoder);
            let bytes = data.bytes();
            super::png_size(bytes).filter(|&(w, h)| w > 0 && h > 0)?;
            Some(bytes.to_vec())
        }
    }

    /// A PNG of the target app's window only, through the system `screencapture` tool, and
    /// that window's frame in points. The temp file is private and removed on every path.
    pub fn screenshot_window(bundle_id: &str) -> Result<(Vec<u8>, WindowInfo), String> {
        let win = target_window(bundle_id)?;
        let tmp = PrivateTemp::create().map_err(|e| format!("temp file: {e}"))?;
        let ok = ran(Command::new("/usr/sbin/screencapture").args(capture_args(win.id, tmp.path())), CAPTURE).ok_or(crate::computer_review::SLOW)?.success();
        if !ok {
            return Err("screencapture failed".into());
        }
        let bytes = tmp.read().map_err(|e| e.to_string())?;
        Ok((bytes, win))
    }

    /// Bounds of the active displays, in points.
    pub(crate) fn screens() -> Vec<ScreenRect> {
        CGDisplay::active_displays()
            .unwrap_or_default()
            .into_iter()
            .map(|id| {
                let b = CGDisplay::new(id).bounds();
                (b.origin.x, b.origin.y, b.size.width, b.size.height)
            })
            .collect()
    }

    /// A point in the target window (points) as a screen point. Refused when the window is
    /// not the one the screenshot showed, the point is outside it or off the displays, or
    /// another app's window is on top of the point.
    pub fn window_point(bundle_id: &str, captured: Option<u32>, size: Option<(f64, f64)>, x: f64, y: f64) -> Result<(f64, f64), String> {
        let windows = list_windows();
        let pids = pids_of(bundle_id);
        let win = pick_window(&windows, &pids).ok_or_else(|| format!("no visible window of {bundle_id} to capture"))?;
        if size.is_some_and(|expected| expected != (win.width, win.height)) {
            return Err("window resized since capture".into());
        }
        authorize_beside_notices(&win, captured, &windows, &screens(), x, y, is_notification_center, window_hit)
    }

    /// By the program that runs, on the part of the disk only macOS writes. A name anybody could take.
    pub(super) fn is_notification_center(pid: i32) -> bool {
        const PROGRAM: &[u8] = b"/System/Library/CoreServices/NotificationCenter.app/Contents/MacOS/NotificationCenter";
        let mut path = [0u8; 4096]; // PROC_PIDPATHINFO_MAXSIZE
        // SAFETY: the buffer and its length belong together.
        let n = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
        n > 0 && path.get(..n as usize) == Some(PROGRAM)
    }

    /// The window macOS would give a click at this screen point (from the top left).
    pub(super) fn window_hit(x: f64, y: f64) -> Option<u32> {
        #[allow(deprecated)] // the type of `objc2`, which is no dependency of its own here
        use objc2_foundation::MainThreadMarker;
        // AppKit counts from the bottom left of the main display, and there a window's upper edge is outside
        // of it: a little below the edge is the row that is meant.
        let height = CGDisplay::main().bounds().size.height;
        // SAFETY: a question to the window server that touches no window of ours; it answers on any thread.
        let mtm = unsafe { MainThreadMarker::new_unchecked() };
        let id = objc2_app_kit::NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(objc2_foundation::NSPoint::new(x, height - y - 0.01), 0, mtm);
        u32::try_from(id).ok().filter(|id| *id != 0)
    }

    fn source() -> Result<CGEventSource, String> {
        CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|_| "no event source".to_string())
    }

    pub fn click(x: f64, y: f64, kind: &str, current: impl Fn() -> Result<(), String>) -> Result<(), String> {
        let p = CGPoint::new(x, y);
        let (down, up, button) = if kind == "right_click" {
            (CGEventType::RightMouseDown, CGEventType::RightMouseUp, CGMouseButton::Right)
        } else {
            (CGEventType::LeftMouseDown, CGEventType::LeftMouseUp, CGMouseButton::Left)
        };
        let mv = CGEvent::new_mouse_event(source()?, CGEventType::MouseMoved, p, CGMouseButton::Left).map_err(|_| "mouse event")?;
        current()?;
        mv.set_flags(CGEventFlags::empty()); // not the keys the person holds at this moment
        mv.post(CGEventTapLocation::HID);
        let clicks = if kind == "double_click" { 2 } else { 1 };
        for n in 1..=clicks {
            current()?;
            for t in [down, up] {
                let e = CGEvent::new_mouse_event(source()?, t, p, button).map_err(|_| "mouse event")?;
                e.set_flags(CGEventFlags::empty());
                e.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, n);
                e.post(CGEventTapLocation::HID);
            }
        }
        Ok(())
    }

    /// `before` is asked with each part, right before it is sent.
    pub fn type_text(text: &str, current: impl Fn() -> Result<(), String>, before: impl Fn(&str) -> Result<(), String>) -> Result<(), String> {
        super::type_chunks(text, current, |s| {
            before(s)?;
            for down in [true, false] {
                let e = CGEvent::new_keyboard_event(source()?, 0, down).map_err(|_| "key event")?;
                // A modifier the person holds now would turn the letters into shortcuts.
                e.set_flags(CGEventFlags::empty());
                e.set_string(s);
                e.post(CGEventTapLocation::HID);
            }
            // The app needs a moment to move the focus after a Tab or a line end.
            std::thread::sleep(Duration::from_millis(if s.chars().any(char::is_control) { 60 } else { 8 }));
            Ok(())
        })
    }

    /// One key event of a press, on the kind of keyboard its place was looked up for.
    pub fn key_event(press: crate::computer_keys::Press, down: bool) -> Result<CGEvent, String> {
        let e = CGEvent::new_keyboard_event(source()?, press.code, down).map_err(|_| "key event")?;
        e.set_flags(CGEventFlags::from_bits_truncate(press.flags));
        e.set_integer_value_field(EventField::KEYBOARD_EVENT_KEYBOARD_TYPE, i64::from(press.board));
        Ok(e)
    }

    pub fn key(press: crate::computer_keys::Press) -> Result<(), String> {
        for down in [true, false] {
            let e = key_event(press, down)?;
            e.post(CGEventTapLocation::HID);
        }
        Ok(())
    }

    pub fn scroll(x: f64, y: f64, dx: i32, dy: i32) -> Result<(), String> {
        let mv = CGEvent::new_mouse_event(source()?, CGEventType::MouseMoved, CGPoint::new(x, y), CGMouseButton::Left).map_err(|_| "mouse event")?;
        mv.set_flags(CGEventFlags::empty());
        mv.post(CGEventTapLocation::HID);
        let e = CGEvent::new_scroll_event(source()?, ScrollEventUnit::PIXEL, 2, -dy, -dx, 0).map_err(|_| "scroll event")?;
        e.set_flags(CGEventFlags::empty());
        e.post(CGEventTapLocation::HID);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn permit(secs: u64) -> EffectPermit {
        EffectPermit { effect_id: "e1".into(), approval_id: "a1".into(), action_hash: "h1".into(), control_id: "c1".into(), app: "com.apple.Notes".into(), op: "click".into(), x: Some(4), y: Some(5), value_digest: value_digest(Some("r1")), png_sha256: None, place: None, background: false, expires: Instant::now() + Duration::from_secs(secs), expires_wall_ms: crate::computer_dispatch::wall_ms() + secs * 1000 }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_app_that_does_not_answer_does_not_say_that_its_field_is_no_password_field() {
        let field = |subrole: Result<&str, i32>, role: Result<&str, i32>| host::password_field(|name| if name == "AXSubrole" { subrole } else { role }.map(|s| Some(s.to_string())));
        let (silent, none) = (Err(-25204), Err(-25212));
        assert_eq!(field(Ok("AXSecureTextField"), Ok("AXTextField")), Some(true));
        assert_eq!(field(none, Ok("AXSecureTextField")), Some(true));
        assert_eq!(field(none, Ok("AXTextField")), Some(false), "most fields have no subrole");
        assert_eq!(field(silent, Ok("AXTextField")), None);
        assert_eq!(field(none, silent), None);
    }

    #[test]
    fn a_blocked_combination_is_blocked_in_every_spelling() {
        for combo in ["cmd+alt+shift+q", "alt+cmd+shift+q", "shift+alt+cmd+q", "CMD+Q+shift", "space+cmd", "q+ctrl+cmd", "cmd+cmd+space", "cmd+ctrl+power"] {
            assert!(deny_reason(Some("com.apple.Notes"), Some("key"), Some(combo)).is_some(), "{combo}");
        }
        for combo in ["cmd+s", "cmd+q", "escape", "q", "cmd+shift+s"] {
            assert!(deny_reason(Some("com.apple.Notes"), Some("key"), Some(combo)).is_none(), "{combo}");
        }
    }

    #[test]
    fn a_capture_number_of_one_session_means_nothing_in_the_next() {
        let (mut one, mut two) = (Session::new("cs_1".into()), Session::new("cs_2".into()));
        for s in [&mut one, &mut two] {
            s.record_action(true, true, Some(3));
        }
        assert_eq!((one.actions, two.actions), (1, 1));
        assert!(one.revision() != two.revision() && one.revision() < 1 << 53);
        let first = one.revision();
        one.record_action(true, true, Some(3));
        assert_eq!(one.revision(), first + 1);
        two.preview = Some(Preview { app: "notes".into(), size: (1.0, 1.0), captured: Instant::now(), digest: Preview::fingerprint(b"x"), png: vec![], title: "List".into(), picture: None, place: None });
        assert!(two.take_preview("notes", Some(&first.to_string())).is_err());
        let own = two.revision().to_string();
        // What the platform is told is the capture a click would take, and telling it does not spend it.
        assert_eq!(two.shown("notes"), None, "no picture, no question");
        two.preview.as_mut().unwrap().picture = Some(crate::computer_frame::Picture { png_base64: String::new(), sha256: "c".repeat(64) });
        let shown = two.shown("notes").unwrap();
        assert_eq!((shown.revision.to_string(), shown.window_id, shown.points_width, shown.png_sha256), (own.clone(), 3, 1, "c".repeat(64)));
        assert_eq!(two.shown("mail"), None);
        assert!(two.take_preview("notes", Some(&own)).is_ok());
        assert_eq!(two.shown("notes"), None);
    }

    #[test]
    fn effect_permit_is_one_use_and_bound_to_every_field() {
        let mut l = EffectLedger::default();
        l.arm(permit(30)).unwrap();
        assert!(l.take("c1", "com.apple.Notes", "click", Some(4), Some(5), Some("r1")).is_ok());
        assert_eq!(l.take("c1", "com.apple.Notes", "click", Some(4), Some(5), Some("r1")).unwrap_err(), "no approved effect");
        assert_eq!(l.arm(permit(30)).unwrap_err(), "approval already settled");
        for (c, a, o, x, y, v) in [("c2", "com.apple.Notes", "click", Some(4), Some(5), "r1"), ("c1", "com.apple.Mail", "click", Some(4), Some(5), "r1"), ("c1", "com.apple.Notes", "type", Some(4), Some(5), "r1"), ("c1", "com.apple.Notes", "click", Some(5), Some(5), "r1"), ("c1", "com.apple.Notes", "click", Some(4), None, "r1"), ("c1", "com.apple.Notes", "click", Some(4), Some(5), "r2")] {
            let mut l = EffectLedger::default();
            l.arm(permit(30)).unwrap();
            assert!(l.take(c, a, o, x, y, Some(v)).is_err(), "{c} {a} {o}");
            assert!(l.take("c1", "com.apple.Notes", "click", Some(4), Some(5), Some("r1")).is_err(), "a mismatch spends the permit");
        }
    }

    #[test]
    fn a_permit_does_not_outlive_a_sleep() {
        let mut l = EffectLedger::default();
        let mut p = permit(30);
        p.expires_wall_ms = crate::computer_dispatch::wall_ms();
        l.arm(p).unwrap();
        assert_eq!(l.take("c1", "com.apple.Notes", "click", Some(4), Some(5), Some("r1")).unwrap_err(), "approval expired");
        // Nor does one that was never taken block the next effect after waking up.
        let (mut asleep, mut next) = (permit(30), permit(30));
        (asleep.approval_id, asleep.effect_id) = ("a2".into(), "e2".into());
        asleep.expires_wall_ms = crate::computer_dispatch::wall_ms();
        (next.approval_id, next.effect_id) = ("a3".into(), "e3".into());
        l.arm(asleep).unwrap();
        l.arm(next).unwrap();
    }

    #[test]
    fn one_effect_id_never_arms_twice_under_another_approval() {
        let mut l = EffectLedger::default();
        l.arm(permit(30)).unwrap();
        l.retire();
        let mut again = permit(30);
        again.approval_id = "a2".into();
        assert_eq!(l.arm(again.clone()).unwrap_err(), "effect already settled");
        again.effect_id.clear();
        assert_eq!(l.arm(again).unwrap_err(), "permit is incomplete");
    }

    #[test]
    fn effect_permit_rejects_bad_windows_pending_and_retire() {
        let mut l = EffectLedger::default();
        assert!(l.arm(permit(0)).is_err());
        assert!(l.arm(permit(PERMIT_MAX_SECS + 5)).is_err());
        let mut empty = permit(30);
        empty.approval_id.clear();
        assert!(l.arm(empty).is_err());
        l.arm(permit(30)).unwrap();
        let mut other = permit(30);
        other.approval_id = "a2".into();
        other.effect_id = "e2".into();
        assert_eq!(l.arm(other).unwrap_err(), "another effect is pending");
        l.retire();
        assert!(l.take("c1", "com.apple.Notes", "click", Some(4), Some(5), Some("r1")).is_err());
        assert_eq!(l.arm(permit(30)).unwrap_err(), "approval already settled");
    }

    #[test]
    fn expired_untaken_permit_cannot_be_rearmed_after_a_newer_one() {
        let mut l = EffectLedger::default();
        let mut p = permit(1);
        l.arm(p.clone()).unwrap();
        p.expires = Instant::now() - Duration::from_millis(1);
        l.permit = Some(p);
        let mut next = permit(30);
        next.approval_id = "a2".into();
        next.effect_id = "e2".into();
        l.arm(next).unwrap();
        l.retire();
        assert_eq!(l.arm(permit(30)).unwrap_err(), "approval already settled");
    }

    #[test]
    fn a_late_disarm_only_retires_the_named_permit() {
        let mut l = EffectLedger::default();
        l.arm(permit(30)).unwrap();
        l.retire_matching("a2", "h1");
        l.retire_matching("a1", "other");
        assert!(l.permit.is_some());
        l.retire_matching("a1", "h1");
        assert!(l.permit.is_none());
        assert_eq!(l.arm(permit(30)).unwrap_err(), "approval already settled");
    }

    #[test]
    fn an_expired_untaken_id_cannot_be_rearmed_at_once() {
        let mut l = EffectLedger::default();
        let mut p = permit(1);
        l.arm(p.clone()).unwrap();
        p.expires = Instant::now() - Duration::from_millis(1);
        l.permit = Some(p);
        assert_eq!(l.arm(permit(30)).unwrap_err(), "approval already settled");
    }

    #[test]
    fn expired_permit_never_runs() {
        let mut l = EffectLedger::default();
        let mut p = permit(1);
        l.arm(p.clone()).unwrap();
        p.expires = Instant::now() - Duration::from_millis(1);
        l.permit = Some(p);
        assert_eq!(l.take("c1", "com.apple.Notes", "click", Some(4), Some(5), Some("r1")).unwrap_err(), "approval expired");
    }

    #[test]
    fn blocks_system_security_browsers_finance_and_itself() {
        for id in ["com.apple.Terminal", "com.apple.systempreferences", "com.1password.1password", "com.braavolabs.desktop", "COM.APPLE.KEYCHAINACCESS"] {
            assert!(blocked_reason(Some(id), None).is_some(), "{id}");
        }
        assert!(blocked_reason(Some("com.google.Chrome.canary"), None).unwrap().contains("Braavo browser"));
        assert!(blocked_reason(Some("com.coinbase.app"), None).is_some());
        assert!(blocked_reason(Some("com.example.app"), Some("Ziraat Bankası")).is_some());
        assert!(blocked_reason(Some("uk.gov.verify"), None).is_some());
        assert!(blocked_reason(Some("com.wise.app"), None).is_some());
        assert!(blocked_reason(Some("com.apple.Notes"), Some("Notes")).is_none());
        assert!(blocked_reason(Some("com.example.otherwise"), Some("Otherwise")).is_none());
        assert!(blocked_reason(None, None).is_some());
        assert!(blocked_reason(Some("  "), None).is_some());
    }

    #[test]
    fn maps_each_permission_kind_to_its_settings_pane() {
        assert_eq!(settings_anchor("screen"), "Privacy_ScreenCapture");
        assert_eq!(settings_anchor("microphone"), "Privacy_Microphone");
        assert_eq!(settings_anchor("accessibility"), "Privacy_Accessibility");
        assert_eq!(settings_anchor("anything else"), "Privacy_Accessibility");
    }

    #[test]
    fn denies_launcher_keys_only_for_key_actions() {
        assert!(deny_reason(Some("com.apple.Notes"), Some("key"), Some("cmd+space")).is_some());
        assert!(deny_reason(Some("com.apple.Notes"), Some("key"), Some("cmd+s")).is_none());
        assert!(deny_reason(Some("com.apple.Notes"), Some("type"), Some("cmd+space")).is_none());
    }

    #[test]
    fn reads_the_allow_list_and_drops_junk() {
        assert_eq!(parse_allow(Some(r#"{"allowApps":["com.apple.Notes"," com.apple.TextEdit ","bad id","notadot"]}"#)), vec!["com.apple.Notes", "com.apple.TextEdit"]);
        assert!(parse_allow(Some("not json")).is_empty());
        assert!(parse_allow(None).is_empty());
    }

    #[test]
    fn parses_key_combinations() {
        assert_eq!(parse_combo("cmd+shift+s"), Some((0x0010_0000 | 0x0002_0000, 1)));
        assert_eq!(parse_combo("return"), Some((0, 36)));
        assert_eq!(parse_combo("cmd+s+a"), None);
        assert_eq!(parse_combo("cmd+launchpad"), None);
        assert_eq!(parse_combo("cmd"), None);
    }

    #[test]
    fn session_limits() {
        let mut s = Session::new("cs_1".into());
        assert!(s.exhausted().is_none());
        s.actions = SESSION_MAX_ACTIONS;
        assert!(s.exhausted().unwrap().contains("50 actions"));
        let v = s.view();
        assert_eq!((v.actions, v.max_actions), (50, 50));
    }

    /// Reads the real system (frontmost app, running apps, display, permissions); sends no
    /// input. Run by hand on a Mac: cargo test host_smoke -- --ignored --nocapture
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn host_smoke() {
        let front = host::frontmost();
        let apps = host::running_apps();
        println!("front={front:?} apps={} ax={} screen={} secure={}", apps.len(), host::accessibility_granted(), host::screen_granted(), host::focused_is_secure());
        assert!(front.is_some() && !apps.is_empty());
    }

    fn win(id: u32, pid: i32, layer: i32, on_screen: bool) -> WindowInfo {
        WindowInfo { id, owner_pid: pid, layer, on_screen, alpha: 1.0, sharing: 1, x: 100.0, y: 50.0, width: 800.0, height: 600.0 }
    }

    #[test]
    fn capture_args_name_the_window_and_never_the_whole_display() {
        let args: Vec<String> = capture_args(4242, std::path::Path::new("/p/shot.png")).iter().map(|a| a.to_string_lossy().into_owned()).collect();
        let l = args.iter().position(|a| a == "-l").expect("-l present");
        assert_eq!(args[l + 1], "4242");
        assert!(!args.iter().any(|a| a == "-m"), "{args:?}");
        assert!(args.iter().any(|a| a == "-o") && args.iter().any(|a| a == "-x"));
        assert_eq!(args.last().map(String::as_str), Some("/p/shot.png"));
    }

    #[test]
    fn picks_only_the_target_apps_topmost_normal_window() {
        let list = [win(1, 999, 0, true), win(2, 10, 25, true), win(3, 10, 0, false), win(4, 10, 0, true), win(5, 10, 0, true)];
        assert_eq!(pick_window(&list, &[10]).map(|w| w.id), Some(4));
        assert_eq!(pick_window(&list, &[999]).map(|w| w.id), Some(1));
        assert_eq!(pick_window(&list, &[10, 999]).map(|w| w.id), Some(1));
    }

    #[test]
    fn no_suitable_window_is_an_error_not_a_full_screen_fallback() {
        let list = [win(1, 999, 0, true), win(2, 10, 25, true), win(3, 10, 0, false)];
        assert_eq!(pick_window(&list, &[10]), None); // only a menu-bar-layer and an off-screen window
        assert_eq!(pick_window(&list, &[]), None);
        assert_eq!(pick_window(&list, &[7]), None); // the target app has no window at all
        let mut tiny = win(9, 10, 0, true);
        tiny.width = 1.0;
        assert_eq!(pick_window(&[tiny], &[10]), None);
    }

    #[test]
    fn maps_window_points_to_screen_points_and_refuses_outside() {
        let f = win(1, 10, 0, true); // origin (100, 50), 800 x 600 points
        assert_eq!(window_point_to_screen(&f, 0.0, 0.0), Some((100.0, 50.0)));
        assert_eq!(window_point_to_screen(&f, 400.5, 300.0), Some((500.5, 350.0)));
        assert_eq!(window_point_to_screen(&f, 799.0, 599.0), Some((899.0, 649.0)));
        for (x, y) in [(-1.0, 10.0), (10.0, -0.5), (800.0, 10.0), (10.0, 600.0), (f64::NAN, 1.0), (1.0, f64::INFINITY)] {
            assert_eq!(window_point_to_screen(&f, x, y), None, "{x},{y}");
        }
        // A screenshot pixel (Retina 2x) divided by the scale lands on the same window point.
        let (px, py, scale) = (1600.0_f64, 1200.0_f64, 2.0_f64);
        assert_eq!(window_point_to_screen(&f, px / scale, py / scale), None); // 800,600 = just outside
        assert_eq!(window_point_to_screen(&f, (px - 2.0) / scale, (py - 2.0) / scale), Some((899.0, 649.0)));
    }

    #[cfg(unix)]
    #[test]
    fn temp_capture_names_are_unpredictable_and_distinct() {
        let base = std::env::temp_dir();
        let a = PrivateTemp::create_in(&base).unwrap();
        let b = PrivateTemp::create_in(&base).unwrap();
        let name = |t: &PrivateTemp| t.path().parent().unwrap().file_name().unwrap().to_string_lossy().into_owned();
        assert_ne!(name(&a), name(&b));
        let hex = name(&a).strip_prefix("braavo-").unwrap().to_string();
        assert!(hex.len() >= 32 && hex.chars().all(|c| c.is_ascii_hexdigit()), "{hex}");
    }

    #[cfg(unix)]
    #[test]
    fn temp_capture_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let t = PrivateTemp::create_in(&std::env::temp_dir()).unwrap();
        assert_eq!(std::fs::metadata(t.path()).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(t.path().parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
    }

    #[cfg(unix)]
    #[test]
    fn temp_capture_refuses_a_preexisting_name_or_symlink() {
        let base = std::env::temp_dir().join(format!("braavo-test-{}", random_hex().unwrap()));
        std::fs::create_dir(&base).unwrap();
        // The directory name is taken by a plain file, and by a symlink.
        std::fs::write(base.join("braavo-taken"), b"x").unwrap();
        assert!(PrivateTemp::create_named(&base, "taken").is_err());
        std::os::unix::fs::symlink(base.join("elsewhere"), base.join("braavo-linked")).unwrap();
        assert!(PrivateTemp::create_named(&base, "linked").is_err());
        assert!(!base.join("elsewhere").exists());
        // The file itself: an existing file and a dangling symlink are not reused or followed.
        let f = base.join("f.png");
        std::fs::write(&f, b"keep").unwrap();
        assert!(create_private_file(&f).is_err());
        assert_eq!(std::fs::read(&f).unwrap(), b"keep");
        let l = base.join("l.png");
        std::os::unix::fs::symlink(base.join("target"), &l).unwrap();
        assert!(create_private_file(&l).is_err());
        assert!(!base.join("target").exists());
        for n in ["braavo-taken", "braavo-linked", "f.png", "l.png"] {
            let _ = std::fs::remove_file(base.join(n));
        }
        let _ = std::fs::remove_dir(&base);
    }

    #[cfg(unix)]
    #[test]
    fn temp_capture_is_removed_on_drop_and_on_the_error_path() {
        let (dir, file);
        {
            let t = PrivateTemp::create_in(&std::env::temp_dir()).unwrap();
            dir = t.path().parent().unwrap().to_path_buf();
            file = t.path().to_path_buf();
            assert!(file.exists());
        }
        assert!(!file.exists() && !dir.exists());
        // An early return (error) while the guard is alive still cleans up.
        let seen = std::cell::RefCell::new(None);
        let r: Result<(), String> = (|| {
            let t = PrivateTemp::create_in(&std::env::temp_dir()).map_err(|e| e.to_string())?;
            *seen.borrow_mut() = Some(t.path().parent().unwrap().to_path_buf());
            Err("screencapture failed".into())
        })();
        assert!(r.is_err());
        assert!(!seen.borrow().as_ref().unwrap().exists());
    }

    fn at(id: u32, pid: i32, layer: i32, x: f64, y: f64, w: f64, h: f64) -> WindowInfo {
        WindowInfo { id, owner_pid: pid, layer, on_screen: true, alpha: 1.0, sharing: 1, x, y, width: w, height: h }
    }

    #[test]
    fn actions_are_bound_to_the_captured_window() {
        assert_eq!(check_bound_window(Some(7), 7), Ok(()));
        assert!(check_bound_window(Some(7), 8).unwrap_err().contains("take a new screenshot"));
        assert!(check_bound_window(None, 7).unwrap_err().contains("take a new screenshot"));
    }

    #[test]
    fn a_point_under_another_apps_window_is_refused() {
        // Front to back: a PiP (pid 99, layer 3) over the target's window (pid 10).
        let list = [at(1, 99, 3, 400.0, 300.0, 200.0, 150.0), at(2, 10, 0, 100.0, 50.0, 800.0, 600.0)];
        assert!(check_not_covered(&list, 2, 450.0, 350.0).is_err());
        assert_eq!(check_not_covered(&list, 2, 200.0, 100.0), Ok(()));
        // The target's own sheet/panel on top is NOT the captured window: refused too. An invisible (alpha 0) or off-screen overlay is ignored.
        let mut ghost = at(3, 99, 0, 0.0, 0.0, 2000.0, 2000.0);
        ghost.alpha = 0.0;
        let mut hidden = at(4, 99, 0, 0.0, 0.0, 2000.0, 2000.0);
        hidden.on_screen = false;
        let list2 = [ghost, hidden, at(5, 10, 0, 300.0, 200.0, 300.0, 300.0), at(2, 10, 0, 100.0, 50.0, 800.0, 600.0)];
        assert!(check_not_covered(&list2, 2, 350.0, 250.0).is_err());
        // The captured window itself on top is fine, also when an invisible overlay is above it.
        assert_eq!(check_not_covered(&[list2[0].clone(), list2[1].clone(), list2[3].clone()], 2, 350.0, 250.0), Ok(()));
        // Nothing at the point at all: refuse (fail closed).
        assert!(check_not_covered(&list2, 2, 5000.0, 5000.0).is_err());
    }

    #[test]
    fn an_app_comes_to_the_front_also_while_another_one_is_there() {
        use std::cell::{Cell, RefCell};
        // macOS in small: only the app in front may hand the front on; anybody may come forward itself.
        let run_for = |asked: bool, first: &'static str, stop_after: usize, own_may: bool| {
            let (front, log, times, coming) = (Cell::new(first), RefCell::new(vec![]), Cell::new(0), Cell::new(0));
            let may = || { times.set(times.get() + 1); log.borrow_mut().push("may"); if times.get() > stop_after { Err("stopped".to_string()) } else { Ok(()) } };
            let app = || { log.borrow_mut().push("app"); let ok = front.get() == "me"; if ok { front.set("app"); } ok };
            let own = || { log.borrow_mut().push("own"); if own_may { coming.set(3); } own_may };
            // It answers yes at once and is there a little later, as macOS does it.
            let rest = |_| if coming.get() > 0 { coming.set(coming.get() - 1); if coming.get() == 0 { front.set("me"); } };
            let end = forward_through(asked, may, || front.get() == "app", app, own, || front.get() == "me", rest);
            (end, log.take(), front.get())
        };
        let run = |first, stop_after, own_may| run_for(true, first, stop_after, own_may);
        assert_eq!(run("app", 9, true), (Ok(true), vec![], "app"), "it is there already");
        assert_eq!(run("me", 9, true), (Ok(true), vec!["may", "app"], "app"));
        assert_eq!(run("other", 9, true), (Ok(true), vec!["may", "app", "may", "own", "may", "app"], "app"), "somebody works in another app");
        assert_eq!(run("other", 9, false), (Ok(false), vec!["may", "app", "may", "own"], "other"), "macOS does not let this app forward");
        // Nobody was asked about this step: it comes only when macOS lets it, and this app stays where it is.
        assert_eq!(run_for(false, "other", 9, true), (Ok(false), vec!["may", "app"], "other"));
        assert_eq!(run_for(false, "me", 9, true), (Ok(true), vec!["may", "app"], "app"));
        // A Stop is heard before each of the steps.
        for (after, last) in [(0, "may"), (1, "may"), (2, "may")] {
            let (end, log, front) = run("other", after, true);
            assert_eq!((end, *log.last().unwrap(), log.iter().filter(|l| **l == "may").count()), (Err("stopped".into()), last, after + 1));
            assert_ne!(front, "app");
        }
        // It never gets there: no input, after 1.5 s.
        let slept = Cell::new(0);
        assert_eq!(forward_through(true, || Ok(()), || false, || true, || true, || true, |t| slept.set(slept.get() + t.as_millis())), Ok(false));
        assert_eq!(slept.get(), 1500);
    }

    /// While a notification shows, macOS lays a window as large as the screen over everything.
    #[test]
    fn the_empty_part_of_the_notification_center_covers_nothing() {
        let frame = at(2, 10, 0, 100.0, 50.0, 800.0, 600.0);
        let screens = [(0.0, 0.0, 1710.0, 1112.0)];
        let notice = at(47, 863, NOTICE_LAYER, 0.0, 0.0, 1710.0, 1112.0);
        let ask = |list: &[WindowInfo], hit: Option<u32>| authorize_beside_notices(&frame, Some(2), list, &screens, 10.0, 10.0, |pid| pid == 863, |_, _| hit);
        let covered = || Err(crate::computer_review::COVERED.to_string());
        let list = [notice.clone(), frame.clone()];
        assert_eq!(ask(&list, Some(2)), Ok((110.0, 60.0)));
        assert_eq!(ask(&list, Some(47)), covered(), "the notification itself lies there");
        assert_eq!(ask(&list, Some(9)), covered(), "another window would get the click");
        assert_eq!(ask(&list, None), covered(), "nobody knows");
        assert_eq!(ask(&[WindowInfo { owner_pid: 99, ..notice.clone() }, frame.clone()], Some(2)), covered(), "another program that looks the same");
        assert_eq!(ask(&[WindowInfo { layer: 25, ..notice.clone() }, frame.clone()], Some(2)), covered(), "another layer");
        let real = at(9, 99, 3, 100.0, 50.0, 200.0, 200.0);
        assert_eq!(ask(&[notice.clone(), real.clone(), frame.clone()], Some(2)), covered(), "a real cover below it");
        assert_eq!(ask(&[real, notice.clone(), frame.clone()], Some(2)), covered(), "a real cover above it");
        // Nothing covers it by the list: macOS is asked all the same.
        assert_eq!(ask(std::slice::from_ref(&frame), Some(2)), Ok((110.0, 60.0)));
        for hit in [Some(47), None] { assert_eq!(ask(std::slice::from_ref(&frame), hit), Err(crate::computer_review::COVERED_HIT.to_string()), "{hit:?}: the log tells it from a window of the list"); }
        // The search field of macOS lies on the same layer, belongs to another program and is a real cover, although
        // the app under it stays the one in front.
        let search = at(40, 640, NOTICE_LAYER, 90.0, 40.0, 844.0, 577.0);
        for hit in [Some(2), Some(40)] { assert_eq!(ask(&[search.clone(), frame.clone()], hit), covered(), "{hit:?}"); }
        assert_eq!(ask(&[notice.clone(), search, frame.clone()], Some(2)), covered(), "beside a notification");
        assert!(authorize_beside_notices(&frame, Some(3), &list, &screens, 10.0, 10.0, |_| true, |_, _| Some(2)).unwrap_err().contains("take a new screenshot"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_notification_center_is_known_by_its_program() {
        for pid in [std::process::id() as i32, 1, 0, -1] { assert!(!host::is_notification_center(pid), "{pid}"); }
        assert!(std::path::Path::new("/System/Library/CoreServices/NotificationCenter.app/Contents/MacOS/NotificationCenter").is_file());
        // Far outside every display nothing takes a click, and the question is no harm beside the main thread.
        assert_eq!(std::thread::spawn(|| host::window_hit(-90_000.0, -90_000.0)).join().unwrap(), None);
    }

    /// BIL-07: the menu covers nothing of the point. It is open, and that is enough.
    #[test]
    fn an_open_menu_of_the_app_ends_a_step_in_the_background() {
        use crate::computer_review::{MENU_OPEN, NOT_BEHIND};
        let window = at(1, 10, 0, 0.0, 0.0, 520.0, 612.0);
        let with = |more: &[WindowInfo]| check_no_menu(&[more, std::slice::from_ref(&window)].concat(), 10);
        let menu = at(2, 10, 101, 366.0, 180.0, 134.0, 80.0);
        assert!(check_not_covered(&[menu.clone(), window.clone()], 1, 440.0, 69.0).is_ok(), "the look for covers lets this point pass");
        let open = [
            ("a list, a context menu, one of the menu bar, completions", vec![menu.clone()]),
            ("with a submenu", vec![at(3, 10, 101, 500.0, 200.0, 90.0, 60.0), menu.clone()]),
            ("under a tooltip", vec![at(4, 10, 103, 400.0, 60.0, 80.0, 20.0), menu.clone()]),
            ("fading", vec![WindowInfo { alpha: 0.2, ..menu.clone() }]),
        ];
        for (what, list) in open {
            assert_eq!(with(&list), Err(MENU_OPEN), "{what}");
        }
        assert_eq!(with(&[]), Ok(()));
        for (what, layer) in [("another window", 0), ("a palette or a torn-off menu", 3), ("a panel", 8), ("a utility", 19), ("the menu bar", 24), ("an icon in the menu bar", 25), ("an overlay", 102), ("a tooltip", 103), ("help", 200)] {
            assert_eq!(with(&[at(2, 10, layer, 400.0, 60.0, 80.0, 20.0)]), Ok(()), "{what} is no menu");
        }
        for (what, w) in [("of another app", WindowInfo { owner_pid: 99, ..menu.clone() }), ("not on the screen", WindowInfo { on_screen: false, ..menu.clone() }), ("not to be seen", WindowInfo { alpha: 0.0, ..menu })] {
            assert_eq!(with(&[w]), Ok(()), "a menu {what}");
        }
        assert_eq!(check_no_menu(&[], 10), Err(NOT_BEHIND), "a list that could not be read");
    }

    #[test]
    fn an_open_menu_of_the_app_ends_a_step_in_front() {
        use crate::computer_review::{MENU_OPEN, NO_WINDOW};
        let window = at(1, 10, 0, 100.0, 50.0, 400.0, 300.0);
        let menu = at(2, 10, 101, 366.0, 180.0, 134.0, 80.0);
        let list = [menu, window.clone()];
        assert!(check_not_covered(&list, 1, 110.0, 60.0).is_ok(), "the look for covers lets this point pass");
        assert_eq!(check_no_menu_in_front(&list, &[10]), Err(MENU_OPEN));
        assert_eq!(check_no_menu_in_front(&list, &[7, 10]), Err(MENU_OPEN), "any process of the app");
        assert_eq!(check_no_menu_in_front(&list, &[7]), Ok(()), "of another app");
        assert_eq!(check_no_menu_in_front(&[window], &[10]), Ok(()));
        assert_eq!(check_no_menu_in_front(&[], &[10]), Err(NO_WINDOW), "a list that could not be read");
    }

    #[test]
    fn a_tab_a_line_end_and_every_key_but_escape_could_choose_in_a_menu() {
        for part in ["\t", "\n", "\r\n"] { assert!(chooses_in_menu(part), "{part:?}"); }
        for part in ["name", "a b", "é"] { assert!(!chooses_in_menu(part), "{part}"); }
        for combo in ["escape", "ESCAPE"] { assert!(closes_menu(combo), "{combo}"); }
        for combo in ["return", "down", "space", "tab", "cmd+escape", "shift+escape", "e", ""] { assert!(!closes_menu(combo), "{combo}"); }
    }

    /// The header allows Apple to move the levels, so the number is compared with what this macOS says.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_menu_layer_is_the_one_of_this_macos() {
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGWindowLevelForKey(key: i32) -> i32;
        }
        const POP_UP_MENU: i32 = 11; // kCGPopUpMenuWindowLevelKey
        assert_eq!(unsafe { CGWindowLevelForKey(POP_UP_MENU) }, MENU_LAYER);
    }

    #[test]
    fn a_point_off_every_display_is_refused() {
        let screens = [(0.0, 0.0, 1440.0, 900.0), (1440.0, 0.0, 1920.0, 1080.0)];
        assert_eq!(check_on_screen(&screens, 10.0, 10.0), Ok(()));
        assert_eq!(check_on_screen(&screens, 1500.0, 1000.0), Ok(()));
        assert!(check_on_screen(&screens, 100.0, 950.0).is_err()); // below the small display, left of the big one
        assert!(check_on_screen(&screens, -1.0, 10.0).is_err());
        assert!(check_on_screen(&[], 10.0, 10.0).is_err());
    }

    #[test]
    fn authorize_point_combines_all_checks_and_clips_to_the_display() {
        let frame = at(2, 10, 0, 100.0, 50.0, 800.0, 600.0);
        let list = [frame.clone()];
        let screens = [(0.0, 0.0, 1440.0, 900.0)];
        assert_eq!(authorize_point(&frame, Some(2), &list, &screens, 10.0, 10.0), Ok((110.0, 60.0)));
        assert!(authorize_point(&frame, Some(3), &list, &screens, 10.0, 10.0).is_err()); // other window
        assert!(authorize_point(&frame, Some(2), &list, &screens, 800.0, 10.0).is_err()); // outside the window
        // Window hanging off the display: its off-screen part is refused.
        let off = at(2, 10, 0, 1000.0, 500.0, 800.0, 600.0);
        assert!(authorize_point(&off, Some(2), std::slice::from_ref(&off), &screens, 700.0, 10.0).is_err());
        assert_eq!(authorize_point(&off, Some(2), std::slice::from_ref(&off), &screens, 100.0, 100.0), Ok((1100.0, 600.0)));
    }

    #[test]
    fn authorize_point_refuses_a_point_under_another_apps_window() {
        // Same window as the screenshot, point inside it and on the display: only the cover
        // (another app's window on top of that point) may refuse it.
        let frame = at(2, 10, 0, 100.0, 50.0, 800.0, 600.0);
        let screens = [(0.0, 0.0, 1440.0, 900.0)];
        let list = [at(9, 99, 3, 100.0, 50.0, 200.0, 200.0), frame.clone()];
        assert!(authorize_point(&frame, Some(2), &list, &screens, 10.0, 10.0).unwrap_err().contains("covers"));
        // Beside the cover the same window is fine.
        assert_eq!(authorize_point(&frame, Some(2), &list, &screens, 400.0, 10.0), Ok((500.0, 60.0)));
    }

    #[test]
    fn the_edges_of_a_cover_and_of_the_display_are_exact() {
        // A cover's left and top edges are inside it (half-open: [x, x + w)).
        let list = [at(9, 99, 3, 400.0, 300.0, 200.0, 150.0), at(2, 10, 0, 100.0, 50.0, 800.0, 600.0)];
        assert!(check_not_covered(&list, 2, 400.0, 350.0).is_err()); // left edge
        assert!(check_not_covered(&list, 2, 450.0, 300.0).is_err()); // top edge
        assert_eq!(check_not_covered(&list, 2, 600.0, 350.0), Ok(())); // right edge is outside the cover
        assert_eq!(check_not_covered(&list, 2, 450.0, 450.0), Ok(())); // bottom edge is outside the cover
        // The display's bottom and right edges are off it.
        let screens = [(0.0, 0.0, 1440.0, 900.0)];
        assert_eq!(check_on_screen(&screens, 10.0, 899.0), Ok(()));
        assert!(check_on_screen(&screens, 10.0, 900.0).is_err());
        assert!(check_on_screen(&screens, 1440.0, 10.0).is_err());
    }

    #[test]
    fn a_window_entry_without_flags_still_counts_as_a_cover() {
        let full = RawWindow { id: Some(9.0), owner_pid: Some(99.0), layer: Some(3.0), bounds: Some((400.0, 300.0, 200.0, 150.0)), ..Default::default() };
        let w = window_from_raw(&full).expect("id, owner, layer and bounds are enough");
        assert!(w.on_screen, "a missing on-screen flag counts as on-screen");
        assert_eq!(w.alpha, 1.0, "a missing alpha counts as opaque");
        assert_eq!(w.sharing, 1, "a missing sharing state counts as shared");
        assert_eq!((w.id, w.owner_pid, w.layer, w.x, w.y, w.width, w.height), (9, 99, 3, 400.0, 300.0, 200.0, 150.0));
        // Such an overlay on top of the captured window refuses the point under it.
        let list = [w, at(2, 10, 0, 100.0, 50.0, 800.0, 600.0)];
        assert!(check_not_covered(&list, 2, 450.0, 350.0).is_err());
        // Flags the system does give are kept.
        let hidden = RawWindow { on_screen: Some(false), alpha: Some(0.5), sharing: Some(0.0), ..full.clone() };
        let h = window_from_raw(&hidden).unwrap();
        assert_eq!((h.on_screen, h.alpha, h.sharing), (false, 0.5, 0));
        // Without id, owner, layer or bounds the entry is skipped.
        for raw in [
            RawWindow { id: None, ..full.clone() },
            RawWindow { owner_pid: None, ..full.clone() },
            RawWindow { layer: None, ..full.clone() },
            RawWindow { bounds: None, ..full.clone() },
        ] {
            assert_eq!(window_from_raw(&raw), None, "{raw:?}");
        }
    }

    #[test]
    fn a_failed_screenshot_unbinds_and_an_old_image_click_is_refused() {
        let frame = at(2, 10, 0, 100.0, 50.0, 800.0, 600.0);
        let list = [frame.clone()];
        let screens = [(0.0, 0.0, 1440.0, 900.0)];
        let mut s = Session::new("cs_r".into());
        s.record_action(true, true, Some(2));
        assert_eq!((s.actions, s.read_granted, s.shot_window), (1, true, Some(2)));
        assert!(authorize_point(&frame, s.shot_window, &list, &screens, 10.0, 10.0).is_ok());
        // A click does not touch the binding.
        s.record_action(false, true, None);
        assert_eq!((s.actions, s.shot_window), (2, Some(2)));
        // The next screenshot fails: the binding is cleared, also when a window id came along.
        s.record_action(true, false, Some(2));
        assert_eq!((s.actions, s.shot_window), (3, None));
        assert!(authorize_point(&frame, s.shot_window, &list, &screens, 10.0, 10.0).unwrap_err().contains("take a new screenshot"));
        // A failed first read does not grant reading.
        let mut t = Session::new("cs_f".into());
        t.record_action(true, false, None);
        assert_eq!((t.actions, t.read_granted, t.shot_window), (1, false, None));
    }

    fn sdk(label: &str) -> ExternalSource {
        ExternalSource { kind: SourceKind::Sdk, label: label.into() }
    }
    fn shot() -> Option<Preview> {
        Some(Preview { app: "notes".into(), size: (10.0, 10.0), captured: Instant::now(), digest: Preview::fingerprint(b"a"), png: vec![], title: String::new(), picture: None, place: None })
    }

    #[test]
    fn an_external_screenshot_never_opens_the_read_grant() {
        let agent = sdk("Agent SDK");
        let mut s = Session::new("cs_x".into());
        s.record_action_for(true, true, Some(2), Some(&agent));
        assert_eq!((s.actions, s.read_granted, s.view().read_granted), (1, false, false));
        assert!(!s.read_open_for(None) && !s.read_open_for(Some(&agent)));
        // The pane's own approved read opens it for the pane only, and an external one does not close it.
        s.record_action(true, true, Some(2));
        assert!(s.read_open_for(None) && !s.read_open_for(Some(&agent)));
        s.record_action_for(true, true, Some(2), Some(&agent));
        assert!(s.read_open_for(None));
    }

    /// Pictures one after the other, the last one again and again; and how often one was taken.
    fn film<'a>(pictures: &'a [Vec<u8>], taken: &'a std::cell::Cell<usize>) -> impl Fn() -> Option<Vec<u8>> + 'a {
        move || {
            let at = taken.replace(taken.get() + 1);
            Some(pictures[at.min(pictures.len() - 1)].clone())
        }
    }

    /// A white window of 200 x 100 points on a screen with two pixels per point, with these grey boxes (in points).
    fn drawn(boxes: &[(u32, u32, u32, u32, u8)]) -> Vec<u8> {
        crate::computer_frame::tests::capture(400, 200, png::ColorType::Rgba, |x, y| {
            let on = boxes.iter().rev().find(|b| (b.0 * 2..(b.0 + b.2) * 2).contains(&x) && (b.1 * 2..(b.1 + b.3) * 2).contains(&y));
            let grey = on.map_or(255, |b| b.4);
            vec![grey, grey, grey, 255]
        })
    }

    #[test]
    fn a_blinking_caret_is_waited_out_and_every_other_difference_is_refused() {
        type Box = (u32, u32, u32, u32, u8);
        let wait = Duration::from_millis(400);
        let (text, caret): (Box, Box) = ((10, 10, 60, 16, 0), (72, 9, 2, 18, 0));
        let approved = drawn(&[text, caret]);
        let seen = Preview { digest: Preview::fingerprint(&approved), png: approved.clone(), size: (200.0, 100.0), ..shot().unwrap() };
        let ask = |pictures: &[Vec<u8>]| {
            let taken = std::cell::Cell::new(0);
            (seen.verify_again(wait, film(pictures, &taken), || Ok(())), taken.get())
        };
        assert_eq!(ask(std::slice::from_ref(&approved)), (Ok(()), 1));
        // The caret is gone, or fades, and comes back: only the very same picture passes.
        let (gone, fading) = (drawn(&[text]), drawn(&[text, (72, 9, 2, 18, 120)]));
        assert_eq!(ask(&[gone.clone(), fading, approved.clone()]), (Ok(()), 3));
        // It never comes back: refused, after the wait.
        let (end, taken) = ask(std::slice::from_ref(&gone));
        assert!(end.is_err() && taken > 2);
        // Something else changed. It is refused at once, and also when the approved picture would come right
        // after it: a page that changes back and forth, a dialog that was there for a moment.
        for (name, other) in [
            ("another digit", drawn(&[text, (30, 12, 6, 10, 255), caret])),
            ("a moved button", drawn(&[(12, 10, 60, 16, 0), caret])),
            ("a dialog of the same size", drawn(&[(0, 0, 200, 100, 90)])),
            ("a caret at another place", drawn(&[text, (92, 9, 2, 18, 0)])),
            ("a line longer than a caret", drawn(&[text, caret, (100, 10, 2, 41, 0)])),
            ("a line wider than a caret", drawn(&[text, caret, (100, 10, 5, 10, 0)])),
            ("another size", crate::computer_frame::tests::capture(402, 200, png::ColorType::Rgba, |_, _| vec![255; 4])),
            ("no picture at all", vec![]),
            ("not to be read", b"other".to_vec()),
        ] {
            assert_eq!(ask(&[other.clone(), approved.clone()]), (Err("preview changed".into()), 1), "{name}");
            // Behind a caret that blinked first it is no different.
            assert_eq!(ask(&[gone.clone(), other, approved.clone()]), (Err("preview changed".into()), 2), "{name}");
        }
        // Two small things at two places are no caret, whichever is seen first.
        let there = drawn(&[text, caret, (150, 60, 2, 10, 0)]);
        assert_eq!(ask(&[gone.clone(), there, approved.clone()]).0, Err("preview changed".into()));
        // No capture is no picture, and a Stop ends the waiting at once.
        assert!(seen.verify_again(wait, || None, || Ok(())).is_err());
        let (taken, film_of) = (std::cell::Cell::new(0), [gone]);
        assert_eq!(seen.verify_again(Duration::from_secs(60), film(&film_of, &taken), || Err("stopped".into())), Err("stopped".into()));
        assert_eq!(taken.get(), 1);
        assert_eq!(CARET, Duration::from_millis(2400), "two blinks, and no longer");
        assert_eq!(include_str!("lib.rs").matches("frame.verify_again(computer::CARET, || host::supervised_frame(window), current)").count(), 1);
    }

    #[test]
    fn the_first_picture_is_not_one_of_a_caret_that_fades() {
        let taken = std::cell::Cell::new(0);
        assert_eq!(steady(film(&["|", ".", " ", " ", "|"].map(|p| p.as_bytes().to_vec()), &taken)).unwrap(), b" ");
        assert_eq!(taken.get(), 4);
        assert_eq!(steady(|| None), None);
        // What never stands still: the last one, after a fixed number.
        let (all, taken) = ((0..50).map(|n| n.to_string().into_bytes()).collect::<Vec<_>>(), std::cell::Cell::new(0));
        assert_eq!(steady(film(&all, &taken)).unwrap(), b"8");
    }

    /// What lies over the point is asked before the picture is compared, and once more behind that wait:
    /// a click under a notification hears that something is there, and one that came meanwhile stops it.
    #[test]
    fn the_cover_is_asked_before_the_picture_and_after_it() {
        let lib = include_str!("lib.rs");
        let click = lib.split_once("\"click\" | \"double_click\" | \"right_click\" => {").unwrap().1.split_once("\"type\" => {").unwrap().0;
        let at: Vec<usize> = click.match_indices("locate()?").map(|(at, _)| at).collect();
        let (picture, begin) = (click.find("same_picture()?;").unwrap(), click.find("may_begin()?;").unwrap());
        assert_eq!(at.len(), 3);
        assert!(at[1] < picture && picture < at[2] && at[2] < begin);
        assert!(click.contains("let locate = || deliver.window_point("));
        assert_eq!(click.matches("same_picture").count(), 1);
    }

    #[test]
    fn a_capture_serves_only_the_source_that_asked_for_it() {
        let (agent, other) = (sdk("Agent SDK"), sdk("Other"));
        let relay = ExternalSource { kind: SourceKind::Relay, label: "Agent SDK".into() };
        let mut s = Session::new("cs_y".into());
        let base = s.revision();
        let rev = |n: u64| (base + n).to_string();
        s.record_action(true, true, Some(1)); // the pane holds the read grant all along
        s.record_action_for(true, true, Some(2), Some(&agent));
        s.preview = shot();
        for wrong in [None, Some(&other), Some(&relay)] {
            assert_eq!(s.take_preview_for("notes", Some(rev(2).as_str()), wrong).err().as_deref(), Some(crate::computer_review::CHANGED_NONE));
            assert_eq!(s.shot_window_for(wrong), None);
        }
        assert_eq!(s.shot_window_for(Some(&agent)), Some(2));
        assert!(s.take_preview_for("notes", Some(rev(1).as_str()), Some(&agent)).is_err());
        assert!(s.take_preview_for("notes", Some(rev(2).as_str()), Some(&agent)).is_ok());
        assert!(s.take_preview_for("notes", Some(rev(2).as_str()), Some(&agent)).is_err(), "one click per capture");
        // The pane's capture is not usable by an external request.
        s.record_action(true, true, Some(3));
        s.preview = shot();
        assert!(s.take_preview_for("notes", Some(rev(3).as_str()), Some(&agent)).is_err());
        assert_eq!((s.shot_window_for(Some(&agent)), s.shot_window_for(None)), (None, Some(3)));
        assert!(s.take_preview("notes", Some(rev(3).as_str())).is_ok());
        // A failed external screenshot leaves nothing to click on.
        s.record_action_for(true, false, Some(4), Some(&agent));
        assert_eq!((s.shot_window_for(Some(&agent)), s.shot_window_for(None)), (None, None));
    }

    #[test]
    fn an_external_click_works_without_the_pane_read_grant() {
        let agent = sdk("Agent SDK");
        let mut s = Session::new("cs_z".into());
        let base = s.revision();
        let rev = |n: u64| (base + n).to_string();
        s.record_action_for(true, true, Some(2), Some(&agent));
        s.preview = shot();
        assert!(s.take_preview("notes", Some(rev(1).as_str())).is_err());
        assert!(s.take_preview_for("notes", Some(rev(1).as_str()), Some(&agent)).is_ok());
        assert!(!s.read_granted);
    }

    #[test]
    fn external_source_is_one_short_printable_line() {
        for ok in ["Agent SDK", "a", "org/tool:1.2@x-y_z", &"a".repeat(31), &format!("{} {}", "a".repeat(31), "b".repeat(16))] {
            assert!(sdk(ok).valid(), "{ok}");
        }
        for bad in ["", " a", "a ", "a  b", "a\nb", "a\tb", "ev\u{202E}il", "ş", "a\"b", "sk-agent", &"a".repeat(32), &format!("{} {}", "a".repeat(31), "b".repeat(17))] {
            assert!(!sdk(bad).valid(), "{bad:?}");
        }
        let parse = |s: &str| serde_json::from_str::<ExternalSource>(s);
        for (text, kind, shown) in [("sdk", SourceKind::Sdk, "SDK"), ("relay", SourceKind::Relay, "Relay"), ("mcp", SourceKind::Mcp, "MCP")] {
            let source = parse(&format!(r#"{{"kind":"{text}","label":"Agent SDK"}}"#)).unwrap();
            assert_eq!(source, ExternalSource { kind, label: "Agent SDK".into() });
            assert_eq!(source.dialog_lines(false)[1], format!("Claimed source: {shown} \"Agent SDK\""));
        }
        assert!(["screenshot", "click", "type", "key", "scroll", "double_click", "right_click"].into_iter().all(ExternalSource::may));
        assert!(!["", "step", "drag"].into_iter().any(ExternalSource::may));
        assert_eq!(sdk("Agent SDK").tag(), "[external sdk:Agent SDK]");
        for bad in [r#"{"kind":"pane","label":"a"}"#, r#"{"kind":"SDK","label":"a"}"#, r#"{"label":"a"}"#, r#"{"kind":"sdk"}"#, r#"{"kind":"sdk","label":"a","trusted":true}"#, r#""sdk""#] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_dialog_names_the_external_source_and_the_binding_tells_sources_apart() {
        let agent = sdk("Agent SDK");
        let read = agent.dialog_lines(true);
        assert_eq!(read, ["Request from outside this app, not from your own computer-control pane.", "Claimed source: SDK \"Agent SDK\"", "This approval covers one screenshot only."]);
        assert_eq!(agent.dialog_lines(false), read[..2]);
        let tr = crate::native_presentation::body("tr", &read.join("\n"));
        assert!(tr.ends_with("yalnızca tek bir ekran görüntüsü içindir.") && tr.contains("Beyan edilen kaynak: SDK \"Agent SDK\""), "{tr}");
        let relay = ExternalSource { kind: SourceKind::Relay, ..agent.clone() };
        assert_ne!(agent.binding(), relay.binding());
        assert_ne!(agent.binding(), sdk("Agent").binding());
    }

    #[test]
    fn invisible_and_unshared_windows_are_never_picked() {
        let mut ghost = win(1, 10, 0, true);
        ghost.alpha = 0.0;
        let mut unshared = win(2, 10, 0, true);
        unshared.sharing = 0;
        let ok = win(3, 10, 0, true);
        assert_eq!(pick_window(&[ghost.clone(), unshared.clone(), ok], &[10]).map(|w| w.id), Some(3));
        assert_eq!(pick_window(&[ghost, unshared], &[10]), None);
    }

    #[cfg(unix)]
    #[test]
    fn drop_removes_the_private_directory_contents_without_following_symlinks() {
        let outside = std::env::temp_dir().join(format!("braavo-test-out-{}", random_hex().unwrap()));
        std::fs::write(&outside, b"keep").unwrap();
        let dir;
        {
            let t = PrivateTemp::create_in(&std::env::temp_dir()).unwrap();
            dir = t.path().parent().unwrap().to_path_buf();
            std::fs::write(dir.join("side.png"), b"x").unwrap(); // a side file screencapture might leave
            std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();
            std::fs::create_dir(dir.join("sub")).unwrap();
            std::fs::write(dir.join("sub").join("inner"), b"y").unwrap();
        }
        assert!(!dir.exists(), "directory must be gone");
        assert_eq!(std::fs::read(&outside).unwrap(), b"keep");
        let _ = std::fs::remove_file(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn create_named_cleans_up_when_the_file_cannot_be_created() {
        let base = std::env::temp_dir().join(format!("braavo-test-{}", random_hex().unwrap()));
        std::fs::create_dir(&base).unwrap();
        // The file name points into a directory that does not exist: file creation fails.
        assert!(PrivateTemp::create_with(&base, "x", "missing/shot.png").is_err());
        assert!(!base.join("braavo-x").exists(), "the guard must remove the directory it made");
        // A pre-existing directory of that name is not ours: it fails at mkdir and is left alone.
        std::fs::create_dir(base.join("braavo-y")).unwrap();
        std::fs::write(base.join("braavo-y").join("mine"), b"z").unwrap();
        assert!(PrivateTemp::create_named(&base, "y").is_err());
        assert!(base.join("braavo-y").join("mine").exists());
        let _ = std::fs::remove_file(base.join("braavo-y").join("mine"));
        let _ = std::fs::remove_dir(base.join("braavo-y"));
        let _ = std::fs::remove_dir(&base);
    }

    #[test]
    fn a_failed_screenshot_clears_the_bound_window() {
        let mut s = Session::new("cs_t".into());
        s.shot_window = Some(5);
        s.bind_screenshot(None);
        assert_eq!(s.shot_window, None);
        s.bind_screenshot(Some(9));
        assert_eq!(s.shot_window, Some(9));
    }

    #[test]
    fn reads_png_size() {
        let mut png = vec![0x89, b'P', b'N', b'G', 13, 10, 26, 10, 0, 0, 0, 13, b'I', b'H', b'D', b'R'];
        png.extend_from_slice(&2880u32.to_be_bytes());
        png.extend_from_slice(&1800u32.to_be_bytes());
        assert_eq!(png_size(&png), Some((2880, 1800)));
        assert_eq!(png_size(b"nope"), None);
    }
}
