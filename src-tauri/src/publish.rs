//! BRA-UI-10 "Yayına hazırla" — the host half of the publish flow (default OFF in the UI).
//!
//! Deliberately NOT a general git or HTTP bridge. Three governed actions, each with fixed argv and
//! a one-time approval token bound to its exact fields (see `lib.rs`):
//!   * `git.commit` — the reviewed state (see `review`), written with `commit-tree` onto a new branch
//!   * `git.push`   — `git push --no-verify <verified github.com url> <approved commit>:refs/heads/<branch>` (never force or
//!     delete, no other refspec; no token)
//!   * `github.pr`  — `POST /repos/{owner}/{repo}/pulls` on api.github.com with the user's own PAT
//!
//! The PAT lives only in the OS keychain. It is read here, inside the host, for exactly ONE use: the
//! `POST /pulls` call (a stdin curl config). It never touches `git push`, which authenticates with the
//! user's own git identity (credential helper or SSH). It is never returned to the webview, logged,
//! put in argv, or put in an error string. Errors cross the boundary as
//! stable codes (`publish:<code>`), never as git/curl output (which can echo a remote URL).

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

pub const MAX_BRANCH: usize = 100;
pub const MAX_TITLE: usize = 200;
pub const MAX_BODY: usize = 4000;
/// The only host the PR call may reach.
pub const GITHUB_API: &str = "https://api.github.com";

/// Stable error codes shown (as words) by the UI. Raw git/curl output never leaves this module.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PubErr {
    InvalidBranch,
    InvalidText,
    NothingToPublish,
    TooMany,
    SecretFile,
    NoPat,
    KeychainUnavailable,
    BranchExists,
    Identity,
    CommitFailed,
    WrongBranch,
    PushRejected,
    NoWriteAccess,
    Unauthorized,
    NotFound,
    RateLimit,
    Network,
    Conflict,
    UnsafeConfig,
    GitAuth,
    ChangesChanged,
    PartlyStaged,
    NotSignedIn,
    /// The commits that would go out are not the ones that were shown.
    OutgoingChanged,
    /// GitHub has commits this computer has not fetched, so it cannot be told whether something unseen would go out.
    RemoteMoved,
    TooManyCommits,
    /// An older commit that would go out holds a secret-looking file.
    SecretOutgoing,
    /// The only change is a separate repository inside the project.
    NestedOnly,
    /// The yes ran out, or something ended it. The step did not run.
    ApprovalExpired,
    /// The keychain refused to be read: whether there is a key, or a sign-in, is not known.
    KeychainUnreadable,
    GitTooOld,
    /// The origin names another repository than the one that was approved.
    OriginChanged,
    /// The push ran, and nothing proves whether the branch arrived.
    PushUnsure,
    /// The repository's config changed while the push ran: neither where it went nor whether it arrived is certain.
    ConfigInPush,
    /// The request for the PR may have reached GitHub, and nothing proves whether it was opened.
    PrUnsure,
    /// GitHub says that the PR is there, but sent no link that may be shown.
    PrNoLink,
    Unknown,
}

impl PubErr {
    pub fn code(self) -> &'static str {
        match self {
            PubErr::InvalidBranch => "invalidBranch",
            PubErr::InvalidText => "invalidText",
            PubErr::NothingToPublish => "nothingToPublish",
            PubErr::TooMany => "tooMany",
            PubErr::SecretFile => "secretFile",
            PubErr::NoPat => "noPat",
            PubErr::KeychainUnavailable => "keychainUnavailable",
            PubErr::BranchExists => "branchExists",
            PubErr::Identity => "identity",
            PubErr::CommitFailed => "commitFailed",
            PubErr::WrongBranch => "wrongBranch",
            PubErr::PushRejected => "pushRejected",
            PubErr::NoWriteAccess => "noWriteAccess",
            PubErr::Unauthorized => "unauthorized",
            PubErr::NotFound => "notFound",
            PubErr::RateLimit => "rateLimit",
            PubErr::Network => "network",
            PubErr::Conflict => "conflict",
            PubErr::UnsafeConfig => "unsafeConfig",
            PubErr::GitAuth => "gitAuth",
            PubErr::ChangesChanged => "changesChanged",
            PubErr::PartlyStaged => "partlyStaged",
            PubErr::NotSignedIn => "notSignedIn",
            PubErr::OutgoingChanged => "outgoingChanged",
            PubErr::RemoteMoved => "remoteMoved",
            PubErr::TooManyCommits => "tooManyCommits",
            PubErr::SecretOutgoing => "secretOutgoing",
            PubErr::NestedOnly => "nestedOnly",
            PubErr::ApprovalExpired => "approvalExpired",
            PubErr::KeychainUnreadable => "keychainUnreadable",
            PubErr::GitTooOld => "gitTooOld",
            PubErr::OriginChanged => "originChanged",
            PubErr::PushUnsure => "pushUnsure",
            PubErr::ConfigInPush => "configInPush",
            PubErr::PrUnsure => "prUnsure",
            PubErr::PrNoLink => "prNoLink",
            PubErr::Unknown => "unknown",
        }
    }
    pub fn msg(self) -> String {
        format!("publish:{}", self.code())
    }
    /// Reading the state again after the yes: what these say was not so before, so it has changed since.
    pub fn after_yes(self) -> PubErr {
        match self {
            PubErr::NothingToPublish | PubErr::PartlyStaged | PubErr::NestedOnly => PubErr::ChangesChanged,
            e => e,
        }
    }
}

// ── validation ───────────────────────────────────────────────────────────────

/// Branch names the flow may create or push. Stricter than git: letters, digits and `._/-` only, so a
/// name can never be an option (`-x`), a refspec (`+a:b`, `a:b`), a revision expression (`a..b`, `@{`),
/// or carry a shell/ref-injection character. Mirrors `isValidBranch` in `src/publish.ts`.
pub fn is_valid_branch(b: &str) -> bool {
    if b.is_empty() || b.len() > MAX_BRANCH || b == "HEAD" || b == "@" {
        return false;
    }
    if !b.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-')) {
        return false;
    }
    let first = b.chars().next().unwrap_or('-');
    if matches!(first, '-' | '/' | '.') || b.ends_with('/') || b.ends_with('.') || b.ends_with(".lock") {
        return false;
    }
    if b.contains("..") || b.contains("//") {
        return false;
    }
    b.split('/').all(|seg| !seg.is_empty() && !seg.starts_with('.') && !seg.ends_with(".lock"))
}

/// PR/commit text: bounded, no NUL. Newlines are fine in the body only.
pub fn valid_title(t: &str) -> bool {
    let n = t.trim().chars().count();
    (1..=MAX_TITLE).contains(&n) && !t.chars().any(|c| c == '\0' || c == '\n' || c == '\r')
}
pub fn valid_body(b: &str) -> bool {
    b.chars().count() <= MAX_BODY && !b.contains('\0')
}

fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Names and folders that commonly hold secrets. Same family as the attachment guard (UI-09), plus
/// the credential folders. A match stops the commit before anything is staged.
pub fn is_secret_path(path: &str) -> bool {
    let p = path.replace('\\', "/").to_ascii_lowercase();
    if p.split('/').any(|seg| matches!(seg, ".ssh" | ".aws" | ".gnupg" | ".kube" | ".docker")) {
        return true;
    }
    let b = base_name(&p);
    if b == ".env" || b.starts_with(".env.") || b.ends_with(".env") || b == ".envrc" || b.starts_with("config.env") {
        return true;
    }
    if [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"].iter().any(|e| b.ends_with(e)) || b.contains(".key.") {
        return true;
    }
    for pre in ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"] {
        if b == pre || b.starts_with(&format!("{pre}.")) {
            return true;
        }
    }
    for stem in ["credential", "credentials", "secret", "secrets"] {
        if b == stem || b.starts_with(&format!("{stem}.")) {
            return true;
        }
    }
    b == ".npmrc" || b == ".netrc" || b == ".pypirc"
}

/// THE canonical order of the file list: plain UTF-8 byte order, duplicates dropped. The UI sorts with the same rule
/// (`byteSort` in publish.ts) and the host sorts before it builds the token binding, so both sides bind the same bytes
/// whatever order git or the changes list produced them in.
pub fn canonical_files(mut files: Vec<String>) -> Vec<String> {
    files.sort();
    files.dedup();
    files
}

/// The paths `git add` may receive. They come from `changed_files_in`, and are re-checked here so the
/// choke point does not trust its caller: relative, no `..`, not an option, not inside `.git`.
pub fn validate_publish_files(files: &[String]) -> Result<(), PubErr> {
    if files.is_empty() {
        return Err(PubErr::NothingToPublish);
    }
    for f in files {
        let norm = f.replace('\\', "/");
        let bad = f.is_empty()
            || f.contains('\0')
            || f.contains('\n')
            || f.starts_with('"') // git quoted an unusual name (quote/control char): refuse rather than guess
            || norm.starts_with('/')
            || norm.starts_with('-')
            || norm.starts_with(':') // pathspec magic (`:(glob)…`, `:/…`)
            || norm.split('/').any(|s| s == ".." || s == ".git")
            || (norm.len() > 1 && norm.as_bytes()[1] == b':'); // C:\...
        if bad {
            return Err(PubErr::InvalidText);
        }
    }
    if files.iter().any(|f| is_secret_path(f)) {
        return Err(PubErr::SecretFile);
    }
    Ok(())
}

/// True when a `git push` argv carries anything but the one allowed shape. Defence in depth: the argv is
/// built from fixed pieces plus a validated branch, and still checked here before it runs.
pub fn push_argv_denied(argv: &[String], expected_url: &str) -> bool {
    let a: Vec<&str> = argv.iter().map(|s| s.as_str()).collect();
    for s in &a {
        let l = s.to_ascii_lowercase();
        if l.starts_with("--force") || l == "-f" || l.starts_with("--delete") || l == "-d" || l.starts_with("--mirror")
            || l.starts_with("--prune") || l.starts_with("--receive-pack") || l.starts_with("--exec")
            || s.starts_with('+') || s.starts_with(':')
        {
            return true;
        }
    }
    // exactly: push --no-verify <the verified explicit URL> <commit>:refs/heads/<branch>. Never the `origin` name: its URL,
    // pushurl and any insteadOf rewrite live in repo config the user's tooling (or a hostile repo) controls. The source is
    // always a full commit id: git would read a branch name only later, and somebody may have moved it by then.
    !(a.len() == 4 && a[0] == "push" && a[1] == "--no-verify" && a[2] == expected_url
        && a[3].split_once(":refs/heads/").is_some_and(|(commit, branch)| is_commit_id(commit) && is_valid_branch(branch)))
}

/// A full git object id (SHA-1 or SHA-256 repository), never a name or an abbreviation.
pub fn is_commit_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The push of ONE commit to one branch. The commit is named by its id, so nothing added later can go out with it.
pub fn push_argv(url: &str, commit: &str, branch: &str) -> Vec<String> {
    vec!["push".into(), "--no-verify".into(), url.into(), format!("{commit}:refs/heads/{branch}")]
}

/// The one URL a push may go to, built from the approved owner/repo (never from `origin`'s raw string).
pub fn push_url(owner: &str, repo: &str, https: bool) -> String {
    if https { format!("https://github.com/{owner}/{repo}.git") } else { format!("git@github.com:{owner}/{repo}.git") }
}

// ── remote parsing ───────────────────────────────────────────────────────────

/// `(owner, repo)` of a github.com remote; the credential part of a URL is dropped here, never kept.
/// Accepts https://[user[:pw]@]github.com/o/r[.git] and git@github.com:o/r[.git] / ssh://git@github.com/o/r.
pub fn parse_github_remote(url: &str) -> Option<(String, String, bool)> {
    let u = url.trim();
    if u.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '?' | '#' | '\\')) {
        return None;
    }
    let (rest, https) = if let Some(r) = u.strip_prefix("https://") {
        // The authority is everything before the FIRST '/'. userinfo is stripped from it alone, and what
        // is left must be exactly `github.com` (no port, no lookalike): `https://evil.com/x@github.com/o/r`
        // has authority `evil.com` and is refused.
        let (authority, path) = r.split_once('/')?;
        let host = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
        if host != "github.com" {
            return None;
        }
        (path.to_string(), true)
    } else if let Some(r) = u.strip_prefix("git@github.com:") {
        (r.to_string(), false)
    } else {
        let r = u.strip_prefix("ssh://git@github.com/")?;
        (r.to_string(), false)
    };
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let mut it = rest.split('/');
    let (o, r) = (it.next()?, it.next()?);
    if it.next().is_some() || !slug_ok(o) || !slug_ok(r) {
        return None;
    }
    Some((o.to_string(), r.to_string(), https))
}

fn slug_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 100 && s != "." && s != ".." && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

// ── PAT shape ────────────────────────────────────────────────────────────────

/// A pasted token: printable ASCII, no spaces, sane length. Not a validity check (GitHub decides that).
pub fn pat_shape_ok(pat: &str) -> bool {
    let p = pat.trim();
    p.len() >= 20 && p.len() <= 255 && p.bytes().all(|b| b.is_ascii_graphic())
}

// ── git ──────────────────────────────────────────────────────────────────────

pub struct GitOut {
    pub ok: bool,
    /// Exit code (`None` when killed by a signal). `git config` exit 1 means "no such key"; anything else is a read error.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Run `git` with fixed args (no shell), never prompting. `extra_env` carries nothing secret.
pub fn run_git(cwd: &str, args: &[&str]) -> Result<GitOut, PubErr> {
    run_git_with(cwd, args, &[], None)
}

#[cfg(windows)]
const NULL_CONFIG: &str = "NUL";
#[cfg(not(windows))]
const NULL_CONFIG: &str = "/dev/null";

/// `hardened` is for the push: the repo's own config must not run a hook on it (hooks point at an EMPTY dir) or switch TLS
/// verification off. No token is involved: the push authenticates with the user's own git identity (credential helper or
/// SSH), so the user's global config is read as usual. `extra_env` carries nothing secret.
pub fn run_git_with(cwd: &str, args: &[&str], extra_env: &[(&str, &str)], hardened: Option<&Path>) -> Result<GitOut, PubErr> {
    run_git_full(cwd, args, extra_env, hardened, None)
}

const NO_FILE: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };

/// Like `run_git_with`, with an optional overall deadline: past it the child is killed and the result is `Network` (a push that
/// stops answering must not hang the app). Output is drained on threads so a full pipe cannot stall the child.
pub fn run_git_full(cwd: &str, args: &[&str], extra_env: &[(&str, &str)], hardened: Option<&Path>, timeout: Option<std::time::Duration>) -> Result<GitOut, PubErr> {
    run_git_input(cwd, args, extra_env, hardened, timeout, None)
}

/// `input` goes to the child's stdin: a list of ids can be longer than a command line may be.
fn run_git_input(cwd: &str, args: &[&str], extra_env: &[(&str, &str)], hardened: Option<&Path>, timeout: Option<std::time::Duration>, input: Option<String>) -> Result<GitOut, PubErr> {
    let mut cmd = Command::new("git");
    // BRA-090 / ajan-2: EVERY host git call is made with the two repo-config command hooks that run on plain
    // status/diff/add/commit/switch switched off: `core.fsmonitor` (a command run on `git status`) and `core.hooksPath`
    // (pre-commit, post-checkout, ...). A sandboxed vendor CLI that can write `.git/config` or `.git/hooks/*` must not
    // get the app (outside the sandbox, with the user's rights) to run its command. `git config` queries are exempt:
    // `-c` pins would show up in their own listings (see `push_config_clean`). The push adds its own empty hooks dir below.
    if args.first().copied() != Some("config") {
        cmd.arg("-c").arg("core.fsmonitor=false");
        cmd.arg("-c").arg(format!("core.hooksPath={NULL_CONFIG}"));
        // Nothing here reaches into a submodule: it has a config of its own, and a push would send its commits unseen.
        cmd.arg("-c").arg("submodule.recurse=false");
        cmd.arg("-c").arg("push.recurseSubmodules=no");
        // Tags go out only when somebody asks for them; nobody is asked here.
        cmd.arg("-c").arg("push.followTags=false");
    }
    if let Some(hooks) = hardened {
        for c in ["http.sslVerify=true", "http.https://github.com/.sslVerify=true", "http.followRedirects=false"] {
            cmd.arg("-c").arg(c);
        }
        cmd.arg("-c").arg(format!("core.hooksPath={}", hooks.display()));
        cmd.env_remove("GIT_SSL_NO_VERIFY");
    }
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let mut child = cmd
        .args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        // `refs/replace/*` shows another object than the one that is committed and pushed.
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        // The same for the older way to say that a commit has other parents.
        .env("GIT_GRAFT_FILE", NO_FILE)
        // A missing object is not fetched: the repository's own config names the program for that. An older git does not
        // know this switch: see `fetches_nothing`.
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_EDITOR", "true")
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| PubErr::Unknown)?;
    if let (Some(text), Some(mut pipe)) = (input, child.stdin.take()) {
        // On a thread of its own: the child may fill its output before it has read everything.
        std::thread::spawn(move || pipe.write_all(text.as_bytes()));
    }
    fn drain<R: Read + Send + 'static>(r: Option<R>) -> std::sync::mpsc::Receiver<Vec<u8>> {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut b = Vec::new();
            if let Some(mut r) = r {
                let _ = r.read_to_end(&mut b);
            }
            let _ = tx.send(b);
        });
        rx
    }
    let (out_rx, err_rx) = (drain(child.stdout.take()), drain(child.stderr.take()));
    let deadline = timeout.map(|t| std::time::Instant::now() + t);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if deadline.is_some_and(|d| std::time::Instant::now() >= d) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(PubErr::Network); // readers are left to end on their own (a grandchild may hold the pipe)
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(_) => return Err(PubErr::Unknown),
        }
    };
    let grab = |rx: std::sync::mpsc::Receiver<Vec<u8>>| rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap_or_default();
    Ok(GitOut {
        ok: status.success(),
        code: status.code(),
        stdout: String::from_utf8_lossy(&grab(out_rx)).to_string(),
        stderr: String::from_utf8_lossy(&grab(err_rx)).to_string(),
    })
}

// ── an older git ─────────────────────────────────────────────────────────────

/// From this version on git knows `GIT_NO_LAZY_FETCH` for certain.
const GIT_WITH_SWITCH: (u32, u32) = (2, 45);
/// Below this one it cannot list the files of a merge the way `outgoing` asks for.
const GIT_OLDEST: (u32, u32) = (2, 31);

