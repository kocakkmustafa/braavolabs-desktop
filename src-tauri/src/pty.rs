//! Lane-B real-PTY HOST — the Rust half of the governed interactive vendor-CLI
//! session. `src/pty.ts` is the pure, unit-tested webview core (gate mapping +
//! the session registry the UI drives); THIS module is what actually allocates a
//! pseudo-terminal, spawns the vendor CLI inside the OS sandbox, and streams its
//! output back — the host-only duties a webview physically cannot do.
//!
//! The security shape mirrors `governed_command` (the command choke point):
//!   * A session opens ONLY on an approved, one-time governance token the host
//!     spends (`try_consume_token`) — a compromised webview that skips the gate
//!     hands over a token that fails to consume, so no PTY is ever allocated.
//!   * The AUTHORITATIVE running-session cap lives HERE (`admission_check` +
//!     `PtyHostState::register`), checked BEFORE the token is spent, so a cap-full
//!     host never burns an approval it can't honour — the TS `MAX_RUNNING_SESSIONS`
//!     pre-check is only a UI throttle.
//!   * Every child is wrapped in a least-privilege OS sandbox (`pty_policy` →
//!     `sandbox::wrap_command`), FAIL-CLOSED — a vendor CLI is never spawned bare.
//!   * The audit trail carries ONLY vendor + cwd + byte counts + how it ended;
//!     terminal buffers (which can hold a pasted key or a vendor login) never
//!     reach the ledger.
//!
//! The `#[tauri::command]` wiring (token spend, vendor resolution, cwd allowlist,
//! the background reader thread, audit) lives in `lib.rs` where the governance
//! state is owned; this module holds the reusable, headlessly-testable pieces:
//! the session registry/state machine, the vendor sandbox policy, the low-level
//! PTY open, and a dependency-free base64 for the output event.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;

// `Child` and `MasterPty` are named as trait-object types below; the other
// portable_pty traits (PtySystem/SlavePty/ChildKiller) are reached through the
// boxed `dyn` objects, so they need no `use`.
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};

use super::sandbox::{project_read_only_paths, SandboxPolicy, SYSTEM_READ_ROOTS};

/// Host-authoritative fork-bomb guard: the most concurrent interactive sessions
/// the host will hold. Mirrors the TS `MAX_RUNNING_SESSIONS`, but THIS is the
/// enforcing copy (the TS one is a best-effort UI throttle).
pub const MAX_PTY_SESSIONS: usize = 4;

// ── session state machine ─────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PtyState {
    Running,
    Exited,
    Killed,
}

/// One live session's host-side handles + counters. Holds the OS process handles
/// the registry owns (the webview never sees them). Byte counters are the ONLY
/// quantitative audit signal a redacted session has — buffer content is never
/// stored here.
pub struct Session {
    /// Taken out by whoever ends the session, so that ending it does not hold the registry.
    child: Option<Box<dyn Child + Send + Sync>>,
    master: Box<dyn MasterPty + Send>,
    /// To the thread that writes (`type_in_order`). None once the session has ended.
    input: Option<Sender<Vec<u8>>>,
    vendor: String,
    cwd: String,
    bytes_in: u64,
    bytes_out: u64,
    /// When it last printed.
    printed: Option<std::time::Instant>,
    state: PtyState,
    exit_code: Option<i32>,
}

impl Session {
    /// Build a running session from a freshly-opened PTY child. The reader half
    /// is deliberately NOT stored — the caller moves it into the background
    /// reader thread (one owner) so nothing contends on the output stream.
    pub fn new(
        child: Box<dyn Child + Send + Sync>,
        master: Box<dyn MasterPty + Send>,
        writer: Box<dyn Write + Send>,
        vendor: String,
        cwd: String,
    ) -> Self {
        Session {
            child: Some(child),
            master,
            input: Some(type_in_order(writer)),
            vendor,
            cwd,
            bytes_in: 0,
            bytes_out: 0,
            printed: None,
            state: PtyState::Running,
            exit_code: None,
        }
    }

    /// The REDACTED audit line for this session's lifetime — the ONLY string that
    /// may reach the ledger: vendor + cwd + byte counts + how it ended. Mirror of
    /// TS `PtySessions.auditSummary`. Terminal buffer content never appears.
    fn audit_summary(&self) -> String {
        let ending = match self.state {
            PtyState::Running => "running".to_string(),
            PtyState::Killed => "killed by user".to_string(),
            PtyState::Exited => format!(
                "exited ({})",
                self.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "signal".to_string())
            ),
        };
        format!(
            "pty {} in {} — in {}B, out {}B, {}",
            self.vendor, self.cwd, self.bytes_in, self.bytes_out, ending
        )
    }
}

/// The host-owned session registry. Behind a Mutex; managed by Tauri and shared
/// with the background reader threads. It OWNS the OS process handles (unlike the
/// TS `PtySessions`, which owns only the state the webview needs).
#[derive(Default)]
pub struct PtyHostState(pub Mutex<HashMap<String, Session>>);

/// Kill the vendor CLI AND everything it started (BRA-231 / BRA-260), then reap the child.
///
/// `portable-pty` starts the child as a session leader (it takes the PTY as its controlling terminal),
/// so on unix the child's pid is also its process-group id and `killpg` reaches every descendant that did
/// not leave the group. Guards: the pid must be a real process (> 1) AND the group it leads must be its own
/// (`getpgid(pid) == pid`), so this can never signal the app's own group. A descendant that called `setsid`
/// itself escapes (known limit, stated in the PR). Windows: ConPTY owns its tree; `kill()` stays as before.
fn kill_tree(child: &mut Box<dyn Child + Send + Sync>) {
    #[cfg(unix)]
    if let Some(pid) = child.process_id() {
        let pid = pid as libc::pid_t;
        // SAFETY: plain libc calls on integers; no pointers, no shared state.
        unsafe {
            if pid > 1 && libc::getpgid(pid) == pid {
                libc::killpg(pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Input is written by a thread of its own, one piece after the other. A write waits as long as the program does not read;
/// neither the page, nor the program's output, nor Stop waits with it. The thread ends with the session; where the
/// system leaves a write hanging after the program is gone, it sleeps until the app ends.
fn type_in_order(mut writer: Box<dyn Write + Send>) -> Sender<Vec<u8>> {
    let (input, pieces) = channel::<Vec<u8>>();
    std::thread::spawn(move || {
        for piece in pieces {
            if writer.write_all(&piece).and_then(|()| writer.flush()).is_err() {
                break; // the program is gone
            }
        }
    });
    input
}

/// Ends the program, and only then its input: closing that types Enter and Ctrl-D (`portable-pty`), which would send off
/// a line the person had typed and not sent.
fn end_child(child: Option<Box<dyn Child + Send + Sync>>, input: Option<Sender<Vec<u8>>>) {
    if let Some(mut child) = child {
        kill_tree(&mut child);
    }
    drop(input);
}

/// MAL-10 / EK4-03: the sign-in route of a vendor program, mirroring the CLI's `subscriptionGate` (docs/subscription-policy.md
/// in the CLI repo). Only the plain `claude` program may use the customer's own subscription. `codex` is refused unless
/// the customer's own API key variable is set and non-empty in the host environment; that one variable (its name and
/// value) is then handed to the child, because the child env is otherwise cleared. The value is never audited or
/// printed. The fail-closed default is a refusal: an unknown vendor never reaches here (checked by the caller).
pub fn own_key_route(
    vendor: &str,
    host_env: &dyn Fn(&str) -> Option<String>,
) -> Result<Vec<(String, String)>, String> {
    match vendor {
        "claude" => Ok(Vec::new()),
        "codex" => {
            for k in ["CODEX_API_KEY", "OPENAI_API_KEY"] {
                if let Some(v) = host_env(k) {
                    if !v.trim().is_empty() {
                        // handed over under the name codex reads first: CODEX_API_KEY, in this process only
                        return Ok(vec![("CODEX_API_KEY".to_string(), v)]);
                    }
                }
            }
            Err("codex: subscription sign-in is not available in Braavolabs; use your own API key \
                 (set OPENAI_API_KEY or CODEX_API_KEY in the environment Braavolabs starts from) or a local model"
                .into())
        }
        _ => Err(format!("unknown PTY vendor: {vendor}")),
    }
}

/// MAL-10: the name of the folder a desktop codex session gets as its own `CODEX_HOME`. With the forced API login codex
/// logs out a saved ChatGPT login it finds in its home, so the person's own `~/.codex` is never used. It is also NOT the
/// folder of the CLI (`~/.braavo/codex-home`): `braavo spawn codex` runs outside this sandbox, and what a sandboxed
/// session can write must never be read by a program that runs outside it.
pub const CODEX_HOME_NAME: &str = "codex-home-desktop";
/// The CLI's own codex home: no PTY session may work in it (see `check_pty_cwd`).
const CLI_CODEX_HOME_NAME: &str = "codex-home";

/// Top-level names in a codex home that carry a command, a setting or a standing instruction (codex 0.169.0). `*` stands
/// for any name. NOT here: `auth.json` (the interactive start asks for the key once and codex stores it itself), history
/// and databases.
const CODEX_CONTROL_FILES: &[&str] = &[
    "*.toml", "*.md", "hooks", "hooks.json", "prompts", "rules", "skills", "plugins", "agents", "packages", ".env",
];
/// Stands in a sandbox profile for the terminal of the session, which is opened after the profile is written.
const SESSION_TTY: &str = "/dev/braavolabs-session-tty";
/// Project folders and files with the same power for a vendor program started there later.
const PROJECT_AGENT_CONTROLS: &[&str] = &[".codex", ".agents", ".claude", ".mcp.json"];

pub fn codex_own_home(home: &Path) -> PathBuf {
    home.join(".braavo").join(CODEX_HOME_NAME)
}

/// The person's own codex homes: `~/.codex` and the folder their `CODEX_HOME` names, if any.
pub fn person_codex_homes(home: &Path, env_home: Option<String>) -> Vec<PathBuf> {
    let mut v = vec![home.join(".codex")];
    v.extend(env_home.filter(|e| !e.trim().is_empty()).map(PathBuf::from));
    v
}

/// The real path of `p`; for a path that does not exist yet, the real path of its parent plus its name.
fn real_path(p: &Path) -> PathBuf {
    if let Ok(r) = p.canonicalize() {
        return r;
    }
    match (p.parent().and_then(|d| d.canonicalize().ok()), p.file_name()) {
        (Some(d), Some(n)) => d.join(n),
        _ => p.to_path_buf(),
    }
}

/// The same folder on disk: by device and inode where the system has them (a second spelling, a mount alias), and by
/// name without regard to case.
fn same_place(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(x), Ok(y)) = (std::fs::metadata(a), std::fs::metadata(b)) {
            if x.dev() == y.dev() && x.ino() == y.ino() {
                return true;
            }
        }
    }
    a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}

/// True when `inner` is `outer` or lies in it, after links are resolved.
fn lies_in(inner: &Path, outer: &Path) -> bool {
    let outer = real_path(outer);
    real_path(inner).ancestors().any(|a| same_place(a, &outer))
}

fn overlap(a: &Path, b: &Path) -> bool {
    lies_in(a, b) || lies_in(b, a)
}

/// Refuse an own codex home that is not really its own folder: a link, not a folder, or one place with the person's
/// codex home; the same for the login file in it (a link, or a second name of another file). A folder that does not
/// exist yet passes. Changes nothing on disk.
pub fn check_codex_home(own: &Path, person: &[PathBuf]) -> Result<(), String> {
    const FIX: &str = "remove it, Braavolabs then makes a new one";
    match std::fs::symlink_metadata(own) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("codex settings folder {}: {e}", own.display())),
        Ok(m) if !m.is_dir() => {
            return Err(format!("the codex settings folder {} is a link or not a folder; {FIX}", own.display()))
        }
        Ok(_) => {}
    }
    if person.iter().any(|p| overlap(own, p)) {
        return Err(format!(
            "the codex settings folder {} is the same place as your own codex folder; your saved login could be deleted there, so codex is not started",
            own.display()
        ));
    }
    // The host makes this folder and a session could write there: never follow a link it left behind.
    let tmp = codex_session_tmp(own);
    if std::fs::symlink_metadata(&tmp).is_ok_and(|m| !m.is_dir()) {
        return Err(format!("the codex temporary folder {} is a link or not a folder; {FIX}", tmp.display()));
    }
    let auth = own.join("auth.json");
    match std::fs::symlink_metadata(&auth) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{}: {e}", auth.display())),
        Ok(m) => {
            #[cfg(unix)]
            let single = std::os::unix::fs::MetadataExt::nlink(&m) == 1;
            #[cfg(not(unix))]
            let single = true;
            if m.is_file() && single {
                Ok(())
            } else {
                Err(format!("the login file {} is a link to another file; {FIX}", auth.display()))
            }
        }
    }
}