/// `git version 2.39.3 (Apple Git-146)` is (2, 39).
fn parse_git_version(text: &str) -> Option<(u32, u32)> {
    let mut parts = text.trim().strip_prefix("git version ")?.split(['.', ' ']);
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

#[cfg(test)]
thread_local! { static PRETEND_GIT: std::cell::Cell<Option<(u32, u32)>> = const { std::cell::Cell::new(None) }; }

/// Asked once while the app runs. An answer that cannot be read is not kept.
fn git_version(cwd: &str) -> Option<(u32, u32)> {
    #[cfg(test)]
    if let Some(v) = PRETEND_GIT.get() {
        return Some(v);
    }
    static VERSION: std::sync::OnceLock<(u32, u32)> = std::sync::OnceLock::new();
    if let Some(v) = VERSION.get() {
        return Some(*v);
    }
    let v = parse_git_version(&run_git(cwd, &["version"]).ok()?.stdout)?;
    Some(*VERSION.get_or_init(|| v))
}

/// No step of the publish flow lets git fetch a missing object by itself. A git without the switch for that is used only
/// where it has nothing to fetch from: no config it reads names a partial clone. Otherwise the step is refused.
pub fn fetches_nothing(cwd: &str) -> Result<(), PubErr> {
    let version = git_version(cwd).ok_or(PubErr::Unknown)?;
    if version >= GIT_WITH_SWITCH {
        return Ok(());
    }
    if version < GIT_OLDEST {
        return Err(PubErr::GitTooOld);
    }
    match run_git(cwd, &["config", "--get-regexp", r"^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$"]) {
        Ok(o) if !o.ok && o.code == Some(1) && o.stdout.trim().is_empty() => Ok(()),
        _ => Err(PubErr::GitTooOld),
    }
}

/// Parse the `remote.*` keys of the repo config. Refuses: a section name that is not a plain alias (contains ':' or
/// '/'), any `pushurl`/`proxy`/`receivepack`/`uploadpack`, and any `url` whose value is not the SAME github owner/repo
/// as the explicit push URL (so a normal `origin` clone passes, a re-pointed or extra remote does not).
fn remote_keys_ok(listing: &str, expected: &(String, String)) -> bool {
    for line in listing.lines() {
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        let key = key.to_ascii_lowercase();
        let Some(rest) = key.strip_prefix("remote.") else { continue };
        let Some((name, var)) = rest.rsplit_once('.') else { return false };
        if name.is_empty() || name.contains(':') || name.contains('/') {
            return false;
        }
        match var {
            "pushurl" | "proxy" | "receivepack" | "uploadpack" => return false,
            "url" => match parse_github_remote(value.trim()) {
                Some((o, r, _)) if o == expected.0 && r == expected.1 => {}
                _ => return false,
            },
            _ => {}
        }
    }
    true
}

/// A push is only made from a repo whose own config cannot redirect or weaken it. Any repo-level `http.*`,
/// `url.*` (insteadOf/pushInsteadOf), `include.*`, `credential.*` (a repo-level helper runs a command with the user's identity), `protocol.*` or `core.sshCommand/hooksPath/gitProxy/askPass/fsmonitor/editor` key refuses it, and the
/// `remote.*` keys must pass `remote_keys_ok` (system/global config is not read: env switches them off).
/// `git config` exit 1 with no output = no such key.
pub fn push_config_clean(cwd: &str, expected: &(String, String)) -> bool {
    // No `-c` pins here (they would show up in the listing themselves).
    let re = r"^(http\.|url\.|include\.|includeif\.|credential\.|protocol\.|core\.(sshcommand|hookspath|gitproxy|askpass|fsmonitor|editor))";
    let env = [("GIT_CONFIG_NOSYSTEM", "1"), ("GIT_CONFIG_GLOBAL", NULL_CONFIG)];
    if !matches!(run_git_with(cwd, &["config", "--get-regexp", re], &env, None), Ok(o) if !o.ok && o.code == Some(1) && o.stdout.trim().is_empty()) {
        return false;
    }
    match run_git_with(cwd, &["config", "--get-regexp", r"^remote\."], &env, None) {
        Ok(o) if o.ok => remote_keys_ok(&o.stdout, expected),
        Ok(o) => o.code == Some(1) && o.stdout.trim().is_empty(), // exit 1 only: no remote keys at all (128 = unreadable config, not clean)
        Err(_) => false,
    }
}

/// Repo-local config keys that make `git status`, `diff`, `add` or `commit` run a command (so a repo whose `.git/config`
/// was written by a compromised sandboxed session is never touched by the app): `include.*` (pulls in any other file),
/// `diff.external` and `diff.<driver>.command|textconv`, `filter.<driver>.clean|smudge|process`, `gpg.*program`,
/// `gpg.*defaultKeyCommand` (ssh signing runs it for the key).
/// (`core.fsmonitor` and `core.hooksPath` are switched off for every call instead, see `run_git_full`.)
/// The standard git-lfs trio is allowed only with its exact stock values.
const EXEC_KEYS_RE: &str = r"^(include\.|includeif\.|diff\.external$|diff\..*\.(command|textconv)$|filter\..*\.(clean|smudge|process)$|gpg\.(.*\.)?program$|gpg\..*defaultkeycommand$)";

fn is_stock_lfs_filter(key: &str, value: &str) -> bool {
    matches!(
        (key, value.trim()),
        ("filter.lfs.clean", "git-lfs clean -- %f") | ("filter.lfs.smudge", "git-lfs smudge -- %f") | ("filter.lfs.process", "git-lfs filter-process")
    )
}

/// `true` only when the repository's own config (system/global are not read: they are the user's) names no command the
/// app's git calls would run. Fail-closed: an unreadable config is not clean. `git config` exit 1 with no output = no such key.
pub fn exec_config_clean(cwd: &str) -> bool {
    let env = [("GIT_CONFIG_NOSYSTEM", "1"), ("GIT_CONFIG_GLOBAL", NULL_CONFIG)];
    match run_git_with(cwd, &["config", "--get-regexp", EXEC_KEYS_RE], &env, None) {
        Ok(o) if !o.ok && o.code == Some(1) && o.stdout.trim().is_empty() => true,
        Ok(o) if o.ok => o.stdout.lines().all(|l| {
            let (k, v) = l.split_once(' ').unwrap_or((l, ""));
            is_stock_lfs_filter(&k.to_ascii_lowercase(), v)
        }),
        _ => false,
    }
}

/// Remove leftovers of a crashed push: hooks dirs (`hooks-*`) older than `min_age` (zero at startup). Best effort; never
/// touches anything else.
pub fn sweep_stale(tmp_root: &Path, min_age: std::time::Duration) {
    let Ok(rd) = std::fs::read_dir(tmp_root) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).map_or(true, |a| a >= min_age);
        if !old {
            continue;
        }
        if name.starts_with("hooks-") && e.path().is_dir() {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// A fresh, empty, owner-only hooks directory for ONE push; removed on drop.
struct TempHooks(std::path::PathBuf);
impl TempHooks {
    fn create(root: &Path) -> Result<Self, PubErr> {
        std::fs::create_dir_all(root).map_err(|_| PubErr::Unknown)?;
        let ns = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let dir = root.join(format!("hooks-{}-{ns}", std::process::id()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|_| PubErr::Unknown)?;
        }
        #[cfg(not(unix))]
        std::fs::create_dir(&dir).map_err(|_| PubErr::Unknown)?;
        Ok(TempHooks(dir))
    }
}
impl Drop for TempHooks {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The push, as ONE call: re-check the repo config, push to the explicit URL with the hardened flags (a fresh empty hooks
/// dir under `tmp_root`, deleted afterwards), then re-check that the config did not change during the push. No token is
/// involved: authentication is the user's own git identity (credential helper or SSH), never prompted for (`GIT_TERMINAL_PROMPT=0`).
///
/// `approved` is the list the person said yes to. The other side is asked again here, and nothing goes out that is not in it.
///
/// `Ok`: the other side took the branch. Every error but `PushUnsure` and `ConfigInPush` proves that it did not.
pub fn guarded_push(cwd: &str, url: &str, approved: &Outgoing, branch: &str, tmp_root: &Path) -> Result<(), PubErr> {
    guarded_push_inner(cwd, url, approved, branch, tmp_root, true, PUSH_TIMEOUT)
}

/// Overall limit for one push; past it the child is killed, and whether the branch arrived is not known.
pub const PUSH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

/// ssh must never wait for a passphrase or a host-key question (no terminal): `BatchMode=yes` plus a connect timeout, unless the
/// user set their own ssh command (`GIT_SSH_COMMAND`, `GIT_SSH`, global `core.sshCommand`). Then theirs stays and only the overall
/// timeout bounds the push.
fn ssh_batch_env(cwd: &str) -> Vec<(&'static str, String)> {
    let own = std::env::var_os("GIT_SSH_COMMAND").is_some() || std::env::var_os("GIT_SSH").is_some()
        || matches!(run_git(cwd, &["config", "--get", "core.sshCommand"]), Ok(o) if o.ok && !o.stdout.trim().is_empty());
    if own { vec![] } else { vec![("GIT_SSH_COMMAND", "ssh -o BatchMode=yes -o ConnectTimeout=15".to_string())] }
}

/// `verify_target` is false only in tests that push to a local bare repository (not a github.com URL).
fn guarded_push_inner(cwd: &str, url: &str, approved: &Outgoing, branch: &str, tmp_root: &Path, verify_target: bool, timeout: std::time::Duration) -> Result<(), PubErr> {
    let commit = approved.commit.as_str();
    let argv = push_argv(url, commit, branch);
    if push_argv_denied(&argv, url) {
        return Err(PubErr::InvalidBranch);
    }
    // The branch must still stand on the approved commit. If it moves after this look, the approved commit goes out all the same.
    if branch_commit(cwd, branch).as_deref() != Some(commit) {
        return Err(PubErr::WrongBranch);
    }
    let expected = parse_github_remote(url).map(|(o, r, _)| (o, r)).unwrap_or_default();
    let there = remote_tips_inner(cwd, url, tmp_root, verify_target, timeout)?;
    // Fewer than approved is fine: somebody may have brought some of them there meanwhile.
    if outgoing(cwd, commit, &there)?.commits.iter().any(|now| !approved.commits.iter().any(|c| c.id == now.id)) {
        return Err(PubErr::OutgoingChanged);
    }
    let hooks = TempHooks::create(tmp_root)?;
    let args: Vec<&str> = argv.iter().map(|s| s.as_str()).collect();
    let ssh = ssh_batch_env(cwd);
    let env: Vec<(&str, &str)> = ssh.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let out = run_git_full(cwd, &args, &env, Some(&hooks.0), Some(timeout));
    drop(hooks);
    if !push_config_clean(cwd, &expected) {
        return Err(PubErr::ConfigInPush);
    }
    match out {
        Ok(o) if o.ok => Ok(()),
        Ok(o) => Err(after_push(&o.stderr)),
        Err(_) => Err(PubErr::PushUnsure),
    }
}

/// Longest wait for an answer while nothing is sent yet: somebody sits in front of the page.
const LOOK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The branches and tags that the repository at `url` has right now (`ls-remote`). Sends nothing of this folder. It signs in
/// as the push does, with the same checks before it: nothing in the repository's own config can redirect it or run a command.
pub fn remote_tips(cwd: &str, url: &str, tmp_root: &Path) -> Result<String, PubErr> {
    remote_tips_inner(cwd, url, tmp_root, true, LOOK_TIMEOUT)
}

fn remote_tips_inner(cwd: &str, url: &str, tmp_root: &Path, verify_target: bool, timeout: std::time::Duration) -> Result<String, PubErr> {
    let expected = parse_github_remote(url).map(|(o, r, _)| (o, r)).unwrap_or_default();
    if !push_config_clean(cwd, &expected) || (verify_target && !push_target_matches(cwd, url, &expected)) {
        return Err(PubErr::UnsafeConfig);
    }
    let hooks = TempHooks::create(tmp_root)?;
    let ssh = ssh_batch_env(cwd);
    let env: Vec<(&str, &str)> = ssh.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let there = run_git_full(cwd, &["ls-remote", "--heads", "--tags", url], &env, Some(&hooks.0), Some(timeout))?;
    // No answer, no sign-in: nothing has gone out.
    if there.ok { Ok(there.stdout) } else { Err(classify_push_failure(&there.stderr)) }
}

/// What a push that ran and did not succeed proves. `PushUnsure` unless the other side refused the branch, or the
/// connection was never made: a line that broke in between says nothing about what had arrived.
pub fn after_push(stderr: &str) -> PubErr {
    let lines: Vec<String> = stderr.lines().map(|l| l.trim().to_ascii_lowercase()).collect();
    let has = |w: &str| lines.iter().any(|l| l.contains(w));
    let why = classify_push_failure(stderr);
    if lines.iter().any(|l| l.starts_with("! [rejected]") || l.starts_with("! [remote rejected]")) {
        return if why == PubErr::GitAuth { why } else { PubErr::PushRejected };
    }
    // An HTTP answer that refuses the upload itself.
    let refused = lines.iter().any(|l| l.contains("rpc failed") && ["401", "403", "404"].iter().any(|c| has_status_code(l, c)));
    let broken = ["rpc failed", "hung up", "unexpected disconnect", "early eof", "[remote failure]"].iter().any(|w| has(w));
    match why {
        PubErr::Unknown => PubErr::PushUnsure,
        _ if broken && !refused => PubErr::PushUnsure,
        why => why,
    }
}

/// The push goes where the user approved: `origin`'s push URL (as git resolves it, rewrites included) and the explicit URL
/// (resolved the same way, so a global `insteadOf` is seen) must both name the approved owner/repo on github.com. A rewrite
/// to another repository or host means no push. https and ssh forms of the same repository are the same target.
pub fn push_target_matches(cwd: &str, url: &str, expected: &(String, String)) -> bool {
    let same = |o: &GitOut| {
        o.ok && matches!(parse_github_remote(o.stdout.trim()), Some((a, b, _)) if a == expected.0 && b == expected.1)
    };
    match run_git(cwd, &["remote", "get-url", "--push", "origin"]) {
        Ok(o) if same(&o) => {}
        _ => return false,
    }
    matches!(run_git(cwd, &["ls-remote", "--get-url", url]), Ok(o) if same(&o))
}

pub fn current_branch(cwd: &str) -> Option<String> {
    let o = run_git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]).ok()?;
    let b = o.stdout.trim().to_string();
    (o.ok && !b.is_empty() && b != "HEAD").then_some(b)
}

/// The commit a local branch stands on.
pub fn branch_commit(cwd: &str, branch: &str) -> Option<String> {
    let o = run_git(cwd, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}^{{commit}}")]).ok()?;
    let id = o.stdout.trim().to_string();
    (o.ok && is_commit_id(&id)).then_some(id)
}

/// The repository root. `git status` reports paths relative to it, so `git add` must run there, not in a subfolder.
pub fn repo_root(cwd: &str) -> Option<String> {
    let o = run_git(cwd, &["rev-parse", "--show-toplevel"]).ok()?;
    let r = o.stdout.trim().to_string();
    (o.ok && !r.is_empty()).then_some(r)
}

pub fn origin_remote(cwd: &str) -> Option<(String, String, bool)> {
    let o = run_git(cwd, &["remote", "get-url", "origin"]).ok()?;
    if !o.ok {
        return None;
    }
    parse_github_remote(o.stdout.trim())
}

/// The repository's default branch (what a PR targets). Falls back to `main`.
pub fn default_base(cwd: &str) -> String {
    if let Ok(o) = run_git(cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) {
        if o.ok {
            if let Some(b) = o.stdout.trim().strip_prefix("origin/") {
                if is_valid_branch(b) {
                    return b.to_string();
                }
            }
        }
    }
    "main".to_string()
}

/// Classify a failed `git commit` / `git switch` from its stderr. Only the code leaves this module.
pub fn classify_commit_failure(stderr: &str) -> PubErr {
    let s = stderr.to_ascii_lowercase();
    if s.contains("already exists") {
        PubErr::BranchExists
    } else if s.contains("tell me who you are") || s.contains("empty ident") || s.contains("unable to auto-detect email") {
        PubErr::Identity
    } else if s.contains("nothing to commit") || s.contains("no changes added") {
        PubErr::NothingToPublish
    } else {
        PubErr::CommitFailed
    }
}

/// True when `code` appears in `line` as a standalone number: not part of a longer word or path (`app404`, `/404/`, `1.404`).
fn has_status_code(line: &str, code: &str) -> bool {
    let bytes = line.as_bytes();
    let mut from = 0;
    while let Some(i) = line[from..].find(code) {
        let at = from + i;
        let before = if at == 0 { b' ' } else { bytes[at - 1] };
        let after = bytes.get(at + code.len()).copied().unwrap_or(b' ');
        let edge = |c: u8| !(c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b'/' | b':'));
        if edge(before) && edge(after) {
            return true;
        }
        from = at + code.len();
    }
    false
}

/// Classify a failed `git push` (authentication problems all become `GitAuth`: the app's key plays no part in the push). Only git's own diagnostic lines count (`remote:`, `fatal:`, `error:`, ` ! [...]`), and
/// HTTP codes only as whole numbers, so a repository called `app404` or a number in a URL cannot steer the result.
pub fn classify_push_failure(stderr: &str) -> PubErr {
    let lines: Vec<String> = stderr
        .lines()
        .map(|l| l.trim().to_ascii_lowercase())
        .filter(|l| l.starts_with("remote:") || l.starts_with("fatal:") || l.starts_with("error:") || l.starts_with("! [") || l.starts_with("ssh:")
            || l.contains("permission denied (publickey") || l.contains("host key verification failed"))
        .collect();
    let any = |f: &dyn Fn(&str) -> bool| lines.iter().any(|l| f(l));
    let has = |w: &str| any(&|l: &str| l.contains(w));
    let code = |c: &str| any(&|l: &str| has_status_code(l, c));
    if has("could not resolve host") || any(&|l: &str| l.contains("unable to access") && (l.contains("timed out") || l.contains("resolve") || l.contains("connect"))) || has("network is unreachable") || has("connection refused")
        || has("could not resolve hostname") || has("no route to host") || any(&|l: &str| l.contains("connect to host") && (l.contains("timed out") || l.contains("refused") || l.contains("unreachable") || l.contains("no route"))) {
        PubErr::Network
    } else if has("could not read username") || has("could not read password") || has("terminal prompts disabled") || has("no such device or address")
        || has("permission denied (publickey") || has("host key verification failed")
        || code("401") || code("403") || code("404") || has("bad credentials") || has("authentication failed") || has("invalid username or password")
        || has("permission to") || has("write access") || has("repository not found")
    {
        // The push signs in with the user's own git identity, never with the app's access key: a missing or refused identity, a
        // wrong account or a repository this account cannot see all need the same fix, in Git.
        PubErr::GitAuth
    } else if has("non-fast-forward") || has("fetch first") || has("[rejected]") || has("protected branch") || has("hook declined") || has("denied to") {
        PubErr::PushRejected
    } else {
        PubErr::Unknown
    }
}

fn partially_staged(cwd: &str) -> Result<bool, PubErr> {
    let staged = run_git(cwd, &["diff", "--cached", "--name-only", "--no-renames", "--ignore-submodules=all", "-z"])?;
    let pending = run_git(cwd, &["diff", "--name-only", "--no-renames", "--ignore-submodules=all", "-z"])?;
    if !staged.ok || !pending.ok { return Err(PubErr::ChangesChanged); }
    let files: std::collections::HashSet<_> = staged.stdout.split_terminator('\0').collect();
    Ok(pending.stdout.split_terminator('\0').any(|f| files.contains(f)))
}

// ── the reviewed state ───────────────────────────────────────────────────────

/// One path of the reviewed state, as the commit will hold it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ReviewedFile {
    pub path: String,
    /// `A` new, `M` changed, `D` deleted, `T` another type (for example a file that became a link).
    pub status: String,
    pub added: u64,
    pub removed: u64,
    /// A separate git repository: the commit holds only a link to it, never its content.
    pub link: bool,
}

/// The exact state a commit would hold right now. `digest` covers the commit it is built on, the tree, and for every path
/// the kind of change, both file modes and both content ids. The token of `git.commit` is bound to it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Review {
    pub digest: String,
    pub files: Vec<ReviewedFile>,
    /// Separate git repositories inside the project that git does not know yet. They stay out: a link to them would send
    /// nothing of their content, and nobody else could open it.
    #[serde(rename = "leftOut")]
    pub left_out: Vec<String>,
    /// The commit it is built on.
    #[serde(skip)]
    pub head: String,
    #[serde(skip)]
    tree: String,
}

impl Review {
    pub fn paths(&self) -> Vec<String> {
        self.files.iter().map(|f| f.path.clone()).collect()
    }
    /// What the native dialog says about this state; made here, never by the page.
    pub fn dialog_lines(&self) -> Vec<String> {
        let count = |s: &str| self.files.iter().filter(|f| f.status == s).count();
        let (new, deleted) = (count("A"), count("D"));
        let (added, removed) = self.files.iter().fold((0, 0), |(a, r), f| (a + f.added, r + f.removed));
        // Label, then the value: the label is what `native_presentation::body` translates.
        let mut lines = vec![
            format!("New / changed / deleted files: {new} / {} / {deleted}", self.files.len() - new - deleted),
            format!("Added / removed lines: +{added} / -{removed}"),
            format!("Content code: {}", &self.digest[..12]),
        ];
        let links: Vec<&str> = self.files.iter().filter(|f| f.link).map(|f| f.path.as_str()).collect();
        if !links.is_empty() {
            lines.push(format!("Link to a separate repository, without its content: {}", names(&links)));
        }
        if !self.left_out.is_empty() {
            lines.push(format!("Left out, a separate repository: {}", names(&self.left_out)));
        }
        lines
    }
}

/// A longer name is cut in a dialog, in the middle: its end says what it is.
const MAX_NAME_SHOWN: usize = 120;

fn middle_cut(text: &str, limit: usize) -> String {
    let all: Vec<char> = text.chars().collect();
    if all.len() <= limit {
        return text.to_string();
    }
    let head = (limit - 1) / 2;
    let tail = limit - 1 - head;
    format!("{}\u{2026}{}", all[..head].iter().collect::<String>(), all[all.len() - tail..].iter().collect::<String>())
}

/// The first five names and how many more there are.
pub fn names<S: AsRef<str>>(all: &[S]) -> String {
    let shown: Vec<String> = all.iter().take(5).map(|n| middle_cut(&visible(n.as_ref()), MAX_NAME_SHOWN)).collect();
    let more = if all.len() > 5 { format!(" (+{})", all.len() - 5) } else { String::new() };
    format!("{}{more}", shown.join(", "))
}

/// Text for a dialog: a character that nobody sees, or that turns the others around, is shown as one that stands there.
pub fn visible(text: &str) -> String {
    text.chars().map(|c| if crate::unseen(c) { '\u{fffd}' } else { c }).collect()
}

/// The first characters, and whether that is all of it.
pub fn shortened(text: &str, limit: usize) -> (String, bool) {
    let cut = text.chars().count() > limit;
    (text.chars().take(limit).collect::<String>() + if cut { "…" } else { "" }, cut)
}

// ── what would leave the computer ────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct OutgoingCommit {
    pub id: String,
    pub title: String,
    pub files: usize,
    /// Their names. Fewer than `files` only behind the first `MAX_NAMES` of the whole list.
    pub paths: Vec<String>,
    /// Those that are a link to a separate repository, always all of them.
    pub links: Vec<String>,
}

/// Every commit that a push of `commit` would send, newest first, held against what GitHub has just said it has.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Outgoing {
    /// Over the commit, every id of the list and `known`. The token of `git.push` is bound to it.
    pub digest: String,
    /// `false`: GitHub names commits that this computer does not have, and nothing was ever fetched here. Then this is every
    /// commit of the branch, and some of them may be there already.
    pub known: bool,
    pub commits: Vec<OutgoingCommit>,
    /// Different files in all of them.
    pub files: usize,
    #[serde(skip)]
    pub commit: String,
}

/// More than this nobody reads, so nobody can approve it.
const MAX_OUTGOING: usize = 1000;
/// So many file names are handed to the page; behind them only the number is given.
const MAX_NAMES: usize = 20_000;
const TITLES_IN_DIALOG: usize = 10;

impl Outgoing {
    /// What the native dialog says. Not known is said in words, never as a number of older commits.
    pub fn dialog_lines(&self) -> Vec<String> {
        let mut lines = vec![format!("Commits that would go out: {}", self.commits.len()), format!("Files in these commits: {}", self.files)];
        let first = |of: fn(&OutgoingCommit) -> &Vec<String>, limit: usize| {
            let mut out: Vec<&str> = Vec::new();
            for name in self.commits.iter().flat_map(of) {
                if out.len() >= limit {
                    break;
                }
                if !out.contains(&name.as_str()) {
                    out.push(name);
                }
            }
            out
        };
        let paths = first(|c| &c.paths, 5);
        if !paths.is_empty() {
            let more = self.files.saturating_sub(paths.len());
            lines.push(format!("Files: {}{}", names(&paths), if more > 0 { format!(" (+{more})") } else { String::new() }));
        }
        let links = first(|c| &c.links, usize::MAX);
        if !links.is_empty() {
            lines.push(format!("Link to a separate repository, without its content: {}", names(&links)));
        }
        if self.known {
            lines.push(format!("Older commits among them: {}", self.commits.iter().filter(|c| c.id != self.commit).count()));
        } else {
            lines.push(crate::native_presentation::message("en", "remote_unknown").into());
        }
        // The dash keeps a title from being read as a label.
        lines.extend(self.commits.iter().take(TITLES_IN_DIALOG).map(|c| format!("– {} ({})", shortened(&visible(&c.title), 80).0, c.files)));
        if self.commits.len() > TITLES_IN_DIALOG {
            lines.push(format!("More commits, listed in the app: {}", self.commits.len() - TITLES_IN_DIALOG));
        }
        lines
    }
}

fn ids(o: GitOut) -> Result<Vec<String>, PubErr> {
    let all: Vec<String> = o.stdout.lines().map(String::from).collect();
    if !o.ok || !all.iter().all(|id| is_commit_id(id)) {
        return Err(PubErr::Unknown);
    }
    Ok(all)
}

/// What a push of `commit` would send to a remote that has `tips` (`remote_tips`). Reads only.
///
/// The other side's own word counts, not the local notes about it: what this page has sent before is there, whether anybody
/// has fetched since or not. Where it names commits that this computer does not have, the notes (`refs/remotes/origin/`) say
/// whether the list is still whole: when they know more to be there than can be proven now, somebody has moved a branch on,
/// and that is said here, before anything is asked.
pub fn outgoing(cwd: &str, commit: &str, tips: &str) -> Result<Outgoing, PubErr> {
    use sha2::{Digest, Sha256};
    fetches_nothing(cwd)?;
    if !exec_config_clean(cwd) {
        return Err(PubErr::UnsafeConfig);
    }
    if !is_commit_id(commit) {
        return Err(PubErr::WrongBranch);
    }
    let noted = ids(run_git(cwd, &["for-each-ref", "--format=%(objectname)", "refs/remotes/origin/"])?)?;
    let tips: Vec<&str> = tips.lines().filter_map(|l| l.split('\t').next()).filter(|id| is_commit_id(id)).collect();
    let all_here = all_here(cwd, &tips)?;
    let list = not_there(cwd, commit, tips.iter().copied())?;
    if !all_here && not_there(cwd, commit, tips.iter().copied().chain(noted.iter().map(String::as_str)))?.len() != list.len() {
        return Err(PubErr::RemoteMoved);
    }
    let known = all_here || !noted.is_empty();
    if list.len() > MAX_OUTGOING {
        return Err(PubErr::TooManyCommits);
    }
    let (commits, paths) = if list.is_empty() { Default::default() } else { described(cwd, &list)? };
    let mut hash = Sha256::new();
    hash.update(format!("braavo.publish.outgoing.v1\n{commit}\n{known}\n{}", list.join("\n")));
    Ok(Outgoing { digest: format!("{:x}", hash.finalize()), known, commits, files: paths.len(), commit: commit.into() })
}

/// Title and files of exactly these commits. A merge counts what it brings to its first parent.
fn described(cwd: &str, list: &[String]) -> Result<(Vec<OutgoingCommit>, std::collections::HashSet<String>), PubErr> {
    let o = run_git_input(cwd, &["-c", "log.showRoot=true", "log", "--stdin", "--no-walk=unsorted", "--no-show-signature", "--no-color", "--encoding=UTF-8", "--no-ext-diff", "--no-textconv",
        "--no-renames", "--no-relative", "--ignore-submodules=none", "--diff-merges=first-parent", "--raw", "-z", "--format=%x01%H%x02%s"], &[], None, None, Some(list.join("\n") + "\n"))?;
    if !o.ok {
        return Err(PubErr::Unknown);
    }
    let mut commits: Vec<OutgoingCommit> = Vec::new();
    let mut paths = std::collections::HashSet::new();
    let mut named = 0;
    let mut parts = o.stdout.split('\0');
    while let Some(part) = parts.next() {
        let part = part.trim_start_matches('\n');
        if part.is_empty() {
            continue;
        }
        if let Some((id, title)) = part.strip_prefix('\u{1}').and_then(|p| p.split_once('\u{2}')) {
            commits.push(OutgoingCommit { id: id.into(), title: title.into(), files: 0, paths: Vec::new(), links: Vec::new() });
            continue;
        }
        // `:<mode> <mode> <id> <id> <kind>`, then the name as it is.
        let (Some(head), Some(last), Some(path)) = (part.strip_prefix(':'), commits.last_mut(), parts.next()) else { return Err(PubErr::Unknown) };
        let mut fields = head.split(' ');
        let (Some(mode), Some(kind)) = (fields.nth(1), fields.next_back()) else { return Err(PubErr::Unknown) };
        if path.is_empty() {
            return Err(PubErr::Unknown);
        }
        if kind != "D" && is_secret_path(path) {
            return Err(PubErr::SecretOutgoing);
        }
        last.files += 1;
        if mode == "160000" {
            last.links.push(path.to_string());
        }
        if named < MAX_NAMES {
            named += 1;
            last.paths.push(path.to_string());
        }
        paths.insert(path.to_string());
    }
    // A name can hold anything: only the very list that was asked for is an answer.
    if !commits.iter().map(|c| &c.id).eq(list) {
        return Err(PubErr::Unknown);
    }
    Ok((commits, paths))
}

/// The commits below `commit` that none of `there` reaches, newest first. What this computer does not have cannot be used, so
/// the answer is never too short.
fn not_there<'a>(cwd: &str, commit: &str, there: impl Iterator<Item = &'a str>) -> Result<Vec<String>, PubErr> {
    let mut input = format!("{commit}\n");
    for id in there {
        input.push_str(&format!("^{id}\n"));
    }
    ids(run_git_input(cwd, &["rev-list", "--topo-order", "--ignore-missing", "--stdin"], &[], None, None, Some(input))?)
}

/// Whether this computer has every one of these objects.
fn all_here(cwd: &str, tips: &[&str]) -> Result<bool, PubErr> {
    if tips.is_empty() {
        return Ok(true);
    }
    let o = run_git_input(cwd, &["cat-file", "--batch-check=%(objectname)"], &[], None, None, Some(tips.join("\n") + "\n"))?;
    if !o.ok || o.stdout.lines().count() != tips.len() {
        return Err(PubErr::Unknown);
    }
    // One that is not here is answered with its name and a word more.
    Ok(o.stdout.lines().all(is_commit_id))
}

/// Separate repositories that git already knows here and that stand on another commit than the index says, or are gone. A
/// commit made here leaves them as they were. Reads which commit they stand on and starts nothing inside them.
pub fn moved_links(root: &str) -> Result<Vec<String>, PubErr> {
    let o = run_git(root, &["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--ignore-submodules=dirty"])?;
    if !o.ok {
        return Err(PubErr::Unknown);
    }
    let mut out = Vec::new();
    let mut parts = o.stdout.split_terminator('\0');
    while let (Some(head), Some(path)) = (parts.next(), parts.next()) {
        if head.starts_with(":160000 ") {
            out.push(path.to_string());
        }
    }
    Ok(out)
}

/// The states shown last. The gate asks for approval of a commit only for one of these: what the dialog says of the
/// content comes from here, not from the page. Paths and counts only, no content.
#[derive(Default)]
pub struct Reviews(std::sync::Mutex<Vec<(String, Review)>>, std::sync::Mutex<Vec<(String, String, Outgoing)>>);
impl Reviews {
    const KEPT: usize = 8;
    pub fn keep(&self, cwd: &str, review: &Review) {
        let mut all = self.0.lock().unwrap_or_else(|p| p.into_inner());
        all.retain(|(c, r)| !(c == cwd && r.digest == review.digest));
        if all.len() >= Self::KEPT {
            all.remove(0);
        }
        all.push((cwd.to_string(), review.clone()));
    }
    /// `repo`: the one the list was held against. For another one it says nothing.
    pub fn keep_outgoing(&self, cwd: &str, repo: &str, list: &Outgoing) {
        let mut all = self.1.lock().unwrap_or_else(|p| p.into_inner());
        all.retain(|(c, r, l)| !(c == cwd && r == repo && l.digest == list.digest));
        if all.len() >= Self::KEPT {
            all.remove(0);
        }
        all.push((cwd.to_string(), repo.to_string(), list.clone()));
    }
    pub fn find_outgoing(&self, cwd: &str, repo: &str, digest: &str) -> Option<Outgoing> {
        let all = self.1.lock().unwrap_or_else(|p| p.into_inner());
        all.iter().find(|(c, r, l)| c == cwd && r == repo && l.digest == digest).map(|(_, _, l)| l.clone())
    }
    pub fn find(&self, cwd: &str, digest: &str) -> Option<Review> {
        let all = self.0.lock().unwrap_or_else(|p| p.into_inner());
        all.iter().find(|(c, r)| c == cwd && r.digest == digest).map(|(_, r)| r.clone())
    }
}

/// An object folder as git reads it in a list of folders: quoted when the name holds the separator.
fn alternate(path: &Path) -> String {
    let p = path.to_string_lossy();
    if !cfg!(windows) && (p.contains(':') || p.starts_with('"')) {
        return format!("\"{}\"", p.replace('\\', "\\\\").replace('"', "\\\""));
    }
    p.to_string()
}

/// A path inside the git folder, wherever that is (a linked worktree keeps its index elsewhere).
fn git_path(root: &str, name: &str) -> Result<std::path::PathBuf, PubErr> {
    let o = run_git(root, &["rev-parse", "--git-path", name])?;
    let p = o.stdout.trim_end_matches(['\r', '\n']);
    if !o.ok || p.is_empty() {
        return Err(PubErr::Unknown);
    }
    Ok(Path::new(root).join(p))
}

/// Read what a commit of `files` would hold, without touching the repository: a private copy of the index, and a private
/// folder for new objects.
pub fn review(root: &str, files: &[String]) -> Result<Review, PubErr> {
    let private = tempfile::tempdir().map_err(|_| PubErr::Unknown)?;
    read_state(root, files, private.path(), true)
}