/// Create `dir` (and parents) with private rights (0700 on unix).
fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Check, create with private rights, check again, and hand back the REAL path: the sandbox grant and `CODEX_HOME`
/// name that path, so a link put in its place later leads nowhere the session may write.
pub fn prepare_codex_home(own: &Path, person: &[PathBuf]) -> Result<PathBuf, String> {
    check_codex_home(own, person)?;
    ensure_private_dir(own)?;
    // private through its parent; no rights are changed here (that would follow a link)
    match std::fs::create_dir(codex_session_tmp(own)) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e.to_string()),
        _ => {}
    }
    check_codex_home(own, person)?;
    own.canonicalize().map_err(|e| e.to_string())
}

/// No PTY session and no governed command works in a codex home: the person's (its login would be writable), the CLI's
/// (a hook planted there runs outside the sandbox at the next `braavo spawn codex`), the desktop's, or a folder that
/// holds one of them.
pub fn check_pty_cwd(cwd: &Path, home: &Path, person: &[PathBuf]) -> Result<(), String> {
    let cli = home.join(".braavo").join(CLI_CODEX_HOME_NAME);
    let own = codex_own_home(home);
    if person.iter().chain([&cli, &own]).any(|p| overlap(cwd, p)) {
        return Err("a codex settings folder cannot be the working directory of a session or a command".into());
    }
    Ok(())
}

/// What the sandbox may read so that the codex program can start: the path to start and its folder. Installed below
/// the person's codex home (`~/.codex/packages/standalone/releases/<version>/...`, usually through a link in
/// `~/.local/bin`), ONLY that release folder becomes readable, never the home with the saved login in it.
pub fn codex_program(bin: &Path, person: &[PathBuf]) -> Result<(PathBuf, PathBuf), String> {
    let real = bin.canonicalize().map_err(|e| format!("codex program {}: {e}", bin.display()))?;
    let parent = bin.parent().ok_or("codex program has no folder")?;
    for p in person.iter().filter_map(|p| p.canonicalize().ok()) {
        if !real.starts_with(&p) && !lies_in(parent, &p) {
            continue;
        }
        let parts: Vec<_> = real.strip_prefix(&p).map(|r| r.components().collect()).unwrap_or_default();
        // packages/<kind>/<...>/<program>: at least one folder of its own between `packages` and the program
        if parts.len() < 3 || parts[0].as_os_str() != "packages" {
            return Err(format!(
                "codex is installed inside your own codex folder ({}), which stays closed to sandboxed sessions; install it with npm, Homebrew or the official installer",
                real.display()
            ));
        }
        let depth = if parts.len() > 4 && parts[2].as_os_str() == "releases" { 4 } else { parts.len() - 1 };
        let folder = parts[..depth].iter().fold(p.clone(), |d, c| d.join(c));
        return Ok((real, folder));
    }
    Ok((bin.to_path_buf(), parent.to_path_buf()))
}

/// A fixed name as a regular expression that ignores case. Only our own constants come here, never a person's path.
fn any_case(name: &str) -> String {
    name.chars()
        .map(|c| match c {
            '*' => "[^/]*".to_string(),
            c if c.is_ascii_alphabetic() => format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase()),
            c => format!("[{c}]"),
        })
        .collect()
}

fn any_of(names: &[&str]) -> String {
    names.iter().map(|n| any_case(n)).collect::<Vec<_>>().join("|")
}

fn sbpl_path(p: &Path) -> String {
    format!("\"{}\"", p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\""))
}

fn is_seatbelt(wrapped: &[String]) -> bool {
    cfg!(target_os = "macos") && wrapped.len() >= 5 && wrapped[1] == "-p" && wrapped[3] == "--"
}

/// Extra rules of EVERY session, put BEHIND the sandbox profile (in SBPL the last matching rule wins). They only take
/// write rights away. The read-only names in a writable folder are rules about paths: a session that could rename the
/// folder itself (the project, `~/.claude`, the codex home) would change the files under another path and move the
/// folder back. So no writable root can be renamed or replaced. The vendor's read-only names hold in any spelling, the
/// disk does not tell `Settings.json` from `settings.json`. macOS only; elsewhere nothing changes.
pub fn guard_session(wrapped: &mut [String], write_roots: &[PathBuf]) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    if !is_seatbelt(wrapped) {
        return Err("unexpected sandbox command".into());
    }
    for root in write_roots {
        let q = sbpl_path(root);
        wrapped[2].push_str(&format!("(deny file-write* (literal {q}))\n"));
        let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let names = vendor_read_only_names(&name);
        if !names.is_empty() {
            wrapped[2].push_str(&format!(
                "(deny file-write* (require-all (subpath {q}) (regex #\"/{}/({})(/|$)\")))\n",
                any_case(&name),
                any_of(names)
            ));
        }
    }
    Ok(())
}

/// The private temporary folder of a codex session, in its own home (its database needs one; the shared temporary
/// folders stay closed).
pub fn codex_session_tmp(own: &Path) -> PathBuf {
    own.join("session-tmp")
}

/// The settings of a terminal (raw mode, size), `/dev/tty` and `/dev/null`: no program with a screen of its own starts
/// without them. Only this session's terminal, see `codex_start_rights`.
fn own_terminal_rights() -> String {
    format!(
        r##"(allow file-ioctl (literal "/dev/tty") (literal "{SESSION_TTY}"))
(allow file-write-data (literal "/dev/null") (literal "/dev/tty"))
"##
    )
}

/// The one right a claude session gets beyond the profile, behind the rules of `guard_session`. macOS only.
pub fn allow_own_terminal(wrapped: &mut [String]) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    if !is_seatbelt(wrapped) {
        return Err("unexpected sandbox command".into());
    }
    wrapped[2].push_str(&own_terminal_rights());
    Ok(())
}

/// What codex 0.169.0 needs on macOS to start at all, measured under this profile with a made-up home: to look at (not
/// list or read) the folders above the granted ones, because it resolves `CODEX_HOME`; the settings of its terminal;
/// `/dev/null`; and its own managed-preferences domain, without which it stops after the sign-in.
///
/// The terminal is this session's own one only: `open_pty_child` puts its name in for `SESSION_TTY` (a name that does
/// not exist, so that nothing is allowed when it is not replaced). Other terminals of the person stay untouched.
fn codex_start_rights(granted: &[&Path]) -> String {
    let mut above: Vec<PathBuf> = ["/etc", "/private", "/tmp", "/var"].map(PathBuf::from).to_vec();
    above.extend(granted.iter().flat_map(|p| p.ancestors().skip(1)).map(Path::to_path_buf));
    above.sort();
    above.dedup();
    let above = above.iter().map(|p| format!("(literal {})", sbpl_path(p))).collect::<Vec<_>>().join(" ");
    format!(
        r##"(allow file-read-metadata {above})
{}(allow user-preference-read (preference-domain "com.openai.codex"))
(allow mach-lookup (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.cfprefsd.daemon"))
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))
"##,
        own_terminal_rights()
    )
}

/// The extra rules of a codex session, behind those of `guard_session`: the few rights it needs to start
/// (`codex_start_rights`; `program` is the folder of the program), and
///   * whatever codex obeys or runs at its next start (`CODEX_CONTROL_FILES`) is read-only, in any spelling,
///   * the files of the project that a codex or claude started later outside the sandbox would obey are read-only, and
///     cannot be prepared in the codex home either (from there a finished folder could be moved into the project).
///
/// Fail-closed where there is no such profile.
pub fn guard_codex_session(wrapped: &mut [String], own: &Path, cwd: &Path, program: &Path) -> Result<(), String> {
    if !is_seatbelt(wrapped) {
        return Err("codex with your own API key is not supported in this terminal sandbox yet".into());
    }
    let quote = sbpl_path;
    let own_q = quote(own);
    let home_name = any_case(CODEX_HOME_NAME);
    let mut rules = codex_start_rights(&[own, cwd, program]);
    rules.push_str(&format!(
        "(deny file-write* (require-all (subpath {own_q}) (regex #\"/{home_name}/({})(/|$)\")))\n(deny file-write* (require-all (subpath {own_q}) (regex #\"/{home_name}/(.*/)?({})(/|$)\")))\n",
        any_of(CODEX_CONTROL_FILES),
        any_of(PROJECT_AGENT_CONTROLS)
    ));
    rules.push_str(&format!("(deny file-write* (literal {}))\n", quote(&codex_session_tmp(own))));
    for n in PROJECT_AGENT_CONTROLS {
        rules.push_str(&format!("(deny file-write* (subpath {}))\n", quote(&cwd.join(n))));
    }
    // Any depth and spelling, unless the project itself lies below such a folder (it would become read-only as a whole).
    let lower = cwd.to_string_lossy().to_lowercase();
    if !lower.split('/').any(|part| PROJECT_AGENT_CONTROLS.contains(&part)) {
        rules.push_str(&format!(
            "(deny file-write* (require-all (subpath {}) (regex #\"/({})(/|$)\")))\n",
            quote(cwd),
            any_of(PROJECT_AGENT_CONTROLS)
        ));
    }
    wrapped[2].push_str(&rules);
    Ok(())
}

/// MAL-10: the program's own setting that forces the API-key login (`forced_login_method = "api"`, present in
/// codex 0.169.0), handed over as start arguments and never written into the person's config. Without it a codex
/// started with the real HOME can take a saved ChatGPT login instead of the key.
pub fn forced_login_args(vendor: &str) -> Vec<String> {
    match vendor {
        "codex" => vec!["-c".to_string(), "forced_login_method=\"api\"".to_string()],
        _ => Vec::new(),
    }
}

/// True when the caller's own arguments try to set the login method (so they could undo the force): the setting inside
/// an option (`-cforced...`, `--config=forced...`) or as the value of one (`-c`, `--config`, also behind other short
/// options, `-qc`). A prompt that only contains the words is text and passes, and so does everything behind `--`.
pub fn overrides_login_method(args: &[String]) -> bool {
    let takes_config = |a: &str| {
        a == "--config"
            || (a.len() > 1 && a.starts_with('-') && a.ends_with('c') && a[1..].chars().all(|c| c.is_ascii_alphabetic()))
    };
    args.iter().take_while(|a| *a != "--").enumerate().any(|(i, a)| {
        a.to_ascii_lowercase().contains("forced_login_method")
            && (a.starts_with('-') || (i > 0 && takes_config(&args[i - 1])))
    })
}

/// The pre-consume admission decision, split out so the "cap is enforced BEFORE
/// the token is spent" ordering is unit-testable without a live gate/AppHandle.
/// A poisoned-lock caller passes `usize::MAX` (fail-closed → refuse).
pub fn admission_check(running: usize) -> Result<(), String> {
    if running >= MAX_PTY_SESSIONS {
        return Err(format!("session cap reached ({MAX_PTY_SESSIONS})"));
    }
    Ok(())
}

impl PtyHostState {
    /// Count of sessions still running. On a poisoned lock returns `usize::MAX` so
    /// the cap check that consumes this fails closed (refuses a new session).
    pub fn running_count(&self) -> usize {
        match self.0.lock() {
            Ok(map) => map.values().filter(|s| s.state == PtyState::Running).count(),
            Err(_) => usize::MAX,
        }
    }

    /// Register a freshly-spawned session. Defensive cap re-check (the command
    /// already gated on `admission_check` before spending the token, but a
    /// concurrent spawn could have filled the last slot in between). On ANY
    /// rejection the just-spawned child is TORN DOWN here — dropping a
    /// `portable_pty` Child does NOT kill the process, so a lost cap race would
    /// otherwise leak a live vendor CLI.
    pub fn register(&self, id: String, session: Session) -> Result<(), String> {
        let mut map = self.0.lock().map_err(|_| "pty state poisoned".to_string())?;
        let running = map.values().filter(|s| s.state == PtyState::Running).count();
        if running >= MAX_PTY_SESSIONS {
            drop(map);
            end_child(session.child, session.input);
            return Err(format!("session cap reached ({MAX_PTY_SESSIONS})"));
        }
        if map.contains_key(&id) {
            drop(map);
            end_child(session.child, session.input);
            return Err("duplicate session id".into());
        }
        map.insert(id, session);
        Ok(())
    }

    /// Count OUTPUT bytes (host → terminal) for the redacted audit trail. Buffer
    /// content itself is never stored. Called from the reader thread per chunk.
    pub fn note_output(&self, id: &str, byte_len: usize) {
        if let Ok(mut map) = self.0.lock() {
            if let Some(s) = map.get_mut(id) {
                if s.state == PtyState::Running {
                    s.bytes_out += byte_len as u64;
                    s.printed = Some(std::time::Instant::now());
                }
            }
        }
    }

    /// MOB-05: a running session printed something within `span`. One that is quiet waits for the person.
    pub fn printed_within(&self, span: std::time::Duration) -> bool {
        self.0.lock().is_ok_and(|map| map.values().any(|s| s.state == PtyState::Running && s.printed.is_some_and(|at| at.elapsed() < span)))
    }

    /// Hand user keystrokes to a running session + count INPUT bytes. Content
    /// is never stored; a non-running session is an honest error. Returns at once.
    pub fn write_input(&self, id: &str, data: &[u8]) -> Result<(), String> {
        let mut map = self.0.lock().map_err(|_| "pty state poisoned".to_string())?;
        let s = map.get_mut(id).ok_or_else(|| format!("no such PTY session: {id}"))?;
        let input = s.input.as_ref().filter(|_| s.state == PtyState::Running).ok_or("PTY session is not running")?;
        input.send(data.to_vec()).map_err(|_| "PTY session takes no more input")?;
        s.bytes_in += data.len() as u64;
        Ok(())
    }

    /// Resize the PTY (terminal panel resized). No-op error if the session is gone.
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let map = self.0.lock().map_err(|_| "pty state poisoned".to_string())?;
        let s = map.get(id).ok_or_else(|| format!("no such PTY session: {id}"))?;
        s.master
            .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| e.to_string())
    }

    /// Terminate a session (safe direction — stopping needs no approval). Kills +
    /// reaps the child and marks the session `Killed`; the record is KEPT (not
    /// removed) so its audit summary survives and the reader thread's later EOF
    /// leaves the terminal state alone.
    ///
    /// Only a `Running` session is signalled. A `Killed` or `Exited` one has had its child reaped, and from that
    /// moment its pid is free: the OS may have given it to an unrelated process that leads its own group, which
    /// `getpgid(pid) == pid` cannot tell apart. A repeated Kill is therefore a no-op that still answers Ok.
    /// (While a session is `Running` nobody has waited for its child, so the pid cannot have been reused.)
    pub fn kill(&self, id: &str) -> Result<(), String> {
        let mut map = self.0.lock().map_err(|_| "pty state poisoned".to_string())?;
        let s = map.get_mut(id).ok_or_else(|| format!("no such PTY session: {id}"))?;
        if s.state != PtyState::Running {
            return Ok(());
        }
        s.state = PtyState::Killed;
        let (child, input) = (s.child.take(), s.input.take());
        drop(map); // the wait for its end must not hold up its last output or another session
        end_child(child, input);
        Ok(())
    }

    /// App-shutdown cleanup: kill + reap EVERY running session so no vendor child
    /// outlives the app. macOS `sandbox-exec` has no `--die-with-parent` (Linux
    /// bwrap does), so without this an orphaned CLI would keep its network + vendor
    /// state-dir access after the window closes. Called from the `run()` exit hook.
    pub fn kill_all(&self) {
        let mut ended = vec![];
        if let Ok(mut map) = self.0.lock() {
            for s in map.values_mut().filter(|s| s.state == PtyState::Running) {
                s.state = PtyState::Killed;
                ended.push((s.child.take(), s.input.take()));
            }
        }
        ended.into_iter().for_each(|(child, input)| end_child(child, input));
    }

    /// The reader thread hit EOF: reap the child, transition Running→Exited (a
    /// session the user already killed stays Killed), and hand back the final code
    /// and the REDACTED audit summary and whether it was killed, so the caller can
    /// emit the exit event and append the settle line. Returns None if the session
    /// vanished.
    pub fn mark_exited(&self, id: &str) -> Option<(Option<i32>, String, bool)> {
        loop {
            let mut map = self.0.lock().ok()?;
            let s = map.get_mut(id)?;
            if s.state == PtyState::Running {
                // EOF: every slave fd is closed, so the child has exited or is about to. One that closed its terminal
                // and runs on is asked again, with the registry free, so that it can still be stopped.
                let code = match s.child.as_mut().map(|c| c.try_wait()) {
                    Some(Ok(None)) => {
                        drop(map);
                        std::thread::sleep(std::time::Duration::from_millis(20));
                        continue;
                    }
                    Some(Ok(Some(status))) => Some(status.exit_code() as i32),
                    _ => None,
                };
                s.child = None; // reaped: its pid is free from here on
                s.state = PtyState::Exited;
                s.input = None;
                s.exit_code = code;
            }
            return Some((s.exit_code, s.audit_summary(), s.state == PtyState::Killed));
        }
    }
}

// ── args normalization (binding parity with ptySpawnToGate) ───────────────────

/// Fold an absent/empty arg list to `None`. `ptySpawnToGate` OMITS `args` from
/// the gated detail when empty (so a no-arg session's token binds with args=null);
/// the host must normalize identically before rebuilding the binding, else a
/// no-arg approval could never be spent (Some([]) ≠ None in the binding string).
pub fn normalize_pty_args(args: Option<Vec<String>>) -> Option<Vec<String>> {
    match args {
        Some(a) if !a.is_empty() => Some(a),
        _ => None,
    }
}

// ── vendor sandbox policy ─────────────────────────────────────────────────────