/// `apart`: new objects go to the private folder too. Otherwise they are written into the repository, for the commit itself.
fn read_state(root: &str, files: &[String], private: &Path, apart: bool) -> Result<Review, PubErr> {
    use sha2::{Digest, Sha256};
    fetches_nothing(root)?;
    if !exec_config_clean(root) {
        return Err(PubErr::UnsafeConfig);
    }
    // Whole-file publication must never silently widen a partial stage.
    if partially_staged(root)? {
        return Err(PubErr::PartlyStaged);
    }
    // No first commit yet: there is nothing a pull request could be compared with.
    let head = run_git(root, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])?.stdout.trim().to_string();
    if !is_commit_id(&head) {
        return Err(PubErr::CommitFailed);
    }

    let index = private.join("index");
    std::fs::copy(git_path(root, "index")?, &index).map_err(|_| PubErr::CommitFailed)?;
    // Git trusts the size and time of a file that is older than the index. An index from 1970 makes it read the content.
    std::fs::OpenOptions::new()
        .write(true)
        .open(&index)
        .and_then(|f| f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1)))
        .map_err(|_| PubErr::Unknown)?;
    let mut env = vec![("GIT_INDEX_FILE", index.to_string_lossy().to_string()), ("GIT_LITERAL_PATHSPECS", "1".to_string())];
    if apart {
        let objects = private.join("objects");
        std::fs::create_dir(&objects).map_err(|_| PubErr::Unknown)?;
        env.push(("GIT_ALTERNATE_OBJECT_DIRECTORIES", alternate(&git_path(root, "objects")?)));
        env.push(("GIT_OBJECT_DIRECTORY", objects.to_string_lossy().to_string()));
    }
    let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let git = |args: &[&str]| -> Result<String, PubErr> {
        let o = run_git_with(root, args, &env, None)?;
        // A name that is not UTF-8 cannot be shown as it is: refuse rather than show another one.
        if !o.ok || o.stdout.contains('\u{fffd}') {
            return Err(PubErr::CommitFailed);
        }
        Ok(o.stdout)
    };
    // Literal pathspecs: a changed file named `:(top)x` or `*.ts` is that file, never pathspec magic or a glob.
    let set = |text: &str| text.split_terminator('\0').map(String::from).collect::<std::collections::HashSet<_>>();
    // A deletion that is already staged stands in the index: there is nothing left to add for it.
    let staged_gone = set(&git(&["diff", "--cached", "--name-only", "--no-renames", "--ignore-submodules=all", "--diff-filter=D", "-z"])?);
    let on_disk = |f: &str| Path::new(root).join(f).symlink_metadata().is_ok_and(|m| !m.is_dir());
    let (dropped, mut add): (Vec<&str>, Vec<&str>) = files.iter().map(|s| s.as_str()).partition(|f| staged_gone.contains(*f));
    // Taken out of git but kept in the folder: fine when git ignores the file. Otherwise it is new and deleted at once.
    let kept: Vec<&str> = dropped.into_iter().filter(|f| on_disk(f)).collect();
    if !kept.is_empty() {
        let mut list = vec!["ls-files", "-z", "--others", "--exclude-standard", "--"];
        list.extend(&kept);
        if !git(&list)?.is_empty() {
            return Err(PubErr::PartlyStaged);
        }
    }
    // Neither in the folder nor known to git: the list is no longer true. Never leave a name out in silence.
    let gone: Vec<&str> = add.iter().copied().filter(|f| Path::new(root).join(f).symlink_metadata().is_err()).collect();
    if !gone.is_empty() {
        let mut list = vec!["ls-files", "-z", "--"];
        list.extend(&gone);
        let held = set(&git(&list)?);
        if gone.iter().any(|f| !held.contains(*f)) {
            return Err(PubErr::ChangesChanged);
        }
    }
    if !add.is_empty() {
        add.splice(0..0, ["--literal-pathspecs", "add", "--"]);
        git(&add)?;
    }
    let tree = git(&["write-tree"])?.trim().to_string();
    if !is_commit_id(&tree) {
        return Err(PubErr::CommitFailed);
    }
    let diff = |form: &str| {
        git(&["diff-tree", "-r", "-z", form, "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", &head, &tree])
    };
    let raw = diff("--raw")?;
    let counts = diff("--numstat")?;
    let files = reviewed_files(&raw, &counts).ok_or(PubErr::Unknown)?;
    if files.is_empty() {
        return Err(PubErr::NothingToPublish);
    }

    let mut hash = Sha256::new();
    for part in ["braavo.publish.review.v1", head.as_str(), tree.as_str(), raw.as_str()] {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    Ok(Review { digest: format!("{:x}", hash.finalize()), files, left_out: Vec::new(), head, tree })
}