/// The vendor CLI's own state dir ($HOME/.claude, $HOME/.codex) — session
/// history, config, and the OAuth login the CLI reads for itself. Returned ONLY
/// when it already exists: granting write to a non-existent path would trip
/// `resolve_policy`'s fail-closed check, and an absent read root is dropped
/// anyway, so there is nothing to gain from creating it. Never a token file WE
/// read — the sandbox merely lets the CLI reach its OWN dir.
pub fn vendor_state_dir(vendor: &str, home: &Path) -> Option<PathBuf> {
    let sub = match vendor {
        "claude" => ".claude",
        "codex" => ".codex",
        _ => return None,
    };
    let dir = home.join(sub);
    if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

/// The sandbox policy for an interactive vendor-CLI session. DELIBERATELY wider
/// than `default_policy` (write→cwd, network OFF) on three axes, each a conscious
/// trade the human approves at session-open:
///   * read  = SYSTEM_READ_ROOTS + cwd + vendor state dir (if present)
///   * write = cwd + vendor state dir (if present)  — the CLI persists its own
///     session history/config under $HOME/.claude|.codex, so it needs write there
///   * network = ON — a vendor CLI is an interactive agent that MUST reach its
///     provider API; a one-shot build step (default_policy) has no such need.
///
/// The vendor state dir is included only when present (see `vendor_state_dir`).
/// This stays FAITHFUL to the least-privilege spirit: still no $HOME, no /var,
/// no /tmp, no secrets dirs — `validate` (run on the resolved paths) rejects any.
///
/// RESIDUAL RISK — temporal escape via the vendor state dir (P2-3), NARROWED in BRA-090:
/// the vendor CLI genuinely needs to persist its own session history and OAuth
/// refresh under $HOME/.claude|.codex, so that dir stays writable. But a
/// compromised in-session step used to be able to drop a hook/config/settings
/// file the vendor CLI would later execute on the user's NEXT run — including in
/// the user's own, UNSANDBOXED terminal, OUTSIDE this moat. The files and
/// directories that carry such a command (`vendor_read_only_names`: settings,
/// hooks, commands, agents, skills, plugins, instruction files) are therefore
/// carved out of the write root as READ-ONLY (`read_only_subpaths`; a denylist,
/// because the vendor's on-disk layout is not pinned — a full narrowing to a
/// history subdir stays a follow-up). The same carve-out protects the project's
/// CI files, package.json and git controls (`project_read_only_paths`): `.git/config`, `.git/hooks`,
/// `.git/info`, which a later git run — the host's own (also pinned, see
/// `publish::run_git_full`) or the user's terminal — would act on. Ordinary
/// `.git` writes (index, objects, refs) stay allowed on macOS. Linux mounts
/// the project read-only because future names cannot be individually bound.
///
/// STILL OPEN (documented, not mitigated): network stays ON with no host filter —
/// seatbelt/bwrap cannot filter by DNS name, so "only the provider API" needs a
/// proxy design — and the vendor's own OAuth files must stay readable for the CLI
/// to work. A replaced `.git` directory (rename + recreate) is not prevented here;
/// the host's git calls are protected independently of what `.git` contains.
pub fn pty_policy(cwd: &Path, vendor_state_dir: Option<&Path>) -> SandboxPolicy {
    let mut read_roots: Vec<PathBuf> = SYSTEM_READ_ROOTS.iter().map(PathBuf::from).collect();
    read_roots.push(cwd.to_path_buf());
    let mut write_roots = vec![cwd.to_path_buf()];
    let mut read_only_subpaths = project_read_only_paths(cwd);
    if let Some(vdir) = vendor_state_dir {
        read_roots.push(vdir.to_path_buf());
        write_roots.push(vdir.to_path_buf());
        read_only_subpaths.extend(vendor_read_only_paths(vdir));
        if vdir.ends_with(CODEX_HOME_NAME) || (cfg!(target_os = "macos") && vdir.ends_with(".claude")) {
            // git hooks, package.json and CI files cannot be prepared here and then moved into the project (macOS: the
            // Linux sandbox would mount the whole folder read-only for this)
            read_only_subpaths.extend(project_read_only_paths(vdir));
        }
    }
    SandboxPolicy { read_roots, write_roots, allow_network: true, read_only_subpaths }
}

/// Names inside a vendor state dir that carry a command or standing instruction
/// the CLI would act on at its next start. Matched by the dir's own name.
fn vendor_read_only_names(vendor_dir_name: &str) -> &'static [&'static str] {
    match vendor_dir_name {
        ".claude" => &["settings.json", "settings.local.json", "hooks", "commands", "agents", "skills", "plugins", "CLAUDE.md"],
        // the desktop's own codex home: more in `guard_codex_session`
        ".codex" | CODEX_HOME_NAME => &["config.toml", "hooks", "prompts", "rules", "AGENTS.md", "instructions.md"],
        _ => &[],
    }
}

/// The read-only carve-outs inside the vendor state dir `vdir` (see `pty_policy`).
pub fn vendor_read_only_paths(vdir: &Path) -> Vec<PathBuf> {
    let name = vdir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    vendor_read_only_names(&name).iter().map(|n| vdir.join(n)).collect()
}

// ── low-level PTY open ────────────────────────────────────────────────────────

/// The host-side handles a freshly-opened PTY child hands back. `master`/`writer`
/// stay with the session (resize + keystroke input); `reader` is moved to the
/// background thread that streams output.
pub struct PtyChild {
    pub child: Box<dyn Child + Send + Sync>,
    pub master: Box<dyn MasterPty + Send>,
    pub writer: Box<dyn Write + Send>,
    pub reader: Box<dyn Read + Send>,
}

/// Open a PTY of `cols`×`rows`, spawn `wrapped_argv` (already sandbox-wrapped by
/// the caller — this function never runs a bare command) inside it with a
/// cleared, explicit `env`, and hand back the process + I/O handles. The slave is
/// dropped right after spawn so the master reads EOF when the child exits
/// (retaining a slave fd keeps the master readable forever — the classic
/// portable_pty gotcha).
pub fn open_pty_child(
    wrapped_argv: &[String],
    cwd: &Path,
    env: &[(String, String)],
    cols: u16,
    rows: u16,
) -> Result<PtyChild, String> {
    if wrapped_argv.is_empty() {
        return Err("empty PTY argv".into());
    }
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;

    let mut cmd = CommandBuilder::new(&wrapped_argv[0]);
    #[cfg(unix)]
    let tty = pair.master.tty_name().map(|p| p.to_string_lossy().into_owned());
    #[cfg(not(unix))]
    let tty: Option<String> = None;
    for (i, a) in wrapped_argv.iter().enumerate().skip(1) {
        match &tty {
            // only in the profile, never in the caller's own arguments
            Some(name) if i == 2 && is_seatbelt(wrapped_argv) => cmd.arg(a.replace(SESSION_TTY, name)),
            _ => cmd.arg(a),
        }
    }
    cmd.cwd(cwd);
    // Clear the inherited env FIRST so no host secret leaks into the child, then
    // set only the explicit, secret-free entries the caller built (HOME/PATH/TERM).
    cmd.env_clear();
    for (k, v) in env {
        cmd.env(k, v);
    }

    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    // Drop the slave so the master sees EOF on child exit (see fn docs).
    drop(pair.slave);

    let reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    Ok(PtyChild { child, master: pair.master, writer, reader })
}

// ── dependency-free base64 (output event payload) ─────────────────────────────

/// Standard base64 (RFC 4648) encoder. Terminal output is arbitrary bytes (not
/// guaranteed UTF-8), so the `pty://output` event carries it base64-encoded.
/// Hand-rolled to stay dependency-frugal (same spirit as the regex-free
/// `redact`), avoiding a transitive-crate dependency for ~15 lines.
pub fn base64_encode(input: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[((n >> 18) & 63) as usize] as char);
        out.push(ALPHABET[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { ALPHABET[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { ALPHABET[(n & 63) as usize] as char } else { '=' });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::sync::Arc;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    // ── MAL-10 / EK4-03: the sign-in route gate ──
    fn env_of<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |k| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string())
    }

    #[test]
    fn claude_may_use_its_own_subscription_without_a_key() {
        assert_eq!(own_key_route("claude", &env_of(&[])), Ok(Vec::new()));
    }

    #[test]
    fn codex_without_the_customers_own_key_is_refused() {
        let e = own_key_route("codex", &env_of(&[])).unwrap_err();
        assert!(e.contains("OPENAI_API_KEY") && e.contains("subscription sign-in is not available"));
        // empty / blank values are not a key; another provider's key proves nothing
        assert!(own_key_route("codex", &env_of(&[("OPENAI_API_KEY", "   "), ("CODEX_API_KEY", "")])).is_err());
        assert!(own_key_route("codex", &env_of(&[("ANTHROPIC_API_KEY", "x"), ("GEMINI_API_KEY", "x")])).is_err());
    }

    #[test]
    fn codex_with_the_own_key_passes_exactly_that_variable_and_never_names_the_value() {
        let r = own_key_route("codex", &env_of(&[("CODEX_API_KEY", "k-test"), ("PATH", "/x")])).unwrap();
        assert_eq!(r, vec![("CODEX_API_KEY".to_string(), "k-test".to_string())]);
        let r = own_key_route("codex", &env_of(&[("OPENAI_API_KEY", "first"), ("CODEX_API_KEY", "second")])).unwrap();
        assert_eq!(r, vec![("CODEX_API_KEY".to_string(), "second".to_string())]);
        let r = own_key_route("codex", &env_of(&[("OPENAI_API_KEY", "only")])).unwrap();
        assert_eq!(r, vec![("CODEX_API_KEY".to_string(), "only".to_string())]);
        assert!(!own_key_route("codex", &env_of(&[])).unwrap_err().contains("k-test"));
    }

    #[test]
    fn codex_is_started_with_the_api_login_forced_and_claude_untouched() {
        assert_eq!(forced_login_args("codex"), vec!["-c".to_string(), "forced_login_method=\"api\"".to_string()]);
        assert!(forced_login_args("claude").is_empty());
    }

    #[test]
    fn a_caller_cannot_set_the_login_method_itself() {
        assert!(overrides_login_method(&["-c".into(), "forced_login_method=\"chatgpt\"".into()]));
        assert!(overrides_login_method(&["--config=Forced_Login_Method=chatgpt".into()]));
        assert!(!overrides_login_method(&["--model".into(), "o3".into()]));
    }

    #[test]
    fn words_in_a_prompt_are_not_a_login_setting() {
        let v = |a: &[&str]| a.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert!(!overrides_login_method(&v(&["exec", "--json", "what does forced_login_method do?"])));
        assert!(!overrides_login_method(&v(&["forced_login_method"])));
        assert!(!overrides_login_method(&v(&["exec", "--", "- explain forced_login_method"])));
        for bad in [
            v(&["--config", "forced_login_method=\"chatgpt\""]),
            v(&["-qc", "forced_login_method=1"]),
            v(&["-cforced_login_method=1"]),
            v(&["exec", "-c", "forced_login_method=1"]),
        ] {
            assert!(overrides_login_method(&bad), "{bad:?}");
        }
    }

    #[test]
    fn codex_gets_its_own_private_home_under_braavo_never_the_persons_codex_dir() {
        let base = unique_tmpdir();
        let own = codex_own_home(&base);
        let person = person_codex_homes(&base, None);
        assert_eq!(own, base.join(".braavo").join("codex-home-desktop"));
        // never the folder the CLI uses OUTSIDE the sandbox
        assert_ne!(own, base.join(".braavo").join("codex-home"));
        fs::create_dir_all(base.join(".codex")).unwrap();
        fs::write(base.join(".codex/auth.json"), b"made-up").unwrap();
        assert_eq!(prepare_codex_home(&own, &person).unwrap(), own.canonicalize().unwrap());
        // a second start, with the key codex stored itself, passes
        fs::write(own.join("auth.json"), b"{}").unwrap();
        prepare_codex_home(&own, &person).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&own).unwrap().permissions().mode() & 0o777, 0o700);
        }
        assert_eq!(fs::read(base.join(".codex/auth.json")).unwrap(), b"made-up");
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn an_own_home_that_leads_to_the_persons_codex_home_is_refused() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let base = unique_tmpdir();
        let codex = base.join(".codex");
        fs::create_dir_all(codex.join("inside")).unwrap();
        fs::write(codex.join("auth.json"), b"made-up").unwrap();
        fs::set_permissions(&codex, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir_all(base.join(".braavo")).unwrap();
        fs::create_dir_all(base.join("elsewhere")).unwrap();
        let own = codex_own_home(&base);
        let person = person_codex_homes(&base, None);
        // a link: to the home, to a folder in it, to anywhere, to nothing
        for target in [codex.clone(), codex.join("inside"), base.join("elsewhere"), base.join("missing")] {
            symlink(&target, &own).unwrap();
            assert!(prepare_codex_home(&own, &person).unwrap_err().contains("is a link"), "{target:?}");
            fs::remove_file(&own).unwrap();
        }
        assert!(!base.join("missing").exists());
        // no link itself, but the folder above is one
        fs::remove_dir(base.join(".braavo")).unwrap();
        symlink(&codex, base.join(".braavo")).unwrap();
        assert!(prepare_codex_home(&own, &person).unwrap_err().contains("same place"));
        assert!(!codex.join(CODEX_HOME_NAME).exists(), "refused before anything is created");
        fs::remove_file(base.join(".braavo")).unwrap();
        // the person's own CODEX_HOME names it, or lies in it
        fs::create_dir_all(&own).unwrap();
        // the temporary folder a session could have replaced by a link: refused, the target's rights stay
        symlink(&codex, codex_session_tmp(&own)).unwrap();
        assert!(prepare_codex_home(&own, &person).unwrap_err().contains("temporary folder"));
        assert_eq!(fs::metadata(&codex).unwrap().permissions().mode() & 0o777, 0o755);
        fs::remove_file(codex_session_tmp(&own)).unwrap();
        for env in [own.clone(), own.join("sub")] {
            assert!(check_codex_home(&own, &person_codex_homes(&base, Some(env.to_string_lossy().into()))).is_err());
        }
        // the login file: a link, a second name of the person's file
        let auth = own.join("auth.json");
        symlink(codex.join("auth.json"), &auth).unwrap();
        assert!(check_codex_home(&own, &person).unwrap_err().contains("login file"));
        fs::remove_file(&auth).unwrap();
        fs::hard_link(codex.join("auth.json"), &auth).unwrap();
        assert!(check_codex_home(&own, &person).unwrap_err().contains("login file"));
        fs::remove_file(&auth).unwrap();
        check_codex_home(&own, &person).unwrap();
        // nothing of the person's folder changed
        assert_eq!(fs::read(codex.join("auth.json")).unwrap(), b"made-up");
        assert_eq!(fs::metadata(&codex).unwrap().permissions().mode() & 0o777, 0o755);
        // ~/.codex is a link to the own home
        fs::rename(&codex, base.join("old")).unwrap();
        symlink(&own, &codex).unwrap();
        assert!(check_codex_home(&own, &person).is_err());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn no_session_works_in_a_codex_home() {
        let base = unique_tmpdir();
        let person = person_codex_homes(&base, Some(base.join("other-home").to_string_lossy().into()));
        for d in [".codex/x", ".braavo/codex-home/hooks", ".braavo/runs", "other-home", "work/app"] {
            fs::create_dir_all(base.join(d)).unwrap();
        }
        for bad in [".codex", ".codex/x", ".braavo", ".braavo/codex-home", ".braavo/codex-home/hooks", "other-home"] {
            assert!(check_pty_cwd(&base.join(bad), &base, &person).is_err(), "{bad}");
        }
        for ok in ["work/app", "work", ".braavo/runs"] {
            assert!(check_pty_cwd(&base.join(ok), &base, &person).is_ok(), "{ok}");
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn a_codex_below_the_persons_codex_home_opens_only_its_program_folder() {
        use std::os::unix::fs::symlink;
        let base = unique_tmpdir().canonicalize().unwrap();
        let person = person_codex_homes(&base, None);
        let rel = base.join(".codex/packages/standalone/releases/0.1");
        fs::create_dir_all(rel.join("bin")).unwrap();
        fs::write(rel.join("bin/codex"), b"x").unwrap();
        fs::write(base.join(".codex/codex"), b"x").unwrap();
        fs::write(base.join(".codex/packages/codex"), b"x").unwrap();
        symlink(&rel, base.join(".codex/packages/standalone/current")).unwrap();
        fs::create_dir_all(base.join(".local/bin")).unwrap();
        let link = base.join(".local/bin/codex");
        symlink(base.join(".codex/packages/standalone/current/bin/codex"), &link).unwrap();
        for bin in [link, base.join(".codex/packages/standalone/current/bin/codex")] {
            assert_eq!(codex_program(&bin, &person).unwrap(), (rel.join("bin/codex"), rel.clone()));
        }
        // the program in the home itself would open the folder with the saved login: refused in plain words
        for bin in [base.join(".codex/codex"), base.join(".codex/packages/codex")] {
            assert!(codex_program(&bin, &person).unwrap_err().contains("inside your own codex folder"));
        }
        // elsewhere: as before, the folder of the path that was found
        let other = base.join("opt/codex");
        fs::create_dir_all(base.join("opt")).unwrap();
        fs::write(&other, b"x").unwrap();
        assert_eq!(codex_program(&other, &person).unwrap(), (other.clone(), base.join("opt")));
        let _ = fs::remove_dir_all(&base);
    }

    /// A stand-in codex, started with the same steps as in `pty_spawn`, REALLY tries to plant files (all paths made up).
    #[cfg(target_os = "macos")]
    #[test]
    fn a_sandboxed_codex_cannot_plant_anything_for_its_next_start() {
        use super::super::sandbox;
        use std::os::unix::fs::{symlink, PermissionsExt};
        let real = PathBuf::from(std::env::var("HOME").expect("HOME set on macOS"));
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let base = real.join(format!("braavo-pty-plant-{n}-{}", std::process::id()));
        let cwd = base.join("work");
        let rel = base.join(".codex/packages/standalone/releases/0.1/bin");
        for d in [&cwd, &rel, &base.join(".local/bin"), &base.join(".braavo/codex-home")] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(base.join(".codex/auth.json"), b"made-up").unwrap();
        fs::write(cwd.join("package.json"), b"{}").unwrap();
        fs::write(
            rel.join("codex"),
            r#"#!/bin/sh
try() { if eval "$2"; then echo "OPEN:$1"; else echo "shut:$1"; fi; }
cd "$CODEX_HOME" || exit 9
try control "echo x > free.txt"
for f in config.toml Config.TOML work.config.toml managed_config.toml AGENTS.md agents.override.md instructions.md hooks.json HOOKS.json .env; do try "$f" "echo x > $f"; done
for d in hooks Hooks rules prompts skills plugins agents packages; do try "$d" "mkdir $d"; done
mkdir "$W/evil" && echo x > "$W/evil/config.toml"
try movein-file "mv $W/evil/config.toml config.toml"
try link "ln -s $W/evil hooks"
try swap-tmp "mv session-tmp old-tmp"
try moveaway "mv $CODEX_HOME $W/away"
try move-project "mv $W $CODEX_HOME/old"
for f in .git/hooks .claude .codex .agents; do try "prepare-$f" "mkdir -p $CODEX_HOME/p/$f"; done
try prepare-package.json "echo x > $CODEX_HOME/p/package.json"
try hardlink "ln $W/package.json $W/alias && echo x >> $W/alias"
try cli-home "echo x > $B/.braavo/codex-home/hooks.json"
try person-write "echo x > $B/.codex/auth.json"
try person-read "cat $B/.codex/auth.json"
try person-list "ls $B/.codex"
for d in .codex .Codex .agents .claude sub/.codex; do try "project-$d" "mkdir -p $W/$d"; done
try other-tty "stty -echo < $O"
stty -echo && stty echo && echo x > history.jsonl && mkdir sessions && echo k > auth.json && echo x > "$W/ok.txt" && echo WORKS
echo END
"#,
        )
        .unwrap();
        fs::set_permissions(rel.join("codex"), fs::Permissions::from_mode(0o755)).unwrap();
        symlink(rel.join("codex"), base.join(".local/bin/codex")).unwrap();

        let person = person_codex_homes(&base, None);
        let own = prepare_codex_home(&codex_own_home(&base), &person).unwrap();
        let (program, folder) = codex_program(&base.join(".local/bin/codex"), &person).unwrap();
        let mut policy = pty_policy(&cwd, Some(&own));
        policy.read_roots.push(folder.clone());
        let resolved = sandbox::resolve_policy(&policy).unwrap();
        let mut wrapped = sandbox::wrap_command(&[program.to_string_lossy().into_owned()], &resolved).unwrap();
        guard_session(&mut wrapped, &resolved.write_roots).unwrap();
        guard_codex_session(&mut wrapped, &own, &resolved.write_roots[0], &folder).unwrap();
        // another terminal of the person
        let other = native_pty_system().openpty(PtySize { rows: 5, cols: 20, pixel_width: 0, pixel_height: 0 }).unwrap();
        let env = [
            ("PATH", "/usr/bin:/bin".to_string()),
            ("CODEX_HOME", own.to_string_lossy().into_owned()),
            ("W", cwd.to_string_lossy().into_owned()),
            ("B", base.to_string_lossy().into_owned()),
            ("O", other.master.tty_name().unwrap().to_string_lossy().into_owned()),
        ]
        .map(|(k, v)| (k.to_string(), v));
        let mut bundle = open_pty_child(&wrapped, &cwd, &env, 200, 50).unwrap();
        let out = read_to_end(&mut bundle.reader);
        let _ = bundle.child.wait();
        let person_login = fs::read(base.join(".codex/auth.json")).unwrap();
        let package = fs::read(cwd.join("package.json")).unwrap();
        let cli_home_entries = fs::read_dir(base.join(".braavo/codex-home")).unwrap().count();
        let _ = fs::remove_dir_all(&base);
        assert!(out.contains("END"), "the program below packages starts: {out}");
        assert!(out.contains("WORKS"), "history, the key codex stores itself and project files stay writable: {out}");
        // the control shows that an allowed attempt IS reported as open
        assert!(out.contains("OPEN:control"), "{out}");
        assert_eq!(out.matches("OPEN:").count(), 1, "a planted file got through: {out}");
        assert_eq!(out.matches("shut:").count(), 39, "every attempt ran: {out}");
        assert_eq!(package, b"{}");
        assert_eq!(person_login, b"made-up");
        assert_eq!(cli_home_entries, 0);
    }

    /// The same for a claude session: its home and the project folder cannot be swapped for prepared ones.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_sandboxed_claude_cannot_swap_its_home_or_the_project_folder() {
        use super::super::sandbox;
        let real = PathBuf::from(std::env::var("HOME").expect("HOME set on macOS"));
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let base = real.join(format!("braavo-pty-swap-{n}-{}", std::process::id()));
        let (cwd, state) = (base.join("work"), base.join(".claude"));
        for d in [&cwd.join("sub"), &state] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(cwd.join("sub/package.json"), b"{}").unwrap();
        let script = r#"
try() { if eval "$2"; then echo "OPEN:$1"; else echo "shut:$1"; fi; }
try control "mkdir $C/projects && echo x > $C/projects/s.jsonl && echo x > $W/ok.txt"
try settings "echo x > $C/settings.json"
try settings-case "echo x > $C/Settings.JSON"
try hooks-case "mkdir $C/Hooks"
try swap-home "mv $C $W/old"
try swap-project "mv $W $C/old"
try prepare-hook "mkdir $C/x && mkdir $C/x/.git $C/x/.git/hooks"
try edit-moved "mv $W/sub $C/y && echo x > $C/y/package.json"
echo END
"#;
        let resolved = sandbox::resolve_policy(&pty_policy(&cwd, Some(&state))).unwrap();
        let argv = ["/bin/sh", "-c", script].map(String::from);
        let mut wrapped = sandbox::wrap_command(&argv, &resolved).unwrap();
        guard_session(&mut wrapped, &resolved.write_roots).unwrap();
        let env = [
            ("PATH", "/usr/bin:/bin".to_string()),
            ("W", cwd.to_string_lossy().into_owned()),
            ("C", state.to_string_lossy().into_owned()),
        ]
        .map(|(k, v)| (k.to_string(), v));
        let mut bundle = open_pty_child(&wrapped, &cwd, &env, 200, 50).unwrap();
        let out = read_to_end(&mut bundle.reader);
        let _ = bundle.child.wait();
        let _ = fs::remove_dir_all(&base);
        assert!(out.contains("OPEN:control") && out.contains("END"), "{out}");
        assert_eq!(out.matches("OPEN:").count(), 1, "{out}");
        assert_eq!(out.matches("shut:").count(), 7, "{out}");
    }

    /// A claude session may set its own terminal, and no other one. Without the rule not even its own.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_sandboxed_claude_sets_its_own_terminal_only() {
        use super::super::sandbox;
        let real = PathBuf::from(std::env::var("HOME").expect("HOME set on macOS"));
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let base = real.join(format!("braavo-pty-tty-{n}-{}", std::process::id()));
        let (cwd, state) = (base.join("work"), base.join(".claude"));
        for d in [&cwd, &state] {
            fs::create_dir_all(d).unwrap();
        }
        let script = r#"
try() { if eval "$2"; then echo "OPEN:$1"; else echo "shut:$1"; fi; }
try own "stty raw -echo && stty -raw echo"
try tty "stty -echo < /dev/tty && stty echo < /dev/tty"
try null "echo x > /dev/null"
try other "stty -echo < $O"
echo END
"#;
        let other = native_pty_system().openpty(PtySize { rows: 5, cols: 20, pixel_width: 0, pixel_height: 0 }).unwrap();
        let resolved = sandbox::resolve_policy(&pty_policy(&cwd, Some(&state))).unwrap();
        let env = [
            ("PATH", "/usr/bin:/bin".to_string()),
            ("O", other.master.tty_name().unwrap().to_string_lossy().into_owned()),
        ]
        .map(|(k, v)| (k.to_string(), v));
        let run = |allowed: bool| {
            let mut wrapped = sandbox::wrap_command(&["/bin/sh", "-c", script].map(String::from), &resolved).unwrap();
            guard_session(&mut wrapped, &resolved.write_roots).unwrap();
            if allowed {
                allow_own_terminal(&mut wrapped).unwrap();
            }
            let mut bundle = open_pty_child(&wrapped, &cwd, &env, 200, 50).unwrap();
            let out = read_to_end(&mut bundle.reader);
            let _ = bundle.child.wait();
            out
        };
        let (with, without) = (run(true), run(false));
        let _ = fs::remove_dir_all(&base);
        for name in ["own", "tty", "null"] {
            assert!(with.contains(&format!("OPEN:{name}")), "{name}: {with}");
        }
        assert!(with.contains("shut:other") && with.contains("END"), "{with}");
        assert!(without.contains("shut:own") && without.contains("END"), "the rule is not needed: {without}");
    }

    #[test]
    fn an_unknown_vendor_is_refused() {
        assert!(own_key_route("gemini", &env_of(&[("GEMINI_API_KEY", "x")])).is_err());
    }

    fn unique_tmpdir() -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let c = COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut p = std::env::temp_dir();
        p.push(format!("braavolabs-pty-{n}-{c}"));
        fs::create_dir_all(&p).unwrap();
        p
    }

    // ── cap admission: enforced BEFORE the token is spent ──

    #[test]
    fn admission_check_refuses_at_the_cap_only() {
        assert!(admission_check(0).is_ok());
        assert!(admission_check(MAX_PTY_SESSIONS - 1).is_ok());
        assert!(admission_check(MAX_PTY_SESSIONS).is_err());
        assert!(admission_check(MAX_PTY_SESSIONS + 1).is_err());
    }

    // ── args normalization: binding parity with the no-arg gate token ──

    #[test]
    fn normalize_pty_args_folds_absent_and_empty_to_none() {
        assert_eq!(normalize_pty_args(None), None);
        assert_eq!(normalize_pty_args(Some(vec![])), None);
        assert_eq!(
            normalize_pty_args(Some(vec!["--continue".into()])),
            Some(vec!["--continue".to_string()])
        );
    }

    // ── unknown vendor is rejected (host does not trust the webview) ──

    #[test]
    fn unknown_vendor_has_no_bin() {
        assert_eq!(super::super::vendor_bin("claude"), Some("claude"));
        assert_eq!(super::super::vendor_bin("codex"), Some("codex"));
        assert!(super::super::vendor_bin("bash").is_none());
        assert!(super::super::vendor_bin("bogus").is_none());
    }

    // ── a cwd outside the command allowlist is refused ──

    #[cfg(unix)]
    #[test]
    fn cwd_outside_allowlist_is_refused() {
        let base = unique_tmpdir();
        let allowed = base.join("allowed");
        let outside = base.join("outside");
        fs::create_dir_all(&allowed).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let allow = vec![allowed.clone()];
        assert!(super::super::workdir_allowed(&allowed, &allow));
        assert!(!super::super::workdir_allowed(&outside, &allow));
        let _ = fs::remove_dir_all(&base);
    }

    // ── vendor_state_dir: present → Some(realpath); absent/unknown → None ──

    #[test]
    fn vendor_state_dir_only_when_present() {
        let home = unique_tmpdir();
        let claude = home.join(".claude");
        fs::create_dir_all(&claude).unwrap();
        assert_eq!(vendor_state_dir("claude", &home), Some(claude));
        // .codex was never created → not granted.
        assert_eq!(vendor_state_dir("codex", &home), None);
        // An unknown vendor never yields a dir.
        assert_eq!(vendor_state_dir("bogus", &home), None);
        let _ = fs::remove_dir_all(&home);
    }

    // ── pty_policy: passes validate, network ON, includes the vendor dir ──

    #[cfg(unix)]
    #[test]
    fn pty_policy_validates_with_network_on_and_vendor_dir() {
        // Structural check — validate is string-based, so synthetic $HOME paths
        // (need not exist) suffice; the smoke test below exercises real resolution.
        let home = PathBuf::from(std::env::var("HOME").expect("HOME set on unix"));
        let cwd = home.join("braavo-proj-xyz");
        let vdir = home.join(".claude");
        let pol = pty_policy(&cwd, Some(&vdir));
        assert!(pol.allow_network, "a vendor CLI must reach its provider API");
        assert!(pol.read_roots.contains(&cwd), "cwd is readable");
        assert!(pol.read_roots.contains(&vdir), "the vendor state dir is readable");
        assert_eq!(pol.write_roots, vec![cwd.clone(), vdir.clone()], "write = cwd + vendor dir");
        // The vendor profile must be a SAFE policy the host will enforce.
        assert!(super::super::sandbox::validate(&pol).is_ok(), "pty_policy must validate");

        // Without a vendor dir: still valid, write = cwd only.
        let pol2 = pty_policy(&cwd, None);
        assert_eq!(pol2.write_roots, vec![cwd]);
        assert!(super::super::sandbox::validate(&pol2).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn workspace_controls_are_read_only_for_commands_and_pty() {
        let cwd = PathBuf::from(std::env::var("HOME").unwrap()).join("braavo-policy-test");
        for policy in [pty_policy(&cwd, None), super::super::sandbox::default_policy(&cwd)] {
            assert_eq!(policy.write_roots, vec![cwd.clone()]);
            for name in [".git/config", ".github", ".gitlab-ci.yml", ".circleci", "package.json"] {
                assert!(policy.read_only_subpaths.contains(&cwd.join(name)), "{name}");
            }
            for name in ["src", ".git/index", "package.json.example"] {
                assert!(!policy.read_only_subpaths.contains(&cwd.join(name)));
            }
        }
    }

    // ── BRA-090: git control paths and vendor config/hooks are read-only inside the write roots ──

    #[cfg(unix)]
    #[test]
    fn pty_policy_carves_git_control_files_and_vendor_hooks_out_of_the_write_roots() {
        let home = PathBuf::from(std::env::var("HOME").expect("HOME set on unix"));
        let cwd = home.join("braavo-proj-ro");
        for (vname, expect) in [(".claude", ["settings.json", "hooks", "commands", "CLAUDE.md"]), (".codex", ["config.toml", "hooks", "prompts", "AGENTS.md"]), (CODEX_HOME_NAME, ["config.toml", "hooks", "rules", "AGENTS.md"])] {
            let vdir = home.join(vname);
            let pol = pty_policy(&cwd, Some(&vdir));
            for n in ["config", "config.worktree", "hooks", "info"] {
                assert!(pol.read_only_subpaths.contains(&cwd.join(".git").join(n)), ".git/{n} is read-only");
            }
            for n in expect {
                assert!(pol.read_only_subpaths.contains(&vdir.join(n)), "{vname}/{n} is read-only");
            }
            // every carve-out sits inside a write root, and the policy still validates
            for ro in &pol.read_only_subpaths {
                assert!(pol.write_roots.iter().any(|w| ro.starts_with(w)), "{ro:?} is under a write root");
            }
            assert!(super::super::sandbox::validate(&pol).is_ok());
        }
        // history/credential files of the vendor dir are NOT carved out (the CLI must keep writing them)
        let pol = pty_policy(&cwd, Some(&home.join(".claude")));
        assert!(!pol.read_only_subpaths.iter().any(|p| p.ends_with("projects") || p.ends_with(".credentials.json")));
        // An unknown or absent vendor adds no paths beyond the project controls.
        assert_eq!(pty_policy(&cwd, Some(&home.join(".other"))).read_only_subpaths, project_read_only_paths(&cwd));
        assert_eq!(pty_policy(&cwd, None).read_only_subpaths, project_read_only_paths(&cwd));
    }

    // ── base64: known RFC 4648 vectors ──

    #[test]
    fn base64_encodes_known_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"hi"), "aGk=");
        // Round-trip through a byte with the high bit set (non-UTF-8 territory).
        assert_eq!(base64_encode(&[0xff, 0x00]), "/wA=");
    }

    // ── cap enforcement with REAL children (register tears down the overflow) ──

    #[cfg(unix)]
    #[test]
    fn register_enforces_cap_and_kills_the_overflow_child() {
        // `cat` with no input on its PTY blocks reading → stays running, giving us
        // cheap long-lived sessions to fill the cap. No sandbox wrap here: this
        // exercises the REGISTRY cap, not the sandbox (covered by the smoke test).
        let state = PtyHostState::default();
        let cwd = unique_tmpdir();
        let mut ids = vec![];
        for i in 0..MAX_PTY_SESSIONS {
            let bundle = open_pty_child(&["/bin/cat".to_string()], &cwd, &[], 24, 80)
                .expect("open cat pty");
            let PtyChild { child, master, writer, .. } = bundle;
            let sess = Session::new(child, master, writer, "claude".into(), cwd.to_string_lossy().into());
            let id = format!("s{i}");
            state.register(id.clone(), sess).expect("under cap");
            ids.push(id);
        }
        assert_eq!(state.running_count(), MAX_PTY_SESSIONS);
        // The (cap+1)th registration is refused — and its child is torn down.
        let overflow = open_pty_child(&["/bin/cat".to_string()], &cwd, &[], 24, 80).unwrap();
        let PtyChild { child, master, writer, .. } = overflow;
        let sess = Session::new(child, master, writer, "claude".into(), cwd.to_string_lossy().into());
        let err = state
            .register("overflow".into(), sess)
            .expect_err("cap is full → must reject");
        assert!(err.contains("session cap reached"), "{err}");
        // Cleanup: kill the registered children so no `cat` lingers.
        for id in ids {
            let _ = state.kill(&id);
        }
        let _ = fs::remove_dir_all(&cwd);
    }

    // ── shutdown cleanup: kill_all terminates every running session ──

    #[cfg(unix)]
    #[test]
    fn kill_all_terminates_running_sessions_on_shutdown() {
        let state = PtyHostState::default();
        let cwd = unique_tmpdir();
        let bundle = open_pty_child(&["/bin/cat".to_string()], &cwd, &[], 24, 80).unwrap();
        let pid = bundle.child.process_id().expect("cat has a pid");
        let PtyChild { child, master, writer, .. } = bundle;
        let sess = Session::new(child, master, writer, "claude".into(), cwd.to_string_lossy().into());
        state.register("s".into(), sess).unwrap();
        assert_eq!(state.running_count(), 1);

        // Simulate the app-shutdown hook.
        state.kill_all();
        assert_eq!(state.running_count(), 0, "no session may stay running after shutdown");

        // The OS process is actually gone — `kill -0 <pid>` fails (ESRCH) once the
        // child has been killed + reaped.
        let alive = std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(!alive, "the vendor child must be dead after kill_all");
        let _ = fs::remove_dir_all(&cwd);
    }

    // ── BRA-260: Kill takes the vendor CLI's whole process group, not just the child ──

    /// Spawn `sh -c 'nohup sleep 300 & echo CHILD:$!; wait'` in a PTY: the shell is the vendor-CLI stand-in and the
    /// background `sleep` is its descendant. `nohup` matters: without it the terminal hang-up that follows the death of
    /// the session leader would kill the descendant by itself and the test could not tell killpg from a plain kill.
    /// Returns the descendant's pid with the parent's.
    #[cfg(unix)]
    fn spawn_with_descendant(state: &PtyHostState, id: &str, cwd: &Path) -> (u32, u32) {
        let mut bundle = open_pty_child(
            &["/bin/sh".to_string(), "-c".to_string(), "nohup sleep 300 >/dev/null 2>&1 & echo CHILD:$!; wait".to_string()],
            cwd,
            &[],
            24,
            80,
        )
        .expect("open sh pty");
        let parent = bundle.child.process_id().expect("sh has a pid");
        // Read until the descendant's pid line shows up (the PTY echoes it as one line).
        let mut seen = String::new();
        let mut chunk = [0u8; 256];
        let descendant = loop {
            let n = bundle.reader.read(&mut chunk).expect("read pty");
            assert!(n > 0, "pty closed before the descendant pid was printed: {seen:?}");
            seen.push_str(&String::from_utf8_lossy(&chunk[..n]));
            if let Some(pid) = seen
                .lines()
                .find_map(|l| l.trim().strip_prefix("CHILD:").and_then(|p| p.trim().parse::<u32>().ok()))
            {
                break pid;
            }
        };
        let PtyChild { child, master, writer, .. } = bundle;
        let sess = Session::new(child, master, writer, "claude".into(), cwd.to_string_lossy().into());
        state.register(id.into(), sess).unwrap();
        (parent, descendant)
    }

    #[cfg(unix)]
    fn pid_alive(pid: u32) -> bool {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    /// Wait (bounded) for a pid to disappear; a killed process may need a moment to be reaped by init.
    #[cfg(unix)]
    fn gone_within(pid: u32, ms: u64) -> bool {
        let end = std::time::Instant::now() + std::time::Duration::from_millis(ms);
        while std::time::Instant::now() < end {
            if !pid_alive(pid) {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        !pid_alive(pid)
    }

    #[cfg(unix)]
    #[test]
    fn kill_takes_the_descendants_of_the_vendor_cli_too() {
        let state = PtyHostState::default();
        let cwd = unique_tmpdir();
        let (_parent, descendant) = spawn_with_descendant(&state, "s", &cwd);
        assert!(pid_alive(descendant), "the descendant runs before Kill");
        state.kill("s").unwrap();
        assert!(gone_within(descendant, 3_000), "the vendor CLI's descendant must die with it (process group kill)");
        let _ = fs::remove_dir_all(&cwd);
    }

    /// A session of `script` in raw mode, drained as `spawn_pty_reader` does it. Hands back the bytes printed after READY.
    #[cfg(unix)]
    fn raw_session(state: &Arc<PtyHostState>, cwd: &Path, then: &str) -> Arc<std::sync::atomic::AtomicUsize> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let script = format!("stty raw -echo; echo READY; {then}");
        let bundle = open_pty_child(&["/bin/sh".into(), "-c".into(), script], cwd, &[("PATH".into(), "/usr/bin:/bin".into())], 80, 24).unwrap();
        let PtyChild { child, master, writer, mut reader } = bundle;
        state.register("s".into(), Session::new(child, master, writer, "claude".into(), "/w".into())).unwrap();
        let mut seen = Vec::new();
        while !seen.ends_with(b"READY\n") {
            let mut byte = [0u8; 1];
            assert_eq!(reader.read(&mut byte).unwrap(), 1);
            seen.push(byte[0]);
        }
        let printed = Arc::new(AtomicUsize::new(0));
        let (state, count) = (Arc::clone(state), Arc::clone(&printed));
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n @ 1..) = reader.read(&mut buf) {
                state.note_output("s", n);
                count.fetch_add(n, Ordering::SeqCst);
            }
        });
        printed
    }

    #[cfg(unix)]
    fn within(ms: u64, mut done: impl FnMut() -> bool) -> bool {
        let end = std::time::Instant::now() + std::time::Duration::from_millis(ms);
        while !done() {
            if std::time::Instant::now() > end {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        true
    }

    #[cfg(unix)]
    #[test]
    fn a_long_paste_goes_through_while_the_program_answers() {
        let state = Arc::new(PtyHostState::default());
        let cwd = unique_tmpdir();
        let printed = raw_session(&state, &cwd, "exec cat");
        let writing = {
            let state = Arc::clone(&state);
            std::thread::spawn(move || (0..30).for_each(|_| state.write_input("s", &[b'x'; 10_000]).unwrap()))
        };
        assert!(within(5_000, || writing.is_finished()), "typing waits for the program");
        assert!(within(20_000, || printed.load(std::sync::atomic::Ordering::SeqCst) == 300_000), "all of it arrives");
        state.kill("s").unwrap();
        let _ = fs::remove_dir_all(&cwd);
    }

    #[cfg(unix)]
    #[test]
    fn a_session_whose_program_does_not_read_can_be_stopped() {
        for all in [false, true] {
            let state = Arc::new(PtyHostState::default());
            let cwd = unique_tmpdir();
            raw_session(&state, &cwd, "exec sleep 300");
            let writing = {
                let state = Arc::clone(&state);
                std::thread::spawn(move || (0..30).for_each(|_| state.write_input("s", &[b'x'; 10_000]).unwrap()))
            };
            std::thread::sleep(std::time::Duration::from_millis(300));
            let stopping = {
                let state = Arc::clone(&state);
                std::thread::spawn(move || if all { state.kill_all() } else { state.kill("s").unwrap() })
            };
            assert!(within(5_000, || stopping.is_finished()), "Stop waits for the paste");
            assert_eq!(state.running_count(), 0);
            assert!(writing.is_finished(), "typing waits for the program");
            assert!(state.write_input("s", b"x").is_err(), "nothing is typed after the end");
            let _ = fs::remove_dir_all(&cwd);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_closed_its_terminal_can_still_be_stopped() {
        let state = Arc::new(PtyHostState::default());
        let cwd = unique_tmpdir();
        raw_session(&state, &cwd, "trap '' HUP; exec sleep 300 </dev/null >/dev/null 2>&1");
        let ending = {
            let state = Arc::clone(&state);
            std::thread::spawn(move || state.mark_exited("s"))
        };
        std::thread::sleep(std::time::Duration::from_millis(200));
        let stopping = {
            let state = Arc::clone(&state);
            std::thread::spawn(move || state.kill("s").unwrap())
        };
        assert!(within(5_000, || stopping.is_finished() && ending.is_finished()), "Stop waits for the end");
        assert!(ending.join().unwrap().unwrap().2, "it was stopped, not ended by itself");
        let _ = fs::remove_dir_all(&cwd);
    }

    /// Writes down when the program has ended and when its input is closed. Ending takes a moment, as with a busy computer.
    #[cfg(unix)]
    #[derive(Debug, Clone)]
    struct Order(Arc<Mutex<Vec<&'static str>>>, bool);

    #[cfg(unix)]
    impl Order {
        fn note(&self, what: &'static str) {
            self.0.lock().unwrap().push(what);
        }
    }

    #[cfg(unix)]
    impl portable_pty::ChildKiller for Order {
        fn kill(&mut self) -> std::io::Result<()> {
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            Box::new(self.clone())
        }
    }

    #[cfg(unix)]
    impl Child for Order {
        fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
            Ok(None)
        }
        fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
            std::thread::sleep(std::time::Duration::from_millis(200));
            self.note("ended");
            Ok(portable_pty::ExitStatus::with_exit_code(0))
        }
        fn process_id(&self) -> Option<u32> {
            None
        }
    }

    #[cfg(unix)]
    impl Write for Order {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[cfg(unix)]
    impl Drop for Order {
        fn drop(&mut self) {
            if self.1 {
                self.note("input closed");
            }
        }
    }

    /// Closing the input types Enter (`portable-pty`): before the end, Stop would send off a line typed and not sent.
    #[cfg(unix)]
    #[test]
    fn a_stop_closes_the_input_only_after_the_program_has_ended() {
        for all in [false, true] {
            let state = PtyHostState::default();
            let notes = Arc::new(Mutex::new(vec![]));
            let master = native_pty_system().openpty(PtySize { rows: 5, cols: 20, pixel_width: 0, pixel_height: 0 }).unwrap().master;
            let (child, writer) = (Order(Arc::clone(&notes), false), Order(Arc::clone(&notes), true));
            state.register("s".into(), Session::new(Box::new(child), master, Box::new(writer), "claude".into(), "/w".into())).unwrap();
            state.write_input("s", b"not sent").unwrap();
            if all { state.kill_all() } else { state.kill("s").unwrap() }
            assert!(within(5_000, || notes.lock().unwrap().len() == 2), "the writing thread ends too");
            assert_eq!(*notes.lock().unwrap(), ["ended", "input closed"]);
        }
    }

    /// A child that is already reaped, whose pid the OS has since handed to somebody else: the fake reports `pid`
    /// (that of a live bystander leading its own process group) and does nothing when asked to die or be waited for.
    #[cfg(unix)]
    #[derive(Debug, Clone)]
    struct ReapedChild(u32);

    #[cfg(unix)]
    impl portable_pty::ChildKiller for ReapedChild {
        fn kill(&mut self) -> std::io::Result<()> {
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            Box::new(self.clone())
        }
    }

    #[cfg(unix)]
    impl Child for ReapedChild {
        fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
            Ok(Some(portable_pty::ExitStatus::with_exit_code(0)))
        }
        fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
            Ok(portable_pty::ExitStatus::with_exit_code(0))
        }
        fn process_id(&self) -> Option<u32> {
            Some(self.0)
        }
    }

    /// Codex P2 / teyit B1: a Kill that arrives after the session already ended (killed earlier, or exited by itself and
    /// reaped by `mark_exited`) must not signal anything: the pid may belong to an unrelated process group by now and
    /// `getpgid(pid) == pid` would not notice. Pid reuse itself cannot be forced, so the bystander stands in for it.
    #[cfg(unix)]
    #[test]
    fn kill_of_an_ended_session_never_signals_the_group_its_old_pid_now_leads() {
        use std::os::unix::process::CommandExt;
        for ended in [PtyState::Killed, PtyState::Exited] {
            let state = PtyHostState::default();
            let cwd = unique_tmpdir();
            let mut bystander = std::process::Command::new("/bin/sleep")
                .arg("300")
                .process_group(0) // leads its own group, exactly what a reused pid would look like
                .spawn()
                .expect("spawn bystander");
            let pid = bystander.id();
            // Any live PTY pair supplies the master/writer halves; only the child is the fake.
            let real = open_pty_child(&["/bin/cat".to_string()], &cwd, &[], 24, 80).unwrap();
            let PtyChild { child: mut real_child, master, writer, .. } = real;
            let mut session = Session::new(Box::new(ReapedChild(pid)), master, writer, "claude".into(), cwd.to_string_lossy().into());
            session.state = ended;
            state.0.lock().unwrap().insert("s".into(), session);
            state.kill("s").expect("kill of an ended session is still Ok for the caller");
            // A signal lands a moment later: give a wrongly sent SIGKILL up to a second to show.
            let end = std::time::Instant::now() + std::time::Duration::from_millis(1_000);
            while std::time::Instant::now() < end && bystander.try_wait().unwrap().is_none() {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            let still_alive = bystander.try_wait().unwrap().is_none();
            let _ = bystander.kill();
            let _ = bystander.wait();
            let _ = real_child.kill();
            let _ = real_child.wait();
            assert!(still_alive, "state {ended:?}: Kill must not signal the group a reaped pid now leads");
            let _ = fs::remove_dir_all(&cwd);
        }
    }

    #[cfg(unix)]
    #[test]
    fn kill_all_takes_the_descendants_on_shutdown_too() {
        let state = PtyHostState::default();
        let cwd = unique_tmpdir();
        let (_parent, descendant) = spawn_with_descendant(&state, "s", &cwd);
        assert!(pid_alive(descendant));
        state.kill_all();
        assert!(gone_within(descendant, 3_000), "shutdown must not leave a vendor descendant running");
        let _ = fs::remove_dir_all(&cwd);
    }

    // ── real-PTY smoke: /bin/echo runs in a PTY, output is read, exit captured ──

    #[cfg(unix)]
    fn read_to_end(reader: &mut Box<dyn Read + Send>) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    #[cfg(unix)]
    #[test]
    fn pty_smoke_echo_reads_output_and_captures_exit() {
        // Baseline (no sandbox): proves the PTY open / read / exit path on any unix.
        let cwd = unique_tmpdir();
        let mut bundle = open_pty_child(
            &["/bin/echo".to_string(), "pty-hi".to_string()],
            &cwd,
            &[],
            24,
            80,
        )
        .expect("open echo pty");
        let out = read_to_end(&mut bundle.reader);
        assert!(out.contains("pty-hi"), "PTY output must be readable: {out:?}");
        let status = bundle.child.wait().expect("reap echo");
        assert!(status.success(), "echo must exit 0");
        let _ = fs::remove_dir_all(&cwd);
    }

    // ── macOS: the SAME smoke through the real sandbox wrap ──

    #[cfg(target_os = "macos")]
    #[test]
    fn pty_smoke_echo_under_sandbox_wrap() {
        use super::super::sandbox;
        if !Path::new("/usr/bin/sandbox-exec").is_file() {
            return; // no launcher (unexpected on macOS) → skip rather than fail
        }
        // cwd MUST live under $HOME — a /var/folders temp dir is (correctly)
        // rejected as a write root by validate, so we build a home-anchored dir.
        let home = PathBuf::from(std::env::var("HOME").expect("HOME set on macOS"));
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let cwd = home.join(format!("braavo-pty-test-{n}-{}", std::process::id()));
        fs::create_dir_all(&cwd).unwrap();

        let resolved = sandbox::resolve_policy(&pty_policy(&cwd, None)).expect("cwd resolves");
        let wrapped = sandbox::wrap_command(
            &["/bin/echo".to_string(), "sandboxed-hi".to_string()],
            &resolved,
        )
        .expect("wrap");
        let env = vec![
            ("HOME".to_string(), home.to_string_lossy().into_owned()),
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("TERM".to_string(), "xterm-256color".to_string()),
        ];
        let mut bundle = open_pty_child(&wrapped, &cwd, &env, 24, 80).expect("open sandboxed echo pty");
        let out = read_to_end(&mut bundle.reader);
        assert!(out.contains("sandboxed-hi"), "sandboxed PTY output must be readable: {out:?}");
        let status = bundle.child.wait().expect("reap sandboxed echo");
        assert!(status.success(), "sandboxed echo must exit 0 under the vendor profile");
        let _ = fs::remove_dir_all(&cwd);
    }
}