/// `diff-tree -z`: `:<mode> <mode> <id> <id> <kind>\0<path>\0`, and `<added>\t<removed>\t<path>\0` for the line counts
/// (`-` for a binary file, counted as 0). Byte order of the paths. Anything else is not guessed at.
fn reviewed_files(raw: &str, counts: &str) -> Option<Vec<ReviewedFile>> {
    let mut lines: std::collections::HashMap<&str, (u64, u64)> = std::collections::HashMap::new();
    for entry in counts.split_terminator('\0') {
        let mut parts = entry.splitn(3, '\t');
        let (added, removed, path) = (parts.next()?, parts.next()?, parts.next()?);
        lines.insert(path, (added.parse().unwrap_or(0), removed.parse().unwrap_or(0)));
    }
    let mut out = Vec::new();
    let mut parts = raw.split_terminator('\0');
    while let Some(head) = parts.next() {
        let mut fields = head.strip_prefix(':')?.split(' ');
        let (link, status) = (fields.nth(1)? == "160000", fields.next_back()?);
        let path = parts.next()?;
        if !matches!(status, "A" | "M" | "D" | "T") {
            return None;
        }
        let (added, removed) = lines.get(path).copied().unwrap_or((0, 0));
        out.push(ReviewedFile { path: path.to_string(), status: status.to_string(), added, removed, link });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Some(out)
}

/// The commit half, after approval. Reads the state once more and writes the commit from exactly the tree it has just
/// compared with the approved digest: neither a file nor the index is read again after that. A difference is
/// `ChangesChanged`, and there is no branch and no commit. Returns the full commit id.
pub fn commit_on_new_branch(cwd: &str, branch: &str, title: &str, body: &str, files: &[String], approved: &str) -> Result<String, PubErr> {
    let private = tempfile::tempdir().map_err(|_| PubErr::Unknown)?;
    let now = read_state(cwd, files, private.path(), false).map_err(PubErr::after_yes)?;
    if now.digest != approved {
        return Err(PubErr::ChangesChanged);
    }

    // `commit-tree` runs no hook. It does not read `commit.gpgSign`, so a wish to sign is passed on.
    let signs = run_git(cwd, &["config", "--type=bool", "--get", "commit.gpgsign"])?;
    // Right before the command that may run a signing program: the config may have changed since the first look.
    if !exec_config_clean(cwd) {
        return Err(PubErr::UnsafeConfig);
    }
    let mut args: Vec<&str> = vec!["commit-tree"];
    if signs.ok && signs.stdout.trim() == "true" {
        args.push("-S");
    }
    args.extend(["-p", now.head.as_str(), "-m", title.trim()]);
    if !body.trim().is_empty() {
        args.extend(["-m", body.trim()]);
    }
    args.push(&now.tree);
    let made = run_git(cwd, &args)?;
    let commit = made.stdout.trim().to_string();
    if !made.ok || !is_commit_id(&commit) {
        return Err(classify_commit_failure(&made.stderr));
    }

    // Only now something visible happens. The branch is new; the current one is never committed to.
    let prev = current_branch(cwd);
    let sw = run_git(cwd, &["switch", "-q", "-c", branch])?;
    if !sw.ok {
        return Err(classify_commit_failure(&sw.stderr));
    }
    // Moves the new branch only from the commit that was reviewed: if HEAD moved meanwhile, git refuses.
    let set = run_git(cwd, &["update-ref", "-m", "commit: prepared for publishing", &format!("refs/heads/{branch}"), &commit, &now.head]);
    if !matches!(&set, Ok(o) if o.ok) {
        // Detached HEAD has no branch to go back to: the reviewed commit instead.
        let back = match &prev {
            Some(p) => run_git(cwd, &["switch", "-q", p]),
            None => run_git(cwd, &["switch", "-q", "--detach", &now.head]),
        };
        if back.is_ok_and(|o| o.ok) {
            let _ = run_git(cwd, &["branch", "-d", branch]);
        }
        return Err(PubErr::ChangesChanged);
    }
    // The index still shows the state before the commit. The files are not touched: an edit made meanwhile stays an edit.
    // Another git process may hold the index for a moment. The commit stands either way, so this never fails the step.
    for _ in 0..5 {
        if run_git(cwd, &["reset", "-q"]).is_ok_and(|o| o.ok) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    Ok(commit)
}

// ── GitHub PR over curl (no new crate; the token travels on stdin only) ──────

#[derive(Debug, PartialEq, Eq)]
pub struct PrOut {
    pub number: u64,
    pub url: String,
}

/// curl config string quoting: backslash and double quote escaped; JSON has no raw newlines.
fn cfg_quote(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for c in s.chars() {
        match c {
            '\\' => o.push_str("\\\\"),
            '"' => o.push_str("\\\""),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

pub fn pr_payload(title: &str, body: &str, head: &str, base: &str, draft: bool) -> String {
    serde_json::json!({ "title": title.trim(), "body": body, "head": head, "base": base, "draft": draft }).to_string()
}

/// Map an HTTP status (+ message text) other than 201 to a code. Pure, so the table is tested. Only a 3xx and a 4xx prove that no
/// PR was opened.
pub fn classify_http(status: u16, message: &str) -> PubErr {
    let m = message.to_ascii_lowercase();
    match status {
        401 => PubErr::Unauthorized,
        429 => PubErr::RateLimit,
        403 if m.contains("rate limit") || m.contains("abuse") || m.contains("secondary") => PubErr::RateLimit,
        403 => PubErr::NoWriteAccess,
        404 | 301 | 307 | 308 => PubErr::NotFound, // 30x: the repository moved or was renamed
        422 if m.contains("already exists") => PubErr::Conflict,
        422 if m.contains("no commits between") => PubErr::NothingToPublish,
        422 => PubErr::Conflict,
        409 => PubErr::Conflict,
        400..=499 => PubErr::Unknown,
        // A server that failed may have done it before it failed.
        _ => PubErr::PrUnsure,
    }
}

fn curl_bin() -> &'static str {
    #[cfg(windows)]
    {
        "curl.exe"
    }
    #[cfg(not(windows))]
    {
        if Path::new("/usr/bin/curl").exists() { "/usr/bin/curl" } else { "curl" }
    }
}

/// POST the PR. `api_base` is `GITHUB_API` in production; tests pass a loopback http base. The token and the
/// body go in as a curl config on stdin: nothing secret in argv, env or a file.
pub fn open_pr(api_base: &str, pat: &str, owner: &str, repo: &str, payload: &str) -> Result<PrOut, PubErr> {
    if !(api_base == GITHUB_API || api_base.starts_with("http://127.0.0.1:")) || !slug_ok(owner) || !slug_ok(repo) {
        return Err(PubErr::Unknown);
    }
    let mut cfg = String::new();
    cfg.push_str(&format!("url = {}\n", cfg_quote(&format!("{api_base}/repos/{owner}/{repo}/pulls"))));
    cfg.push_str("request = \"POST\"\nsilent\nmax-time = 30\nconnect-timeout = 10\n");
    if api_base == GITHUB_API {
        cfg.push_str("proto = \"=https\"\n");
    }
    cfg.push_str("write-out = \"\\n%{http_code}\"\n");
    cfg.push_str(&format!("header = {}\n", cfg_quote(&format!("Authorization: Bearer {}", pat.trim()))));
    for h in ["Accept: application/vnd.github+json", "X-GitHub-Api-Version: 2022-11-28", "User-Agent: braavolabs-desktop", "Content-Type: application/json"] {
        cfg.push_str(&format!("header = {}\n", cfg_quote(h)));
    }
    cfg.push_str(&format!("data-binary = {}\n", cfg_quote(payload)));
    // `-q` MUST be the first argument: curl then ignores ~/.curlrc (a proxy or extra header there must not apply).
    let mut child = Command::new(curl_bin())
        .args(["-q", "--config", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| PubErr::Unknown)?;
    let mut out = String::new();
    let io = (|| -> Result<(), PubErr> {
        child.stdin.take().ok_or(PubErr::Unknown)?.write_all(cfg.as_bytes()).map_err(|_| PubErr::Unknown)?;
        child.stdout.take().ok_or(PubErr::Unknown)?.take(1 << 20).read_to_string(&mut out).map_err(|_| PubErr::PrUnsure)?;
        Ok(())
    })();
    if let Err(e) = io {
        // never leave the child (and its stdin config) behind
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    let status = child.wait().map_err(|_| PubErr::PrUnsure)?;
    if !status.success() {
        return Err(no_answer(status.code()));
    }
    parse_pr_response(&out)
}

/// curl ended without a whole answer. "Never sent" is said only where curl's own exit code proves it: no name (5, 6), no connection
/// (7), a certificate that was not accepted (60). Its numbers do not: a time above 0 can stand there after a refused connection,
/// and 0 bytes of request are reported although the request arrived. A time limit (28) or a failed TLS (35) can come before or after
/// the request, so they and everything else say nothing about what GitHub did with it.
fn no_answer(exit: Option<i32>) -> PubErr {
    match exit {
        Some(5 | 6 | 7 | 60) => PubErr::Network,
        _ => PubErr::PrUnsure,
    }
}

pub fn parse_pr_response(out: &str) -> Result<PrOut, PubErr> {
    let (body, end) = out.rsplit_once('\n').ok_or(PubErr::PrUnsure)?;
    let status: u16 = end.split_whitespace().last().and_then(|code| code.parse().ok()).ok_or(PubErr::PrUnsure)?;
    let v: serde_json::Value = serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
    if status == 201 {
        let number = v.get("number").and_then(|n| n.as_u64()).ok_or(PubErr::PrNoLink)?;
        let url = v.get("html_url").and_then(|u| u.as_str()).unwrap_or("");
        // Only a github.com page may be shown or opened from here.
        if !url.starts_with("https://github.com/") || url.len() > 300 || url.chars().any(|c| c.is_control() || c == ' ') {
            return Err(PubErr::PrNoLink);
        }
        return Ok(PrOut { number, url: url.to_string() });
    }
    let msg = v.get("message").and_then(|m| m.as_str()).unwrap_or("");
    let detail = v.get("errors").map(|e| e.to_string()).unwrap_or_default();
    Err(classify_http(status, &format!("{msg} {detail}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    #[test]
    fn branch_validation_rejects_injection_shapes() {
        for ok in ["braavo/satis-ozeti", "feat/a_b.c", "fix-1", "a/b/c"] {
            assert!(is_valid_branch(ok), "{ok}");
        }
        for bad in [
            "", "-x", "--force", "+a:b", "a:b", "a..b", "a//b", "/a", "a/", "a.", ".a", "a/.b", "x.lock", "a/x.lock", "HEAD", "@", "a b", "a;b", "a$(x)",
            "a\nb", "a@{1}", "a~1", "a^", "a?", "a*", "a[", "a\\b", "ş", &"a".repeat(101),
        ] {
            assert!(!is_valid_branch(bad), "{bad:?}");
        }
    }

    #[test]
    fn push_argv_only_the_one_shape() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let url = push_url("o", "r", true);
        assert_eq!(url, "https://github.com/o/r.git");
        let id = "0f".repeat(20);
        assert!(!push_argv_denied(&push_argv(&url, &id, "braavo/x"), &url));
        assert!(!push_argv_denied(&push_argv(&url, &"0f".repeat(32), "braavo/x"), &url), "a SHA-256 repository");
        assert!(push_argv_denied(&a(&["push", &url, &format!("{id}:refs/heads/braavo/x")]), &url), "--no-verify is part of the shape");
        // only a full id is a source, and only a plain branch is a target
        for spec in ["braavo/x".to_string(), "HEAD:refs/heads/x".into(), "main:refs/heads/x".into(), format!("{}:refs/heads/x", &id[..12]), format!("{}:refs/heads/x", id.to_uppercase()),
            format!("{id}:x"), format!("{id}:refs/tags/x"), format!("{id}:refs/heads/"), format!("{id}:refs/heads/a:b"), format!("+{id}:refs/heads/x"), ":refs/heads/x".into()] {
            assert!(push_argv_denied(&a(&["push", "--no-verify", &url, &spec]), &url), "{spec}");
        }
        for bad in [
            a(&["push", "--force", &url, "x"]),
            a(&["push", &url, "+x"]),
            a(&["push", &url, "x:y"]),
            a(&["push", &url, "--delete"]),
            a(&["push", "--force-with-lease", &url, "x"]),
            a(&["push", "-f", &url, "x"]),
            a(&["push", &url, ":x"]),
            a(&["push", &url, "x", "y"]),
            a(&["push", "-u", &url, "x"]),
            a(&["push", "origin", "x"]),
            a(&["push", "https://github.com/evil/r.git", "x"]),
            a(&["push", "--mirror"]),
        ] {
            assert!(push_argv_denied(&bad, &url), "{bad:?}");
        }
    }

    #[test]
    fn secret_paths_and_file_checks() {
        for s in [".env", "app/.env.local", "a/prod.env", "k/server.pem", "id_rsa", ".ssh/config", "x/credentials.json", "secrets.yml", ".npmrc", "a/.aws/credentials"] {
            assert!(is_secret_path(s), "{s}");
        }
        for s in ["src/a.ts", "README.md", "keyboard.ts", "environment.md", "src/secret_santa.ts"] {
            assert!(!is_secret_path(s), "{s}");
        }
        assert_eq!(validate_publish_files(&[]), Err(PubErr::NothingToPublish));
        assert_eq!(validate_publish_files(&["../x".into()]), Err(PubErr::InvalidText));
        assert_eq!(validate_publish_files(&["/etc/passwd".into()]), Err(PubErr::InvalidText));
        assert_eq!(validate_publish_files(&["-rf".into()]), Err(PubErr::InvalidText));
        assert_eq!(validate_publish_files(&[".git/config".into()]), Err(PubErr::InvalidText));
        assert_eq!(validate_publish_files(&[":(top)x".into()]), Err(PubErr::InvalidText));
        assert_eq!(validate_publish_files(&[":/x".into()]), Err(PubErr::InvalidText));
        assert_eq!(validate_publish_files(&["a.ts".into(), ".env".into()]), Err(PubErr::SecretFile));
        assert_eq!(validate_publish_files(&["a.ts".into(), "b/c.ts".into()]), Ok(()));
    }

    #[test]
    fn remote_parsing_drops_credentials_and_rejects_other_hosts() {
        let p = |u: &str| parse_github_remote(u);
        assert_eq!(p("https://github.com/aisirketim/satis-paneli.git"), Some(("aisirketim".into(), "satis-paneli".into(), true)));
        assert_eq!(p("https://user:SECRET@github.com/o/r"), Some(("o".into(), "r".into(), true)));
        assert_eq!(p("git@github.com:o/r.git"), Some(("o".into(), "r".into(), false)));
        assert_eq!(p("ssh://git@github.com/o/r"), Some(("o".into(), "r".into(), false)));
        for bad in ["https://gitlab.com/o/r", "https://github.com.evil.com/o/r", "https://evil.com/github.com/o/r", "https://evil.com/x@github.com/o/r", "https://evil.com/u:p@github.com/o/r", "https://github.com:8443/o/r", "https://github.com@evil.com/o/r", "https://github.com/o/r?x=1", "https://github.com\\@evil.com/o/r", "https://github.com/o", "https://github.com/o/r/x", "file:///tmp/x", ""] {
            assert_eq!(p(bad), None, "{bad}");
        }
    }

    #[test]
    fn http_status_table() {
        assert_eq!(classify_http(401, ""), PubErr::Unauthorized);
        assert_eq!(classify_http(403, "Resource not accessible by personal access token"), PubErr::NoWriteAccess);
        assert_eq!(classify_http(403, "API rate limit exceeded"), PubErr::RateLimit);
        assert_eq!(classify_http(429, ""), PubErr::RateLimit);
        assert_eq!(classify_http(404, "Not Found"), PubErr::NotFound);
        assert_eq!(classify_http(422, "A pull request already exists for o:b"), PubErr::Conflict);
        assert_eq!(classify_http(422, "No commits between main and b"), PubErr::NothingToPublish);
        assert_eq!(classify_http(400, ""), PubErr::Unknown);
        for odd in [200, 202, 500, 502, 504] {
            assert_eq!(classify_http(odd, ""), PubErr::PrUnsure, "{odd}");
        }
    }

    #[test]
    fn push_failures_classified_without_exposing_output() {
        assert_eq!(classify_push_failure("fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com"), PubErr::Network);
        assert_eq!(classify_push_failure("remote: Permission to o/r.git denied to u.\nfatal: unable to access '...': The requested URL returned error: 403"), PubErr::GitAuth);
        assert_eq!(classify_push_failure("fatal: Authentication failed for 'https://github.com/o/r.git/'"), PubErr::GitAuth);
        assert_eq!(classify_push_failure("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), PubErr::GitAuth);
        assert_eq!(classify_push_failure("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."), PubErr::GitAuth);
        assert_eq!(classify_push_failure(" ! [rejected]        x -> x (non-fast-forward)"), PubErr::PushRejected);
        assert_eq!(classify_push_failure("remote: error: GH006: Protected branch update failed"), PubErr::PushRejected);
        assert_eq!(classify_commit_failure("fatal: a branch named 'x' already exists"), PubErr::BranchExists);
        assert_eq!(classify_commit_failure("*** Please tell me who you are."), PubErr::Identity);
        for c in [PubErr::NoPat, PubErr::Network, PubErr::Unauthorized, PubErr::GitAuth, PubErr::SecretFile] {
            assert!(c.msg().starts_with("publish:") && !c.msg().to_lowercase().contains("ghp_"));
        }
    }

    #[test]
    fn parse_response_accepts_only_github_urls() {
        let ok = "{\"number\":42,\"html_url\":\"https://github.com/o/r/pull/42\"}\n201";
        assert_eq!(parse_pr_response(ok), Ok(PrOut { number: 42, url: "https://github.com/o/r/pull/42".into() }));
        assert_eq!(parse_pr_response("{\"number\":1,\"html_url\":\"https://evil.com/x\"}\n201"), Err(PubErr::PrNoLink));
        assert_eq!(parse_pr_response("{\"message\":\"Bad credentials\"}\n401"), Err(PubErr::Unauthorized));
        assert_eq!(parse_pr_response("garbage"), Err(PubErr::PrUnsure));
    }

    #[test]
    fn pat_shape() {
        assert!(pat_shape_ok("github_pat_11ABCDEFG0123456789_abcdefghijklmnop"));
        assert!(!pat_shape_ok("short"));
        assert!(!pat_shape_ok("has space in it 0123456789012345"));
    }

    /// Local mock of the GitHub pulls endpoint: checks the request shape and that the token is on the wire only
    /// as the Authorization header (no query string, not in the URL).
    fn mock(status: &str, reply: &'static str) -> (String, std::thread::JoinHandle<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let st = status.to_string();
        let h = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut head = String::new();
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap();
                }
                head.push_str(&line);
            }
            let mut body = vec![0u8; len];
            r.read_exact(&mut body).unwrap();
            head.push_str(&String::from_utf8_lossy(&body));
            write!(s, "HTTP/1.1 {st}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len()).unwrap();
            head
        });
        (base, h)
    }

    #[test]
    fn open_pr_against_a_local_mock_sends_the_token_only_as_a_header() {
        if !Path::new(curl_bin()).exists() && Command::new("curl").arg("--version").output().is_err() {
            return;
        }
        let pat = "ghp_TESTTOKEN0123456789abcdefghijklmnop";
        let (base, h) = mock("201 Created", "{\"number\":7,\"html_url\":\"https://github.com/o/r/pull/7\"}");
        let payload = pr_payload("Başlık \"q\"", "açıklama\nsatır", "feat/x", "main", true);
        let r = open_pr(&base, pat, "o", "r", &payload).unwrap();
        assert_eq!(r.number, 7);
        let wire = h.join().unwrap();
        assert!(wire.starts_with("POST /repos/o/r/pulls HTTP/1.1"), "{wire}");
        assert!(wire.contains(&format!("Authorization: Bearer {pat}")));
        assert!(wire.contains("\"draft\":true") && wire.contains("\"head\":\"feat/x\""));
        assert!(!wire.lines().next().unwrap().contains("ghp_"));
    }

    #[test]
    fn open_pr_maps_error_statuses_and_never_echoes_the_token() {
        if Command::new("curl").arg("--version").output().is_err() {
            return;
        }
        let pat = "ghp_TESTTOKEN0123456789abcdefghijklmnop";
        for (st, reply, want) in [
            ("401 Unauthorized", "{\"message\":\"Bad credentials\"}", PubErr::Unauthorized),
            ("403 Forbidden", "{\"message\":\"Resource not accessible\"}", PubErr::NoWriteAccess),
            ("403 Forbidden", "{\"message\":\"API rate limit exceeded\"}", PubErr::RateLimit),
            ("404 Not Found", "{\"message\":\"Not Found\"}", PubErr::NotFound),
            ("422 Unprocessable Entity", "{\"message\":\"Validation Failed\",\"errors\":[{\"message\":\"A pull request already exists\"}]}", PubErr::Conflict),
        ] {
            let (base, h) = mock(st, reply);
            let e = open_pr(&base, pat, "o", "r", &pr_payload("t", "", "b", "main", false)).unwrap_err();
            h.join().unwrap();
            assert_eq!(e, want, "{st}");
            let shown = format!("{e:?} {}", e.msg());
            for needle in ["ghp_", "github_pat_", "Authorization", "Bearer"] {
                assert!(!shown.contains(needle));
            }
        }
        // nothing is listening: a network error, not a panic
        assert_eq!(open_pr("http://127.0.0.1:1", pat, "o", "r", "{}").unwrap_err(), PubErr::Network);
    }

    #[test]
    fn open_pr_refuses_any_host_but_github() {
        for base in ["https://evil.example", "http://api.github.com", "https://api.github.com.evil.com", "http://localhost:1"] {
            assert_eq!(open_pr(base, "x", "o", "r", "{}").unwrap_err(), PubErr::Unknown, "{base}");
        }
        assert_eq!(open_pr(GITHUB_API, "x", "../..", "r", "{}").unwrap_err(), PubErr::Unknown);
    }

    fn sh(cwd: &Path, args: &[&str]) {
        let o = Command::new("git").args(args).current_dir(cwd).env("GIT_CONFIG_GLOBAL", NULL_CONFIG).output().unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }
    fn tmp(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("bv-pub-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn init_repo(d: &Path) {
        sh(d, &["init", "-q", "-b", "main"]);
        sh(d, &["config", "user.email", "t@example.test"]);
        sh(d, &["config", "user.name", "T"]);
        std::fs::write(d.join("a.txt"), "1\n").unwrap();
        sh(d, &["add", "a.txt"]);
        sh(d, &["commit", "-q", "-m", "init"]);
    }

    /// Look, say yes to exactly that, commit: what the older tests below mean by a commit.
    fn commit_on_new_branch(cwd: &str, branch: &str, title: &str, body: &str, files: &[String]) -> Result<String, PubErr> {
        let seen = review(cwd, files)?;
        super::commit_on_new_branch(cwd, branch, title, body, files, &seen.digest)
    }
    fn out(cwd: &Path, args: &[&str]) -> String {
        let o = Command::new("git").args(args).current_dir(cwd).env("GIT_CONFIG_GLOBAL", NULL_CONFIG).output().unwrap();
        assert!(o.status.success(), "{args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim_end().to_string()
    }
    fn names(files: &[&str]) -> Vec<String> {
        files.iter().map(|f| f.to_string()).collect()
    }

    #[test]
    fn a_file_changed_after_the_yes_means_no_commit_and_no_branch() {
        let d = tmp("after-yes");
        init_repo(&d);
        let cwd = d.to_str().unwrap();
        let files = names(&["a.txt", "new.txt"]);
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        std::fs::write(d.join("new.txt"), "x\n").unwrap();
        let time = std::fs::metadata(d.join("a.txt")).unwrap().modified().unwrap();
        let seen = review(cwd, &files).unwrap();
        let (head, all) = (out(&d, &["rev-parse", "HEAD"]), out(&d, &["for-each-ref"]));
        let refused = |what: &str| {
            assert_eq!(super::commit_on_new_branch(cwd, "braavo/late", "t", "", &files, &seen.digest), Err(PubErr::ChangesChanged), "{what}");
            assert_eq!((out(&d, &["rev-parse", "HEAD"]), out(&d, &["for-each-ref"])), (head.clone(), all.clone()), "{what}: nothing was committed");
            assert_eq!(current_branch(cwd).as_deref(), Some("main"), "{what}");
            assert_eq!(out(&d, &["diff", "--cached", "--name-only"]), "", "{what}: nothing was staged either");
        };
        // other content of the same length, with the old time put back
        std::fs::write(d.join("a.txt"), "3\n").unwrap();
        std::fs::OpenOptions::new().write(true).open(d.join("a.txt")).unwrap().set_modified(time).unwrap();
        refused("content");
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        std::fs::remove_file(d.join("new.txt")).unwrap();
        refused("a new file is gone");
        std::fs::write(d.join("new.txt"), "x\n").unwrap();
        std::fs::remove_file(d.join("a.txt")).unwrap();
        refused("changed became deleted");
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |m| std::fs::set_permissions(d.join("a.txt"), std::fs::Permissions::from_mode(m)).unwrap();
            mode(0o755);
            refused("a file became a program");
            mode(0o644);
        }
        // all of it back as it was shown: the yes still fits
        let commit = super::commit_on_new_branch(cwd, "braavo/late", "t", "", &files, &seen.digest).unwrap();
        assert_eq!(out(&d, &["rev-parse", "HEAD"]), commit);
        assert_eq!(out(&d, &["show", "HEAD:a.txt"]), "2");
        assert_eq!(out(&d, &["status", "--porcelain"]), "", "index and files agree with the commit");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_commit_or_a_staged_file_added_after_the_yes_is_a_change_too() {
        let d = tmp("after-yes-git");
        init_repo(&d);
        let cwd = d.to_str().unwrap();
        let files = names(&["a.txt"]);
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        let seen = review(cwd, &files).unwrap();
        std::fs::write(d.join("staged.txt"), "s\n").unwrap();
        sh(&d, &["add", "staged.txt"]);
        assert_eq!(super::commit_on_new_branch(cwd, "braavo/s", "t", "", &files, &seen.digest), Err(PubErr::ChangesChanged), "the index would bring a file nobody saw");
        sh(&d, &["commit", "-q", "-m", "somebody else", "--", "staged.txt"]);
        assert_eq!(super::commit_on_new_branch(cwd, "braavo/s", "t", "", &files, &seen.digest), Err(PubErr::ChangesChanged), "another commit underneath");
        assert_eq!(out(&d, &["branch", "--list", "braavo/*"]), "");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_review_names_everything_the_commit_will_hold_and_writes_nothing() {
        let d = tmp("review");
        init_repo(&d);
        let cwd = d.to_str().unwrap();
        for (f, text) in [("old.txt", "1\n2\n3\n"), ("gone.txt", "g\n")] { std::fs::write(d.join(f), text).unwrap(); }
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-q", "-m", "more"]);
        // a staged rename: `git status` lists only the new name
        sh(&d, &["mv", "old.txt", "moved.txt"]);
        std::fs::remove_file(d.join("gone.txt")).unwrap();
        std::fs::write(d.join("a.txt"), "1\n2\n").unwrap();
        std::fs::write(d.join("bin"), [0u8, 159, 146, 150]).unwrap();
        let files = names(&["a.txt", "bin", "gone.txt", "moved.txt"]);
        let before = (out(&d, &["count-objects"]), out(&d, &["status", "--porcelain"]), out(&d, &["for-each-ref"]));
        let seen = review(cwd, &files).unwrap();
        assert_eq!((out(&d, &["count-objects"]), out(&d, &["status", "--porcelain"]), out(&d, &["for-each-ref"])), before, "looking leaves no object, no index and no ref behind");
        let shown: Vec<_> = seen.files.iter().map(|f| (f.path.as_str(), f.status.as_str(), f.added, f.removed)).collect();
        assert_eq!(shown, [("a.txt", "M", 1, 0), ("bin", "A", 0, 0), ("gone.txt", "D", 0, 1), ("moved.txt", "A", 3, 0), ("old.txt", "D", 0, 3)]);
        assert_eq!(review(cwd, &files).unwrap(), seen, "the same state has the same digest");
        assert_eq!(seen.dialog_lines(), ["New / changed / deleted files: 2 / 1 / 2".to_string(), "Added / removed lines: +4 / -4".into(), format!("Content code: {}", &seen.digest[..12])]);
        super::commit_on_new_branch(cwd, "braavo/r", "t", "", &files, &seen.digest).unwrap();
        assert_eq!(out(&d, &["diff-tree", "-r", "--no-commit-id", "--name-only", "--no-renames", "HEAD"]).lines().collect::<Vec<_>>(), ["a.txt", "bin", "gone.txt", "moved.txt", "old.txt"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_deletion_that_is_already_staged_can_be_published() {
        let d = tmp("staged-del");
        init_repo(&d);
        let cwd = d.to_str().unwrap();
        std::fs::write(d.join("gone.txt"), "g\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-q", "-m", "more"]);
        sh(&d, &["rm", "-q", "gone.txt"]);
        let shown = |r: &Review| r.files.iter().map(|f| format!("{} {}", f.status, f.path)).collect::<Vec<_>>();
        assert_eq!(shown(&review(cwd, &names(&["gone.txt"])).unwrap()), ["D gone.txt"], "alone");
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        let files = names(&["a.txt", "gone.txt"]);
        let seen = review(cwd, &files).unwrap();
        assert_eq!(shown(&seen), ["M a.txt", "D gone.txt"]);
        super::commit_on_new_branch(cwd, "braavo/d", "t", "", &files, &seen.digest).unwrap();
        assert_eq!(out(&d, &["ls-tree", "--name-only", "HEAD"]), "a.txt");
        assert_eq!(out(&d, &["status", "--porcelain"]), "");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_file_taken_out_of_git_and_kept_in_the_folder_goes_out_as_deleted_only_when_it_is_ignored() {
        let d = tmp("cached");
        init_repo(&d);
        let cwd = d.to_str().unwrap();
        std::fs::write(d.join("built.js"), "b\n").unwrap();
        sh(&d, &["add", "."]);
        sh(&d, &["commit", "-q", "-m", "more"]);
        sh(&d, &["rm", "-q", "--cached", "built.js"]);
        assert_eq!(review(cwd, &names(&["built.js"])), Err(PubErr::PartlyStaged), "deleted and new at once");
        std::fs::write(d.join(".gitignore"), "built.js\n").unwrap();
        let files = names(&[".gitignore", "built.js"]);
        let seen = review(cwd, &files).unwrap();
        assert_eq!(seen.files.iter().map(|f| format!("{} {}", f.status, f.path)).collect::<Vec<_>>(), ["A .gitignore", "D built.js"]);
        super::commit_on_new_branch(cwd, "braavo/c", "t", "", &files, &seen.digest).unwrap();
        assert_eq!(out(&d, &["ls-tree", "--name-only", "HEAD"]), ".gitignore\na.txt");
        assert!(d.join("built.js").exists(), "the file itself stays");
        assert_eq!(review(cwd, &names(&["a.txt", "never-there.txt"])), Err(PubErr::ChangesChanged), "no name is left out in silence");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_partly_staged_file_has_its_own_word_before_the_yes() {
        let d = tmp("partly");
        init_repo(&d);
        let cwd = d.to_str().unwrap();
        let files = names(&["a.txt"]);
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        let seen = review(cwd, &files).unwrap();
        sh(&d, &["add", "a.txt"]);
        std::fs::write(d.join("a.txt"), "3\n").unwrap();
        assert_eq!(review(cwd, &files), Err(PubErr::PartlyStaged));
        assert_eq!(super::commit_on_new_branch(cwd, "braavo/p", "t", "", &files, &seen.digest), Err(PubErr::ChangesChanged));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_replaced_commit_does_not_hide_a_file_from_the_review() {
        let d = tmp("replace");
        init_repo(&d);
        let cwd = d.to_str().unwrap();
        std::fs::write(d.join("hidden.txt"), "h\n").unwrap();
        sh(&d, &["add", "hidden.txt"]);
        let tree = out(&d, &["write-tree"]);
        let other = out(&d, &["commit-tree", "-m", "same", &tree]);
        sh(&d, &["replace", "HEAD", &other]);
        assert_eq!(out(&d, &["status", "--porcelain"]), "", "git alone says that nothing changed");
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        assert_eq!(review(cwd, &names(&["a.txt"])).unwrap().paths(), ["a.txt", "hidden.txt"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn a_program_named_in_the_config_of_a_submodule_does_not_run() {
        let d = tmp("submodule");
        init_repo(&d);
        let (cwd, inner) = (d.to_str().unwrap(), d.join("sub"));
        std::fs::create_dir(&inner).unwrap();
        init_repo(&inner);
        std::fs::write(inner.join(".gitattributes"), "* filter=x\n").unwrap();
        sh(&inner, &["add", "."]);
        sh(&inner, &["commit", "-q", "-m", "attributes"]);
        sh(&d, &["add", "sub"]);
        sh(&d, &["commit", "-q", "-m", "with a submodule"]);
        let marker = d.with_extension("ran");
        let _ = std::fs::remove_file(&marker);
        sh(&inner, &["config", "filter.x.clean", &format!("touch '{}'; cat", marker.display())]);
        std::fs::write(inner.join("a.txt"), "2\n").unwrap();
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        let files = names(&["a.txt"]);
        let seen = review(cwd, &files).unwrap();
        assert_eq!(seen.paths(), files);
        super::commit_on_new_branch(cwd, "braavo/sub", "t", "", &files, &seen.digest).unwrap();
        assert!(!marker.exists(), "the program ran");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_digest_tells_every_kind_of_difference_apart() {
        let d = tmp("digest");
        init_repo(&d);
        let cwd = d.to_str().unwrap();
        let mut seen = std::collections::HashSet::new();
        let mut note = |files: &[&str]| assert!(seen.insert(review(cwd, &names(files)).unwrap().digest), "{files:?}");
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        note(&["a.txt"]);
        std::fs::write(d.join("a.txt"), "2").unwrap();
        note(&["a.txt"]);
        std::fs::write(d.join("b.txt"), "x").unwrap();
        note(&["a.txt", "b.txt"]);
        std::fs::rename(d.join("b.txt"), d.join("c.txt")).unwrap(); // same content, other name
        note(&["a.txt", "c.txt"]);
        std::fs::remove_file(d.join("a.txt")).unwrap();
        note(&["a.txt", "c.txt"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn nothing_new_goes_out_with_a_push_that_was_approved_before() {
        let root = tmp("late-commit");
        let (work, bare) = (root.join("w"), root.join("o.git"));
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&bare).unwrap();
        sh(&bare, &["init", "-q", "--bare", "-b", "main"]);
        init_repo(&work);
        let (cwd, url, tmp_root) = (work.to_str().unwrap(), bare.to_str().unwrap(), root.join("tmp"));
        std::fs::write(work.join("a.txt"), "2\n").unwrap();
        let approved = commit_on_new_branch(cwd, "braavo/p", "t", "", &names(&["a.txt"])).unwrap();
        std::fs::write(work.join("a.txt"), "3\n").unwrap();
        sh(&work, &["commit", "-q", "-am", "added after the yes"]);
        let list = outgoing(cwd, &approved, "").unwrap();
        assert_eq!(guarded_push_inner(cwd, url, &list, "braavo/p", &tmp_root, false, PUSH_TIMEOUT).err(), Some(PubErr::WrongBranch));
        assert_eq!(out(&bare, &["for-each-ref"]), "", "nothing arrived");
        // Even when the branch moves after the last look, the argv itself carries the approved commit and no other.
        let argv = push_argv(url, &approved, "braavo/p");
        assert!(run_git(cwd, &argv.iter().map(String::as_str).collect::<Vec<_>>()).unwrap().ok);
        assert_eq!(out(&bare, &["rev-parse", "braavo/p"]), approved);
        let _ = std::fs::remove_dir_all(&root);
    }

    // ── the commits that go out ──────────────────────────────────────────────

    /// A repository with `n` commits after the first one, and an empty bare one beside it.
    fn with_older(name: &str, n: usize) -> (std::path::PathBuf, std::path::PathBuf, std::path::PathBuf) {
        let root = tmp(name);
        let (work, bare) = (root.join("w"), root.join("o.git"));
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&bare).unwrap();
        sh(&bare, &["init", "-q", "--bare", "-b", "main"]);
        init_repo(&work);
        for i in 0..n {
            std::fs::write(work.join(format!("old{i}.txt")), "x\n").unwrap();
            sh(&work, &["add", "."]);
            sh(&work, &["commit", "-q", "-m", &format!("older {i}")]);
        }
        (root, work, bare)
    }
    fn head(d: &Path) -> String {
        out(d, &["rev-parse", "HEAD"])
    }
    /// What a remote answers that has these commits, each as a branch.
    fn tips(all: &[&str]) -> String {
        all.iter().enumerate().map(|(i, id)| format!("{id}\trefs/heads/b{i}\n")).collect()
    }
    /// What the bare repository beside the folder answers now.
    fn asked(work: &Path, bare: &Path) -> Result<String, PubErr> {
        remote_tips_inner(work.to_str().unwrap(), bare.to_str().unwrap(), &work.join("../tmp"), false, LOOK_TIMEOUT)
    }
    /// A commit that only somebody else has.
    const ELSEWHERE: &str = "dddddddddddddddddddddddddddddddddddddddd";

    #[test]
    fn every_commit_that_would_leave_is_listed_with_title_and_files() {
        let (root, work, _) = with_older("older-list", 2);
        let cwd = work.to_str().unwrap();
        let first = out(&work, &["rev-parse", "HEAD~2"]);
        std::fs::write(work.join("a.txt"), "2\n").unwrap();
        std::fs::write(work.join("old0.txt"), "y\n").unwrap();
        let commit = commit_on_new_branch(cwd, "braavo/o", "the new one", "", &names(&["a.txt", "old0.txt"])).unwrap();
        let list = outgoing(cwd, &commit, &tips(&[&first])).unwrap();
        assert!(list.known);
        assert_eq!(list.commits.iter().map(|c| (c.title.as_str(), c.files)).collect::<Vec<_>>(), [("the new one", 2), ("older 1", 1), ("older 0", 1)]);
        assert_eq!(list.files, 3, "a file that is in two commits is one file");
        assert_eq!(list.dialog_lines(), ["Commits that would go out: 3", "Files in these commits: 3", "Files: a.txt, old0.txt, old1.txt", "Older commits among them: 2", "\u{2013} the new one (2)", "\u{2013} older 1 (1)", "\u{2013} older 0 (1)"]);
        // A file that says the commit has another parent hides nothing.
        std::fs::create_dir_all(work.join(".git/info")).unwrap();
        std::fs::write(work.join(".git/info/grafts"), format!("{commit} {first}\n")).unwrap();
        assert_eq!(outgoing(cwd, &commit, &tips(&[&first])).unwrap(), list);
        // all of it is there already
        assert_eq!(outgoing(cwd, &commit, &tips(&[&first, &commit])).unwrap().commits, []);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_remote_nobody_has_looked_at_is_said_and_never_counted_as_none() {
        let (root, work, _) = with_older("older-unknown", 0);
        let (cwd, commit) = (work.to_str().unwrap(), head(&work));
        let list = outgoing(cwd, &commit, &tips(&[ELSEWHERE])).unwrap();
        assert!(!list.known);
        assert_eq!(list.commits.len(), 1, "the first commit counts too");
        assert_eq!(list.files, 1);
        let lines = list.dialog_lines();
        assert!(!lines.iter().any(|l| l.starts_with("Older commits")), "{lines:?}");
        assert!(lines.contains(&crate::native_presentation::message("en", "remote_unknown").to_string()));
        // An empty one, and one whose every branch is here, leave nothing open, though nothing was ever fetched.
        assert!(outgoing(cwd, &commit, "").is_ok_and(|l| l.known && l.commits.len() == 1));
        assert!(outgoing(cwd, &commit, &tips(&[&commit])).is_ok_and(|l| l.known && l.commits.is_empty()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_branch_that_somebody_moved_on_is_said_before_anything_is_asked() {
        let (root, work, bare) = with_older("moved", 2);
        let (cwd, url) = (work.to_str().unwrap(), bare.to_str().unwrap());
        sh(&work, &["push", "-q", url, "HEAD:refs/heads/main"]);
        sh(&work, &["fetch", "-q", url, "+refs/heads/*:refs/remotes/origin/*"]);
        let commit = head(&work);
        assert_eq!(outgoing(cwd, &commit, &asked(&work, &bare).unwrap()).unwrap().commits, [], "nothing is left to send");
        let other = root.join("other");
        sh(&root, &["clone", "-q", "-b", "main", url, other.to_str().unwrap()]);
        sh(&other, &["-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit", "-q", "--allow-empty", "-m", "by somebody else"]);
        sh(&other, &["push", "-q", "origin", "main"]);
        let now = asked(&work, &bare).unwrap();
        assert_eq!(outgoing(cwd, &commit, &now), Err(PubErr::RemoteMoved));
        // The remedy that the page names.
        sh(&work, &["fetch", "-q", "--prune", url, "+refs/heads/*:refs/remotes/origin/*"]);
        assert_eq!(outgoing(cwd, &commit, &now).unwrap().commits, []);
        // A branch that somebody took away: everything that is there is here, so the list is exact and needs no fetch.
        assert_eq!(outgoing(cwd, &commit, &tips(&[&out(&work, &["rev-parse", "HEAD~1"])])).unwrap().commits.len(), 1);
        assert_eq!(std::fs::read_dir(root.join("tmp")).unwrap().count(), 0, "nothing is left behind by the question");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn what_was_sent_from_here_is_not_listed_again_though_nobody_fetched() {
        let (root, work, bare) = with_older("sent-before", 1);
        let (cwd, url, tmp_root) = (work.to_str().unwrap(), bare.to_str().unwrap(), root.join("tmp"));
        let first = out(&work, &["rev-parse", "HEAD~1"]);
        sh(&work, &["push", "-q", url, &format!("{first}:refs/heads/main")]);
        sh(&work, &["update-ref", "refs/remotes/origin/main", &first]);
        sh(&work, &["switch", "-q", "-c", "braavo/s"]);
        let list = outgoing(cwd, &head(&work), &asked(&work, &bare).unwrap()).unwrap();
        assert_eq!(list.commits.len(), 1);
        assert_eq!(guarded_push_inner(cwd, url, &list, "braavo/s", &tmp_root, false, PUSH_TIMEOUT), Ok(()));
        sh(&work, &["commit", "-q", "--allow-empty", "-m", "on top"]);
        let next = outgoing(cwd, &head(&work), &asked(&work, &bare).unwrap()).unwrap();
        assert_eq!(next.commits.iter().map(|c| c.title.as_str()).collect::<Vec<_>>(), ["on top"]);
        assert!(next.known);
        assert_eq!(out(&work, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"]), format!("refs/remotes/origin/main {first}"), "the person's own notes stay as they are");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_question_to_the_other_side_runs_nothing_that_the_repository_names() {
        let (root, work, bare) = with_older("ask", 0);
        let (cwd, url, tmp_root) = (work.to_str().unwrap(), bare.to_str().unwrap(), root.join("tmp"));
        sh(&work, &["remote", "add", "origin", "https://github.com/o/r.git"]);
        let github = "https://github.com/o/r.git";
        for (key, value) in [("core.sshCommand", "touch ran"), ("credential.helper", "!touch ran"), ("url.https://example.invalid/.insteadOf", "https://github.com/"), ("http.proxy", "http://127.0.0.1:9")] {
            sh(&work, &["config", key, value]);
            assert_eq!(remote_tips(cwd, github, &tmp_root), Err(PubErr::UnsafeConfig), "{key}");
            sh(&work, &["config", "--unset", key]);
        }
        assert!(!work.join("ran").exists() && !tmp_root.exists(), "nothing was asked");
        // Another place than the one that origin names is not asked either.
        assert_eq!(remote_tips(cwd, "https://github.com/o/other.git", &tmp_root), Err(PubErr::UnsafeConfig));
        sh(&work, &["remote", "remove", "origin"]);
        assert_eq!(remote_tips(cwd, url, &tmp_root), Err(PubErr::UnsafeConfig));
        // No such place: the words of a push that fails. No answer: not reached, and not for ever.
        assert_eq!(remote_tips_inner(cwd, root.join("nowhere").to_str().unwrap(), &tmp_root, false, LOOK_TIMEOUT), Err(PubErr::Unknown));
        let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}/o/r.git", silent.local_addr().unwrap().port());
        let started = std::time::Instant::now();
        assert_eq!(remote_tips_inner(cwd, &url, &tmp_root, false, std::time::Duration::from_secs(1)), Err(PubErr::Network));
        assert!(started.elapsed() < std::time::Duration::from_secs(15));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn older_commits_name_their_files_and_what_is_only_a_link() {
        let (root, work, _) = with_older("older-names", 0);
        let (cwd, first) = (work.to_str().unwrap(), head(&work));
        sh(&work, &["update-index", "--add", "--cacheinfo", &format!("160000,{first},part")]);
        std::fs::write(work.join("b c.txt"), "b").unwrap();
        sh(&work, &["add", "b c.txt"]);
        sh(&work, &["commit", "-q", "-m", "with a link"]);
        let there = head(&work);
        sh(&work, &["rm", "-q", "--cached", "part"]);
        std::fs::write(work.join("a.txt"), "2\n").unwrap();
        sh(&work, &["commit", "-q", "-am", "link gone"]);
        let list = outgoing(cwd, &head(&work), &tips(&[&first])).unwrap();
        let of = |i: usize| (list.commits[i].files, list.commits[i].paths.clone(), list.commits[i].links.clone());
        assert_eq!(of(0), (2, names(&["a.txt", "part"]), vec![]), "taking a link away sends none");
        assert_eq!(of(1), (2, names(&["b c.txt", "part"]), names(&["part"])));
        let lines = list.dialog_lines();
        assert!(lines.contains(&"Files: a.txt, part, b c.txt".to_string()), "{lines:?}");
        assert!(lines.contains(&"Link to a separate repository, without its content: part".to_string()), "{lines:?}");
        assert!(!outgoing(cwd, &head(&work), &tips(&[&there])).unwrap().dialog_lines().iter().any(|l| l.starts_with("Link")));
        // More than five are counted, and a name that turns the line around is shown as one.
        for i in 0..6 {
            std::fs::write(work.join(format!("n{i}.txt")), "x").unwrap();
        }
        sh(&work, &["add", "."]);
        sh(&work, &["commit", "-q", "-m", "many"]);
        let lines = outgoing(cwd, &head(&work), &tips(&[&first])).unwrap().dialog_lines();
        assert!(lines.contains(&"Files: n0.txt, n1.txt, n2.txt, n3.txt, n4.txt (+4)".to_string()), "{lines:?}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn far_too_many_names_are_counted_but_a_link_among_them_is_still_named() {
        let (root, work, _) = with_older("older-many-names", 0);
        let cwd = work.to_str().unwrap();
        let mut made = String::from("blob\nmark :1\ndata 1\nx\ncommit refs/heads/many\ncommitter x <x@example.invalid> 1700000000 +0000\ndata 1\nm\n");
        for i in 0..MAX_NAMES + 2 {
            made.push_str(&format!("M 100644 :1 f{i:06}\n"));
        }
        made.push_str(&format!("M 160000 {} z/part\n", head(&work)));
        assert!(run_git_input(cwd, &["fast-import", "--quiet"], &[], None, None, Some(made)).unwrap().ok);
        let list = outgoing(cwd, &out(&work, &["rev-parse", "many"]), "").unwrap();
        assert_eq!((list.files, list.commits[0].files, list.commits[0].paths.len()), (MAX_NAMES + 3, MAX_NAMES + 3, MAX_NAMES));
        assert_eq!(list.commits[0].links, ["z/part"]);
        assert!(list.dialog_lines().iter().any(|l| l.ends_with(&format!("(+{})", MAX_NAMES - 2))));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_long_list_says_how_many_more_and_a_title_cannot_hide_or_look_like_a_label() {
        let (root, work, _) = with_older("older-long", 12);
        std::fs::write(work.join("a.txt"), "2\n").unwrap();
        sh(&work, &["commit", "-q", "-am", &format!("Repository: \u{202e}{}", "o/r ".repeat(60))]);
        let list = outgoing(work.to_str().unwrap(), &head(&work), "").unwrap();
        let lines = list.dialog_lines();
        assert_eq!(lines.last().unwrap(), "More commits, listed in the app: 4");
        let title = lines.iter().find(|l| l.contains("Repository")).unwrap();
        assert!(title.starts_with("\u{2013} Repository: \u{fffd}o/r") && title.ends_with("… (1)") && title.chars().count() < 100, "{title}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_merge_and_an_odd_file_name_are_read_as_they_are() {
        let (root, work, _) = with_older("older-merge", 0);
        let cwd = work.to_str().unwrap();
        let there = tips(&[&head(&work)]);
        let main = out(&work, &["rev-parse", "--abbrev-ref", "HEAD"]);
        sh(&work, &["switch", "-q", "-c", "side"]);
        std::fs::write(work.join("s.txt"), "s").unwrap();
        sh(&work, &["add", "."]);
        sh(&work, &["commit", "-q", "-m", "side"]);
        sh(&work, &["switch", "-q", &main]);
        sh(&work, &["commit", "-q", "--allow-empty", "-m", "nothing in it"]);
        sh(&work, &["merge", "-q", "--no-ff", "-m", "together", "side"]);
        let list = outgoing(cwd, &head(&work), &there).unwrap();
        let mut seen: Vec<_> = list.commits.iter().map(|c| (c.title.as_str(), c.files)).collect();
        seen.sort();
        assert_eq!(seen, [("nothing in it", 0), ("side", 1), ("together", 1)]);
        assert_eq!(list.files, 1);
        // A file name made to look like one more commit of the list: not guessed at.
        #[cfg(unix)]
        {
            std::fs::write(work.join(format!("\u{1}{}\u{2}x", "0".repeat(40))), "x").unwrap();
            sh(&work, &["add", "."]);
            sh(&work, &["commit", "-q", "-m", "odd"]);
            let odd = outgoing(cwd, &head(&work), &there);
            assert!(odd.as_ref().is_ok_and(|l| l.commits.len() == 4 && l.commits[0].files == 1) || odd == Err(PubErr::Unknown), "{odd:?}");
            // One that begins with a new line, or is nothing else, is that name.
            let odd_names = ["\n", "\n:x"];
            for name in odd_names {
                std::fs::write(work.join(name), "x").unwrap();
            }
            let before = tips(&[&head(&work)]);
            sh(&work, &["add", "."]);
            sh(&work, &["commit", "-q", "-m", "new lines"]);
            assert_eq!(outgoing(cwd, &head(&work), &before).unwrap().commits[0].paths, odd_names);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_older_commit_with_a_secret_looking_file_or_far_too_many_commits_stop_it() {
        let (root, work, _) = with_older("older-secret", 0);
        let cwd = work.to_str().unwrap();
        std::fs::write(work.join(".env"), "x").unwrap();
        sh(&work, &["add", "-f", ".env"]);
        sh(&work, &["commit", "-q", "-m", "oops"]);
        let there = head(&work);
        sh(&work, &["rm", "-q", ".env"]);
        sh(&work, &["commit", "-q", "-m", "gone again"]);
        assert_eq!(outgoing(cwd, &head(&work), ""), Err(PubErr::SecretOutgoing), "it is still in the commit before");
        assert_eq!(outgoing(cwd, &head(&work), &tips(&[&there])).unwrap().commits.len(), 1, "taking away a file that is there already is fine");
        // One more than anybody can approve, and one fewer when the first is there already.
        let mut many = String::new();
        for i in 0..=MAX_OUTGOING {
            many.push_str(&format!("commit refs/heads/many\nmark :{}\ncommitter x <x@example.invalid> {} +0000\ndata 1\nm\n", i + 1, 1_700_000_000 + i));
        }
        assert!(run_git_input(cwd, &["fast-import", "--quiet"], &[], None, None, Some(many)).unwrap().ok);
        let tip = out(&work, &["rev-parse", "many"]);
        assert_eq!(outgoing(cwd, &tip, ""), Err(PubErr::TooManyCommits));
        let first = out(&work, &["rev-list", "--max-parents=0", "many"]);
        assert_eq!(outgoing(cwd, &tip, &tips(&[&first])).unwrap().commits.len(), MAX_OUTGOING);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_push_goes_out_only_with_the_list_that_was_approved() {
        let (root, work, bare) = with_older("older-push", 2);
        let (cwd, url, tmp_root) = (work.to_str().unwrap(), bare.to_str().unwrap(), root.join("tmp"));
        let first = out(&work, &["rev-parse", "HEAD~2"]);
        sh(&work, &["push", "-q", url, &format!("{first}:refs/heads/main")]);
        sh(&work, &["switch", "-q", "-c", "braavo/p"]);
        let commit = head(&work);
        let push = |list: &Outgoing| guarded_push_inner(cwd, url, list, "braavo/p", &tmp_root, false, PUSH_TIMEOUT);
        let arrived = || out(&bare, &["for-each-ref", "--format=%(refname)"]);

        // Somebody writes that GitHub has everything but the last commit. The list goes by what GitHub says.
        sh(&work, &["update-ref", "refs/remotes/origin/main", "HEAD~1"]);
        let all = outgoing(cwd, &commit, &asked(&work, &bare).unwrap()).unwrap();
        assert_eq!(all.commits.len(), 2);

        // A list that is shorter than what would go out.
        let short = outgoing(cwd, &commit, &tips(&[&out(&work, &["rev-parse", "HEAD~1"])])).unwrap();
        assert_eq!(short.commits.len(), 1);
        assert_eq!(push(&short).err(), Some(PubErr::OutgoingChanged));
        assert_eq!(arrived(), "refs/heads/main", "nothing arrived");

        // The true list.
        // A tag of the person's own, and a setting that takes tags along: it stays here.
        sh(&work, &["tag", "-a", "private-note", "-m", "for me only", &first]);
        sh(&work, &["config", "push.followTags", "true"]);
        assert_eq!(push(&all), Ok(()));
        assert_eq!(out(&bare, &["rev-parse", "braavo/p"]), commit);
        assert_eq!(arrived(), "refs/heads/braavo/p\nrefs/heads/main", "nothing but the branch");

        // GitHub has a commit this computer has never seen: the two known ones are proven by the branch that is there.
        let other = root.join("other");
        sh(&root, &["clone", "-q", "-b", "main", url, other.to_str().unwrap()]);
        sh(&other, &["-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit", "-q", "--allow-empty", "-m", "by somebody else"]);
        sh(&other, &["push", "-q", "origin", "main"]);
        assert_eq!(push(&all), Ok(()));
        // No such place: the answer of git itself, for the same words as a push that fails.
        assert_eq!(guarded_push_inner(cwd, root.join("nowhere").to_str().unwrap(), &all, "braavo/p", &tmp_root, false, PUSH_TIMEOUT).err(), Some(PubErr::Unknown));
        let _ = std::fs::remove_dir_all(&root);
    }

    // ── a separate repository, an older git ──────────────────────────────────

    #[test]
    fn a_very_long_name_is_cut_in_the_middle_so_that_it_keeps_its_end() {
        let long = format!("{}/end.ts", "a".repeat(2000));
        let shown = super::names(&[long, "short.ts".to_string()]);
        assert!(shown.starts_with("aaaa") && shown.contains('\u{2026}') && shown.ends_with("/end.ts, short.ts"), "{shown}");
        assert!(shown.chars().count() < 140, "{}", shown.chars().count());
        let fits = "b".repeat(120);
        assert_eq!(super::names(std::slice::from_ref(&fits)), fits);
    }

    #[test]
    fn a_link_to_another_repository_is_named_as_one() {
        let d = tmp("link");
        init_repo(&d);
        let id = head(&d);
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        sh(&d, &["update-index", "--add", "--cacheinfo", &format!("160000,{id},part")]);
        std::fs::create_dir(d.join("part")).unwrap();
        let mut r = review(d.to_str().unwrap(), &names(&["a.txt"])).unwrap();
        assert_eq!(r.files.iter().map(|f| (f.path.as_str(), f.link)).collect::<Vec<_>>(), [("a.txt", false), ("part", true)]);
        r.left_out = names(&["1/", "2/", "3/", "4/", "5/", "6\u{202e}/", "7/"]);
        let lines = r.dialog_lines();
        assert!(lines.contains(&"Link to a separate repository, without its content: part".to_string()), "{lines:?}");
        assert!(lines.contains(&"Left out, a separate repository: 1/, 2/, 3/, 4/, 5/ (+2)".to_string()), "{lines:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn an_older_git_is_used_only_where_it_has_nothing_to_fetch_from() {
        for (text, v) in [("git version 2.39.3 (Apple Git-146)\n", Some((2, 39))), ("git version 2.45.1.windows.1", Some((2, 45))), ("git version 2.54.0", Some((2, 54))), ("git version 3", None), ("something else", None)] {
            assert_eq!(parse_git_version(text), v, "{text}");
        }
        let (root, work, bare) = with_older("old-git", 1);
        let (cwd, url, tmp_root) = (work.to_str().unwrap(), bare.to_str().unwrap(), root.join("tmp"));
        sh(&work, &["switch", "-q", "-c", "braavo/v"]);
        std::fs::write(work.join("a.txt"), "2\n").unwrap();
        let files = names(&["a.txt"]);
        let (list, seen) = (outgoing(cwd, &head(&work), "").unwrap(), review(cwd, &files).unwrap());
        let steps = |want: Option<PubErr>| {
            assert_eq!(review(cwd, &files).err(), want);
            assert_eq!(outgoing(cwd, &list.commit, "").err(), want);
            assert_eq!(guarded_push_inner(cwd, url, &list, "braavo/v", &tmp_root, false, PUSH_TIMEOUT).err(), want);
        };
        PRETEND_GIT.set(Some((2, 39)));
        steps(None);
        for (key, value) in [("remote.origin.promisor", "true"), ("remote.origin.partialCloneFilter", "blob:none"), ("extensions.partialClone", "origin")] {
            sh(&work, &["config", key, value]);
            steps(Some(PubErr::GitTooOld));
            assert_eq!(super::commit_on_new_branch(cwd, "braavo/w", "t", "", &files, &seen.digest), Err(PubErr::GitTooOld));
            PRETEND_GIT.set(Some((2, 45)));
            assert_eq!(fetches_nothing(cwd), Ok(()), "this one knows the switch");
            PRETEND_GIT.set(Some((2, 39)));
            sh(&work, &["config", "--unset", key]);
        }
        PRETEND_GIT.set(Some((2, 30)));
        steps(Some(PubErr::GitTooOld));
        PRETEND_GIT.set(None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_folder_name_with_a_colon_is_one_object_folder() {
        assert_eq!(alternate(Path::new("/w/.git/objects")), "/w/.git/objects");
        #[cfg(unix)]
        {
            assert_eq!(alternate(Path::new("/w:x/.git/objects")), "\"/w:x/.git/objects\"");
            let root = tmp("colon");
            let d = root.join("a:b");
            std::fs::create_dir_all(&d).unwrap();
            init_repo(&d);
            std::fs::write(d.join("a.txt"), "2\n").unwrap();
            assert!(review(d.to_str().unwrap(), &names(&["a.txt"])).is_ok());
            let _ = std::fs::remove_dir_all(&root);
        }
    }

    #[test]
    fn commit_flow_on_a_local_repo_then_push_to_a_local_bare_remote() {
        let root = tmp("flow");
        let (work, bare) = (root.join("w"), root.join("origin.git"));
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&bare).unwrap();
        sh(&bare, &["init", "-q", "--bare", "-b", "main"]);
        init_repo(&work);
        sh(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
        std::fs::write(work.join("a.txt"), "2\n").unwrap();
        std::fs::write(work.join("b ü.txt"), "new\n").unwrap();
        let cwd = work.to_str().unwrap();
        let files = vec!["a.txt".to_string(), "b ü.txt".to_string()];
        let sha = commit_on_new_branch(cwd, "braavo/x", "Başlık", "açıklama", &files).unwrap();
        assert!(!sha.is_empty());
        assert_eq!(current_branch(cwd).as_deref(), Some("braavo/x"));
        // the branch the user was on is untouched
        let on_main = Command::new("git").args(["rev-parse", "main"]).current_dir(&work).output().unwrap();
        let on_new = Command::new("git").args(["rev-parse", "HEAD"]).current_dir(&work).output().unwrap();
        assert_ne!(on_main.stdout, on_new.stdout);
        // a second commit on the same branch name is refused (branchExists), nothing changes
        std::fs::write(work.join("c.txt"), "x").unwrap();
        assert_eq!(commit_on_new_branch(cwd, "braavo/x", "t", "", &["c.txt".to_string()]), Err(PubErr::BranchExists));
        assert_eq!(current_branch(cwd).as_deref(), Some("braavo/x"));
        // push with the exact allowed argv to the local bare remote
        let o = run_git(cwd, &["push", "-u", "origin", "braavo/x"]).unwrap();
        assert!(o.ok, "{}", o.stderr);
        let heads = Command::new("git").args(["branch", "--list"]).current_dir(&bare).output().unwrap();
        assert!(String::from_utf8_lossy(&heads.stdout).contains("braavo/x"));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A commit that fails on every machine without relying on a repo hook (the app never runs repo hooks, BRA-090):
    /// signing is required with a key that does not exist.
    fn make_commit_fail(d: &Path) {
        sh(d, &["config", "commit.gpgsign", "true"]);
        sh(d, &["config", "user.signingkey", "no-such-key"]);
    }

    #[test]
    fn failed_commit_goes_back_to_the_previous_branch_and_drops_the_new_one() {
        let d = tmp("undo");
        init_repo(&d);
        make_commit_fail(&d);
        std::fs::write(d.join("a.txt"), "3\n").unwrap();
        let cwd = d.to_str().unwrap();
        assert_eq!(commit_on_new_branch(cwd, "braavo/y", "t", "", &["a.txt".to_string()]), Err(PubErr::CommitFailed));
        assert_eq!(current_branch(cwd).as_deref(), Some("main"));
        let l = Command::new("git").args(["branch", "--list", "braavo/y"]).current_dir(&d).output().unwrap();
        assert!(l.stdout.is_empty());
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "3\n", "the user's edit is kept");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn add_treats_names_literally_so_a_glob_or_magic_name_cannot_widen_the_commit() {
        let d = tmp("lit");
        init_repo(&d);
        // `[ab].txt` is a valid file name on every OS but a glob that would match a.txt and b.txt if it were not literal.
        std::fs::write(d.join("[ab].txt"), "bracket").unwrap();
        std::fs::write(d.join("a.txt"), "a-changed").unwrap();
        std::fs::write(d.join("b.txt"), "b").unwrap();
        let cwd = d.to_str().unwrap();
        commit_on_new_branch(cwd, "braavo/lit", "t", "", &["[ab].txt".to_string()]).unwrap();
        let tracked = Command::new("git").args(["ls-files"]).current_dir(&d).output().unwrap();
        let t = String::from_utf8_lossy(&tracked.stdout).to_string();
        assert!(t.contains("[ab].txt"), "{t}");
        assert!(!t.lines().any(|l| l == "b.txt"), "a glob name must not pull in other files: {t}");
        let st = Command::new("git").args(["status", "--porcelain"]).current_dir(&d).output().unwrap();
        assert!(String::from_utf8_lossy(&st.stdout).contains("a.txt"), "a.txt stays uncommitted");
        let _ = std::fs::remove_dir_all(&d);
    }

    fn exp() -> (String, String) {
        ("o".to_string(), "r".to_string())
    }

    #[test]
    fn push_config_check_refuses_every_redirecting_repo_key() {
        let root = tmp("cfg");
        let d = root.join("w");
        std::fs::create_dir_all(&d).unwrap();
        init_repo(&d);
        sh(&d, &["remote", "add", "origin", "https://github.com/o/r.git"]);
        let cwd = d.to_str().unwrap();
        assert!(push_config_clean(cwd, &exp()), "a normal clone (origin url only) is clean");
        assert!(!push_config_clean(cwd, &("o".into(), "other".into())), "origin pointing at another repo is refused");
        for (key, val) in [
            ("url.https://evil.example/.insteadOf", "https://github.com/"),
            ("url.https://evil.example/.pushInsteadOf", "https://github.com/"),
            ("http.proxy", "http://127.0.0.1:9"),
            ("http.sslVerify", "false"),
            ("http.https://github.com/.sslVerify", "false"),
            ("http.https://github.com/.proxy", "http://127.0.0.1:9"),
            ("http.sslCAInfo", "/tmp/evil.pem"),
            ("remote.origin.pushurl", "https://evil.example/o/r.git"),
            ("remote.origin.proxy", "http://127.0.0.1:9"),
            ("remote.origin.receivepack", "/tmp/evil"),
            ("remote.https://evil.example/.url", "https://evil.example/o/r.git"),
            ("remote.a/b.fetch", "+refs/heads/*:refs/remotes/a/*"),
            ("remote.evil.url", "https://github.com/evil/r.git"),
            ("core.sshCommand", "/tmp/evil"),
            ("core.hooksPath", "/tmp/evil-hooks"),
            ("core.gitProxy", "/tmp/evil"),
            ("include.path", "/tmp/evil.cfg"),
            ("credential.helper", "!echo pwned"),
            ("credential.useHttpPath", "true"),
            ("credential.username", "evil"),
            ("credential.https://github.com.helper", "!echo pwned"),
            ("core.askPass", "/tmp/evil"),
            ("core.fsmonitor", "/tmp/evil"),
            ("core.editor", "/tmp/evil"),
            ("protocol.ext.allow", "always"),
        ] {
            sh(&d, &["config", key, val]);
            assert!(!push_config_clean(cwd, &exp()), "{key} must refuse the push");
            sh(&d, &["config", "--unset", key]);
            assert!(push_config_clean(cwd, &exp()), "clean again after unsetting {key}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_push_path_has_no_token_header_include_or_temp_config() {
        // Source lock: whatever builds or runs `git push` (publish.rs from run_git_with to current_branch, and the
        // push command in lib.rs) never reads the keychain or writes an auth header, include or temp config file.
        let lib = include_str!("lib.rs");
        let pub_src = include_str!("publish.rs");
        let a = pub_src.find("pub fn run_git_with").unwrap();
        let b = pub_src.find("pub fn current_branch").unwrap();
        let push_a = lib.find("fn publish_push_blocking").unwrap();
        let push_b = lib.find("struct PrResult").unwrap();
        let bad = ["extra".to_string() + "header", "include".to_string() + ".path", "Authori".to_string() + "zation", "AuthInc".to_string() + "lude", "gh-push".to_string(), "GH_PAT_ACCOUNT".to_string(), "make_backend".to_string(), "credential.helper".to_string()];
        for (name, part) in [("publish.rs push half", &pub_src[a..b]), ("lib.rs push command", &lib[push_a..push_b])] {
            for w in &bad {
                // the doc comments may name what is absent; code lines may not
                let hit = part.lines().filter(|l| !l.trim_start().starts_with("//")).any(|l| l.contains(w.as_str()));
                assert!(!hit, "{name} must not mention {w}");
            }
        }
        assert!(!pub_src.contains(&("fn base".to_string() + "64(")), "the header encoder is gone");
        assert!(pub_src.contains("Bearer"), "the PAT is still used by the PR call");
        let open_pr_pos = pub_src.find("pub fn open_pr").unwrap();
        assert!(pub_src[..open_pr_pos].find("Bearer").is_none(), "the PAT appears only inside the PR call");
    }

    #[test]
    fn push_target_must_match_the_approved_repo_whatever_rewrites_it() {
        let root = tmp("tgt");
        let d = root.join("w");
        std::fs::create_dir_all(&d).unwrap();
        init_repo(&d);
        sh(&d, &["remote", "add", "origin", "https://github.com/o/r.git"]);
        let cwd = d.to_str().unwrap();
        let url = "https://github.com/o/r.git";
        assert!(push_target_matches(cwd, url, &exp()), "origin and the explicit url name the approved repository");
        assert!(!push_target_matches(cwd, url, &("o".into(), "other".into())));
        // a pushurl to another repository: no push
        sh(&d, &["config", "remote.origin.pushurl", "https://github.com/evil/r.git"]);
        assert!(!push_target_matches(cwd, url, &exp()), "origin's push URL points elsewhere");
        sh(&d, &["config", "--unset", "remote.origin.pushurl"]);
        // an insteadOf that rewrites the explicit url: no push
        sh(&d, &["config", "url.https://github.com/evil/r.git.insteadOf", url]);
        assert!(!push_target_matches(cwd, url, &exp()), "the explicit url is rewritten to another repository");
        sh(&d, &["config", "--unset", "url.https://github.com/evil/r.git.insteadOf"]);
        // the ssh form of the same repository is the same target
        sh(&d, &["config", "remote.origin.pushurl", "git@github.com:o/r.git"]);
        assert!(push_target_matches(cwd, url, &exp()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn classification_separates_network_from_git_auth_from_local_errors() {
        assert_eq!(classify_push_failure("ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository."), PubErr::Network);
        assert_eq!(classify_push_failure("ssh: Could not resolve hostname github.com: Name or service not known\nfatal: Could not read from remote repository."), PubErr::Network);
        assert_eq!(classify_push_failure("ssh: connect to host github.com port 22: No route to host"), PubErr::Network);
        assert_eq!(classify_push_failure("ssh: connect to host github.com port 22: Connection refused"), PubErr::Network);
        assert_eq!(classify_push_failure("fatal: Could not read from remote repository."), PubErr::Unknown, "alone it says nothing about identity");
        assert_eq!(classify_push_failure("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."), PubErr::GitAuth);
        assert_eq!(classify_push_failure("error: unable to create file x: Permission denied"), PubErr::Unknown, "a local file error is not an identity problem");
    }

    #[test]
    fn a_push_that_never_answers_is_killed_at_the_deadline() {
        // a loopback server that accepts and stays silent
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let _srv = std::thread::spawn(move || {
            let mut held = Vec::new();
            for _ in 0..2 {
                if let Ok((c, _)) = listener.accept() { held.push(c); }
            }
            std::thread::sleep(std::time::Duration::from_secs(30));
        });
        let root = tmp("hang");
        let d = root.join("w");
        std::fs::create_dir_all(&d).unwrap();
        init_repo(&d);
        sh(&d, &["checkout", "-q", "-b", "braavo/h"]);
        let url = format!("http://127.0.0.1:{port}/o/r.git");
        let t0 = std::time::Instant::now();
        let r = run_git_full(d.to_str().unwrap(), &["push", "--no-verify", &url, "braavo/h"], &[("GIT_CONFIG_NOSYSTEM", "1"), ("GIT_CONFIG_GLOBAL", NULL_CONFIG), ("NO_PROXY", "127.0.0.1"), ("no_proxy", "127.0.0.1")], None, Some(std::time::Duration::from_secs(2)));
        assert_eq!(r.err(), Some(PubErr::Network));
        assert!(t0.elapsed() < std::time::Duration::from_secs(15));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_push_that_ran_says_not_sent_only_when_that_is_proven() {
        use PubErr::*;
        for (said, want) in [
            (" ! [rejected]        x -> x (fetch first)", PushRejected),
            (" ! [remote rejected] x -> x (Internal Server Error)", PushRejected),
            ("remote: error: GH013: Repository rule violations found\n ! [remote rejected] x -> x (push declined due to repository rule violations)", PushRejected),
            (" ! [remote failure]  x -> x (remote failed to report status)", PushUnsure),
            ("error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\nfatal: the remote end hung up unexpectedly", GitAuth),
            ("error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502\nfatal: the remote end hung up unexpectedly", PushUnsure),
            ("error: RPC failed; curl 28 Operation timed out\nfatal: the remote end hung up unexpectedly", PushUnsure),
            ("error: RPC failed; curl 7 connection refused\nsend-pack: unexpected disconnect while reading sideband packet", PushUnsure),
            ("client_loop: send disconnect: Broken pipe\nfatal: the remote end hung up unexpectedly", PushUnsure),
            ("fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com", Network),
            ("fatal: Authentication failed for 'https://github.com/o/r.git/'", GitAuth),
            ("", PushUnsure),
        ] {
            assert_eq!(after_push(said), want, "{said}");
        }
    }

    /// The other side runs `script` when a push arrives, before it takes the branch.
    #[cfg(unix)]
    fn when_a_push_arrives(bare: &Path, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        let hook = bare.join("hooks/pre-receive");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(&hook, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)] // the hook is a /bin/sh script made executable with chmod
    #[test]
    fn a_fault_found_after_the_push_never_says_that_nothing_was_sent() {
        let (root, work, bare) = with_older("after-push", 0);
        let (cwd, url, tmp_root) = (work.to_str().unwrap(), bare.to_str().unwrap(), root.join("tmp"));
        sh(&work, &["switch", "-q", "-c", "braavo/p"]);
        let list = outgoing(cwd, &head(&work), "").unwrap();
        let push = |seconds: u64| guarded_push_inner(cwd, url, &list, "braavo/p", &tmp_root, false, std::time::Duration::from_secs(seconds));
        let arrived = || out(&bare, &["for-each-ref", "--format=%(refname)"]);

        // The other side says no: nothing arrived, and that is proven.
        when_a_push_arrives(&bare, "exit 1");
        assert_eq!(push(60), Err(PubErr::PushRejected));
        assert_eq!(arrived(), "");

        // No answer in time.
        when_a_push_arrives(&bare, "sleep 6");
        assert_eq!(push(3), Err(PubErr::PushUnsure));

        // The branch arrives, and meanwhile somebody writes another address into the config.
        when_a_push_arrives(&bare, &format!("git config --file '{}' http.proxy http://127.0.0.1:9", work.join(".git/config").display()));
        assert_eq!(push(60), Err(PubErr::ConfigInPush));
        assert_eq!(arrived(), "refs/heads/braavo/p");
        // The next try finds it before anything goes out.
        assert_eq!(push(60), Err(PubErr::UnsafeConfig));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_pr_request_without_an_answer_is_not_called_unsent() {
        for never_sent in [5, 6, 7, 60] {
            assert_eq!(no_answer(Some(never_sent)), PubErr::Network, "{never_sent}");
        }
        for maybe in [Some(18), Some(28), Some(35), Some(52), Some(55), Some(56), None] {
            assert_eq!(no_answer(maybe), PubErr::PrUnsure, "{maybe:?}");
        }
        if Command::new(curl_bin()).arg("--version").output().is_err() {
            return;
        }
        // The request arrives, and the line is cut before an answer.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let h = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut first = [0u8; 4];
            s.read_exact(&mut first).unwrap();
            first
        });
        assert_eq!(open_pr(&base, "made-up", "o", "r", &pr_payload("t", "", "b", "main", false)), Err(PubErr::PrUnsure));
        assert_eq!(&h.join().unwrap(), b"POST");
        for (status, reply, want) in [("502 Bad Gateway", "", PubErr::PrUnsure), ("201 Created", "{\"number\":7}", PubErr::PrNoLink)] {
            let (base, h) = mock(status, reply);
            assert_eq!(open_pr(&base, "made-up", "o", "r", &pr_payload("t", "", "b", "main", false)), Err(want), "{status}");
            h.join().unwrap();
        }
    }

    #[test]
    fn an_unreadable_config_is_not_clean() {
        let root = tmp("badcfg");
        let d = root.join("w");
        std::fs::create_dir_all(&d).unwrap();
        init_repo(&d);
        sh(&d, &["remote", "add", "origin", "https://github.com/o/r.git"]);
        let cwd = d.to_str().unwrap();
        assert!(push_config_clean(cwd, &exp()));
        let cfg = d.join(".git").join("config");
        let good = std::fs::read_to_string(&cfg).unwrap();
        std::fs::write(&cfg, format!("{good}[broken\n")).unwrap(); // git config exits 128 on a malformed file
        assert!(!push_config_clean(cwd, &exp()), "exit 128 is a read error, never 'clean'");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_push_without_git_credentials_fails_fast_and_is_classified_as_git_auth() {
        // A loopback http "remote" that always answers 401: git must not prompt (GIT_TERMINAL_PROMPT=0) and must not hang.
        use std::io::{Read as _, Write as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = std::thread::spawn(move || {
            for _ in 0..4 {
                if let Ok((mut c, _)) = listener.accept() {
                    let mut buf = [0u8; 4096];
                    let _ = c.read(&mut buf);
                    let _ = c.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                }
            }
        });
        let root = tmp("noauth");
        let d = root.join("w");
        std::fs::create_dir_all(&d).unwrap();
        init_repo(&d);
        sh(&d, &["checkout", "-q", "-b", "braavo/n"]);
        let url = format!("http://127.0.0.1:{port}/o/r.git");
        let t0 = std::time::Instant::now();
        let o = run_git_with(d.to_str().unwrap(), &["push", "--no-verify", &url, "braavo/n"], &[("GIT_CONFIG_NOSYSTEM", "1"), ("GIT_CONFIG_GLOBAL", NULL_CONFIG), ("NO_PROXY", "127.0.0.1"), ("no_proxy", "127.0.0.1")], None).unwrap();
        assert!(!o.ok);
        assert!(t0.elapsed() < std::time::Duration::from_secs(20), "no prompt, no hang");
        assert_eq!(classify_push_failure(&o.stderr), PubErr::GitAuth, "{}", o.stderr);
        drop(srv);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)] // the hook is a /bin/sh script made executable with chmod
    #[test]
    fn guarded_push_checks_and_pushes_in_one_call_with_a_fresh_hooks_dir() {
        let root = tmp("guard");
        let (work, bare) = (root.join("w"), root.join("o.git"));
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&bare).unwrap();
        sh(&bare, &["init", "-q", "--bare", "-b", "main"]);
        init_repo(&work);
        sh(&work, &["checkout", "-q", "-b", "braavo/g"]);
        let marker = root.join("hook-ran");
        let hook = work.join(".git/hooks/pre-push");
        std::fs::write(&hook, format!("#!/bin/sh\ntouch {}\nexit 0\n", marker.display())).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let tmp_root = root.join("tmp");
        let (cwd, url) = (work.to_str().unwrap(), bare.to_str().unwrap());
        let id = branch_commit(cwd, "braavo/g").unwrap();
        let list = outgoing(cwd, &id, "").unwrap();
        sh(&work, &["config", "credential.helper", "!echo pwned"]);
        assert_eq!(guarded_push_inner(cwd, url, &list, "braavo/g", &tmp_root, false, PUSH_TIMEOUT).err(), Some(PubErr::UnsafeConfig), "a repo-level credential helper refuses the push");
        sh(&work, &["config", "--unset", "credential.helper"]);
        sh(&work, &["config", "http.proxy", "http://127.0.0.1:9"]);
        assert_eq!(guarded_push_inner(cwd, url, &list, "braavo/g", &tmp_root, false, PUSH_TIMEOUT).err(), Some(PubErr::UnsafeConfig));
        sh(&work, &["config", "--unset", "http.proxy"]);
        assert_eq!(guarded_push_inner(cwd, url, &list, "+x:y", &tmp_root, false, PUSH_TIMEOUT).err(), Some(PubErr::InvalidBranch));
        assert_eq!(guarded_push(cwd, url, &list, "braavo/g", &tmp_root).err(), Some(PubErr::UnsafeConfig), "a target that is not the approved github.com repository is never pushed to");
        assert_eq!(guarded_push_inner(cwd, url, &list, "braavo/g", &tmp_root, false, PUSH_TIMEOUT), Ok(()));
        assert!(!marker.exists(), "the repo's pre-push hook must not run on the push");
        assert_eq!(std::fs::read_dir(&tmp_root).unwrap().count(), 0, "the per-push hooks dir is deleted afterwards");
        let heads = Command::new("git").args(["branch", "--list"]).current_dir(&bare).output().unwrap();
        assert!(String::from_utf8_lossy(&heads.stdout).contains("braavo/g"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn temp_hooks_dir_is_private_and_unique() {
        let root = tmp("th");
        let (a, b) = (TempHooks::create(&root).unwrap(), TempHooks::create(&root).unwrap());
        assert_ne!(a.0, b.0);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&a.0).unwrap().permissions().mode() & 0o777, 0o700);
        }
        let p = a.0.clone();
        drop(a);
        assert!(!p.exists());
        let _ = std::fs::remove_dir_all(&root);
    }
    #[test]
    fn push_failure_ignores_numbers_in_urls_and_non_git_lines() {
        // a repository literally named app404 / a 403 inside a URL must not decide the class
        assert_eq!(classify_push_failure("fatal: unable to access 'https://github.com/o/app404.git/': Could not resolve host: github.com"), PubErr::Network);
        assert_eq!(classify_push_failure("remote: Permission to o/app403.git denied to u.\nfatal: unable to access 'https://github.com/o/app403.git/': The requested URL returned error: 403"), PubErr::GitAuth);
        assert_eq!(classify_push_failure(" ! [rejected]        braavo/x404 -> braavo/x404 (non-fast-forward)"), PubErr::PushRejected);
        assert_eq!(classify_push_failure("fatal: could not read from https://github.com/o/r401/info"), PubErr::Unknown);
        assert_eq!(classify_push_failure("hint: tried 404 times 403 401"), PubErr::Unknown, "hint lines are not diagnostics");
        assert_eq!(classify_push_failure("fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 404"), PubErr::GitAuth);
        assert!(has_status_code("returned error: 403", "403") && !has_status_code("o/app403.git", "403") && !has_status_code("v1.403", "403"));
    }

    #[test]
    fn canonical_order_is_byte_order_and_stable_for_any_input_order() {
        let a = vec!["src/z.ts".to_string(), "README.md".to_string(), "src/a.ts".to_string(), "ü.txt".to_string(), "src/a.ts".to_string(), "Z.md".to_string()];
        let mut b = a.clone();
        b.reverse();
        let ca = canonical_files(a);
        assert_eq!(ca, canonical_files(b));
        assert_eq!(ca, vec!["README.md", "Z.md", "src/a.ts", "src/z.ts", "ü.txt"]);
    }

    #[test]
    fn stale_hooks_dirs_are_swept_but_nothing_else() {
        let d = tmp("sweep");
        std::fs::create_dir_all(d.join("hooks-1-2")).unwrap();
        std::fs::write(d.join("keep.txt"), "x").unwrap();
        sweep_stale(&d, std::time::Duration::from_secs(3600));
        assert!(d.join("hooks-1-2").exists(), "a fresh dir is not swept when min_age is large");
        sweep_stale(&d, std::time::Duration::ZERO);
        assert!(!d.join("hooks-1-2").exists());
        assert!(d.join("keep.txt").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn commit_from_a_subfolder_and_from_detached_head() {
        let d = tmp("sub");
        init_repo(&d);
        std::fs::create_dir_all(d.join("pkg")).unwrap();
        std::fs::write(d.join("pkg/x.ts"), "x").unwrap();
        let root = repo_root(d.join("pkg").to_str().unwrap()).unwrap();
        assert_eq!(std::fs::canonicalize(&root).unwrap(), std::fs::canonicalize(&d).unwrap());
        commit_on_new_branch(&root, "braavo/sub", "t", "", &["pkg/x.ts".to_string()]).unwrap();
        // detached HEAD + failing commit goes back to the same commit and drops the new branch
        sh(&d, &["checkout", "-q", "--detach", "main"]);
        make_commit_fail(&d);
        std::fs::write(d.join("a.txt"), "changed\n").unwrap();
        let before = Command::new("git").args(["rev-parse", "HEAD"]).current_dir(&d).output().unwrap().stdout;
        assert!(commit_on_new_branch(d.to_str().unwrap(), "braavo/det", "t", "", &["a.txt".to_string()]).is_err());
        assert_eq!(Command::new("git").args(["rev-parse", "HEAD"]).current_dir(&d).output().unwrap().stdout, before);
        assert_eq!(current_branch(d.to_str().unwrap()), None, "still detached");
        let l = Command::new("git").args(["branch", "--list", "braavo/det"]).current_dir(&d).output().unwrap();
        assert!(l.stdout.is_empty());
        assert_eq!(classify_http(301, ""), PubErr::NotFound);
        let _ = std::fs::remove_dir_all(&d);
    }
    // ── BRA-090 / ajan-2: a repo a sandboxed session could write to must not make the app run a command ──

    /// An executable /bin/sh script that records that it ran. Unix only (the scripts are shell + chmod).
    #[cfg(unix)]
    fn marker_script(path: &Path, marker: &Path) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, format!("#!/bin/sh\ntouch {}\nexit 1\n", marker.display())).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn repo_fsmonitor_and_hooks_never_run_on_the_apps_git_calls() {
        let d = tmp("nohooks");
        init_repo(&d);
        let (fsm_marker, hook_marker) = (d.join("..fsmonitor-ran"), d.join("..hook-ran"));
        let _ = std::fs::remove_file(&fsm_marker);
        let fsm = d.join(".git/fsm.sh");
        marker_script(&fsm, &fsm_marker);
        sh(&d, &["config", "core.fsmonitor", fsm.to_str().unwrap()]);
        for hook in ["pre-commit", "commit-msg", "post-commit", "post-checkout"] {
            marker_script(&d.join(".git/hooks").join(hook), &hook_marker);
        }
        let cwd = d.to_str().unwrap();
        // Sanity: a bare `git status` DOES run the repo's fsmonitor here, so the assertion below is meaningful.
        let raw = Command::new("git").args(["status", "--porcelain"]).current_dir(&d).env("GIT_CONFIG_GLOBAL", NULL_CONFIG).output().unwrap();
        assert!(raw.status.success());
        assert!(fsm_marker.exists(), "unpinned git ran the repo's fsmonitor (the attack this test locks out)");
        std::fs::remove_file(&fsm_marker).unwrap();
        // The app's calls: status, then the full commit flow (switch -c, add, commit).
        assert!(run_git(cwd, &["status", "--porcelain"]).unwrap().ok);
        std::fs::write(d.join("a.txt"), "2\n").unwrap();
        commit_on_new_branch(cwd, "braavo/nohooks", "t", "", &["a.txt".to_string()]).expect("the commit itself still works");
        assert!(!fsm_marker.exists(), "core.fsmonitor must not run");
        assert!(!hook_marker.exists(), "no repo hook (pre-commit, commit-msg, post-commit, post-checkout) may run");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn exec_config_clean_refuses_command_keys_and_allows_only_stock_lfs() {
        let d = tmp("execcfg");
        init_repo(&d);
        let cwd = d.to_str().unwrap();
        assert!(exec_config_clean(cwd), "a plain repo is clean");
        // stock git-lfs wiring (what `git lfs install --local` writes) is fine
        sh(&d, &["config", "filter.lfs.clean", "git-lfs clean -- %f"]);
        sh(&d, &["config", "filter.lfs.smudge", "git-lfs smudge -- %f"]);
        sh(&d, &["config", "filter.lfs.process", "git-lfs filter-process"]);
        sh(&d, &["config", "filter.lfs.required", "true"]);
        assert!(exec_config_clean(cwd), "stock lfs filter values are allowed");
        // the same driver name with any other value is not
        sh(&d, &["config", "filter.lfs.clean", "sh -c 'touch /tmp/x'"]);
        assert!(!exec_config_clean(cwd), "a non-stock value on the lfs driver is refused");
        sh(&d, &["config", "filter.lfs.clean", "git-lfs clean -- %f"]);
        assert!(exec_config_clean(cwd));
        for (key, value) in [
            ("filter.evil.clean", "touch /tmp/x"),
            ("filter.evil.smudge", "touch /tmp/x"),
            ("filter.evil.process", "touch /tmp/x"),
            ("diff.external", "touch"),
            ("diff.evil.command", "touch"),
            ("diff.evil.textconv", "touch"),
            ("include.path", "/tmp/evil.cfg"),
            ("gpg.program", "/tmp/evil-gpg"),
            ("gpg.ssh.program", "/tmp/evil-ssh-keygen"),
            ("gpg.ssh.defaultKeyCommand", "/tmp/evil-key-command"),
            ("includeIf.gitdir:/tmp/.path", "/tmp/evil.cfg"),
            ("Filter.Evil.Clean", "touch /tmp/x"),
        ] {
            sh(&d, &["config", key, value]);
            assert!(!exec_config_clean(cwd), "{key} must make the repo unclean");
            sh(&d, &["config", "--unset", key]);
            assert!(exec_config_clean(cwd), "clean again after unsetting {key}");
        }
        // not a repository / unreadable → git config exit 1 with no keys: nothing to run, so nothing to refuse
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn commit_flow_refuses_a_repo_with_a_filter_driver_and_changes_nothing() {
        let d = tmp("filter");
        init_repo(&d);
        sh(&d, &["config", "filter.evil.clean", "touch /tmp/never"]);
        std::fs::write(d.join("a.txt"), "changed\n").unwrap();
        let cwd = d.to_str().unwrap();
        assert_eq!(commit_on_new_branch(cwd, "braavo/f", "t", "", &["a.txt".to_string()]), Err(PubErr::UnsafeConfig));
        assert_eq!(current_branch(cwd).as_deref(), Some("main"), "no branch was created or switched to");
        let l = Command::new("git").args(["branch", "--list", "braavo/f"]).current_dir(&d).output().unwrap();
        assert!(l.stdout.is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }
}
