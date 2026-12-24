//! OS-sandbox — the HOST-side enforcement of the policy the webview's
//! `src/sandbox.ts` only models. governance.rs answers "may this run?"; this
//! module bounds "what can it touch if it does": every spawned command
//! (`governed_command`) is wrapped in an OS sandbox built from a least-privilege
//! POLICY, so even a human-APPROVED command cannot write outside its project
//! roots, read the user's secrets, or reach the network unless the policy grants
//! it. Defense in depth, not a replacement for the approval gate.
//!
//! This is the Rust MIRROR of `src/sandbox.ts` (the pure, unit-tested source of
//! truth) PLUS the two host-only duties that file explicitly delegates:
//!
//!   * `resolve_policy` (LOAD-BEARING, BR-003): the TS validator is string-only,
//!     so it cannot see that a write root spelled `~/project` is a SYMLINK whose
//!     real target is `~/.ssh`, nor that a macOS firmlink (`/etc`→`/private/etc`)
//!     aliases a denied tree. The host resolves every root to its real inode path
//!     with `std::fs::canonicalize` — following symlinks AND mount aliases —
//!     BEFORE validation runs, so validation checks the ACTUAL target. An
//!     unresolvable WRITE root fails closed (write authority is never granted to
//!     a path we can't pin down); an absent READ root is dropped, mirroring
//!     bubblewrap's `--ro-bind-try` and an unmatched seatbelt subpath (the
//!     default read set is a superset — `/lib`, `/opt` … don't exist on every OS
//!     — so failing closed on a missing one would wedge every command).
//!   * `wrap_command`: turns a policy into the real launcher prefix
//!     (`sandbox-exec -p <profile> --` on macOS, `bwrap <args> --` on Linux) and
//!     FAILS CLOSED when the sandbox binary is missing or the platform is
//!     unsupported (never spawns unsandboxed).
//!
//! The host additionally narrows grants for project controls and missing exclusions.

use std::fs;
use std::path::{Path, PathBuf};

/// The capability model a spawned child is bounded by. Mirrors TS `SandboxPolicy`.
#[derive(Clone, Debug)]
pub struct SandboxPolicy {
    /// Absolute dirs the child may READ (subpaths included).
    pub read_roots: Vec<PathBuf>,
    /// Absolute dirs the child may WRITE (subpaths). Least privilege = cwd only.
    pub write_roots: Vec<PathBuf>,
    /// Outbound network. Default DENY — a sandboxed build/agent step shouldn't exfil.
    pub allow_network: bool,
    /// Paths INSIDE a write root that stay READ-ONLY (BRA-090): e.g. `<cwd>/.git`, so a
    /// sandboxed session cannot plant `core.fsmonitor`/hooks that the host's own git
    /// later runs outside the sandbox. Carve-outs only ever REMOVE write authority.
    /// A path that does not exist yet is still denied on macOS (path-based profile);
    /// bubblewrap must narrow the parent grant when a control cannot be bound.
    pub read_only_subpaths: Vec<PathBuf>,
}

/// Read-only system roots a typical CLI needs (shared libs, interpreters, TLS
/// roots, /dev/null+urandom). Trimmed vs the naive set: NO /private, /var, /tmp
/// (macOS /private/var/folders/<user> holds session tokens/cookies; /tmp is other
/// processes' scratch), NO $HOME. A policy needing a specific extra read adds it
/// explicitly — and `validate` still forbids naming a secrets dir. This is a
/// SUPERSET across OSes (e.g. macOS has no /lib); `resolve_policy` drops the
/// members that don't exist on this machine.
pub const SYSTEM_READ_ROOTS: &[&str] = &[
    "/usr", "/bin", "/sbin", "/lib", "/opt", "/etc", "/dev", "/System", "/Library",
];

// Project controls shared by one-shot commands and managed PTYs.
// Preserve Git index, object and ref writes. Bubblewrap can only bind existing paths.
const PROJECT_CONTROLS: &[&str] = &[
    ".github", ".gitlab-ci.yml", ".gitlab", ".circleci", ".buildkite",
    "azure-pipelines.yml", "Jenkinsfile", ".travis.yml", "package.json",
];

pub(crate) fn project_read_only_paths(cwd: &Path) -> Vec<PathBuf> {
    let git = cwd.join(".git");
    ["config", "config.worktree", "hooks", "info"].iter().map(|n| git.join(n))
        .chain(PROJECT_CONTROLS.iter().map(|n| cwd.join(n)))
        .collect()
}

#[cfg(any(unix, test))]
fn project_root(p: &SandboxPolicy, root: &Path) -> bool {
    p.read_only_subpaths.contains(&root.join("package.json"))
}

// Match whole components at any depth, including directories created after
// launch. Only static policy names enter the regex. User paths stay SBPL strings.
#[cfg(any(target_os = "macos", test))]
fn nested_control_pattern() -> String {
    fn component(name: &str) -> String {
        let mut pattern = String::new();
        for c in name.chars() {
            match c {
                '.' => pattern.push_str("[.]"),
                '-' | '/' => pattern.push(c),
                _ if c.is_ascii_alphabetic() => {
                    pattern.push_str(&format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase()));
                }
                _ => unreachable!("unexpected static policy component"),
            }
        }
        pattern
    }
    let mut names: Vec<_> = PROJECT_CONTROLS.iter().map(|name| component(name)).collect();
    for control in ["config", "config.worktree", "hooks", "info"] {
        names.push(component(&format!(".git/{control}")));
    }
    format!("/({})(/|$)|/[.][gG][iI][tT]$", names.join("|"))
}

/// The governed least-privilege default for a process spawned in `cwd`: a trimmed
/// system read set + cwd; write = cwd ONLY; network OFF.
pub fn default_policy(cwd: &Path) -> SandboxPolicy {
    let mut read_roots: Vec<PathBuf> = SYSTEM_READ_ROOTS.iter().map(PathBuf::from).collect();
    read_roots.push(cwd.to_path_buf());
    SandboxPolicy {
        read_roots,
        write_roots: vec![cwd.to_path_buf()],
        allow_network: false,
        read_only_subpaths: project_read_only_paths(cwd),
    }
}

// ── local mirrors of governance.ts's path helpers (sandbox.ts imports these) ──

/// Absolute path on either platform (`/…` posix, `C:\…`/`C:/…` windows).
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
fn is_absolute_path(path: &str) -> bool {
    let b = path.as_bytes();
    if b.first() == Some(&b'/') {
        return true;
    }
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

/// True when a path tries to escape its base via a `..` segment.
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
fn is_traversal(path: &str) -> bool {
    path.split(['/', '\\']).any(|seg| seg == "..")
}

/// Control char (NUL, newline, U+2028/2029, DEL) — never a real path, exactly what
/// a profile-injection attempt smuggles. Rejected at the validation boundary.
fn has_control_chars(s: &str) -> bool {
    s.chars()
        .any(|c| (c as u32) < 0x20 || c == '\u{7f}' || c == '\u{2028}' || c == '\u{2029}')
}

/// Fold a leading firmlink alias (`/private/etc`→`/etc`) — only at the start, and
/// only when the alias is a whole prefix (followed by `/` or end).
fn fold_prefix(s: &str, from: &str, to: &str) -> String {
    if s == from {
        return to.to_string();
    }
    if let Some(rest) = s.strip_prefix(from) {
        if rest.starts_with('/') {
            return format!("{to}{rest}");
        }
    }
    s.to_string()
}

/// Structural path canonicalization for policy CHECKS (not fs resolution — that is
/// `resolve_policy`'s job). Collapses `//`, strips a trailing `/`, and folds the
/// macOS firmlink aliases so a denylist can't be bypassed by spelling `/etc` as
/// `/private/etc` or `//etc`. Case-preserving; callers lowercase to compare.
/// Mirror of governance.ts `canonicalizePath`.
fn canonicalize_path(path: &str) -> String {
    let mut s = path.replace('\\', "/");
    while s.contains("//") {
        s = s.replace("//", "/");
    }
    if s.len() > 1 && s.ends_with('/') {
        s = s.trim_end_matches('/').to_string();
    }
    s = fold_prefix(&s, "/private/etc", "/etc");
    s = fold_prefix(&s, "/private/var", "/var");
    s = fold_prefix(&s, "/private/tmp", "/tmp");
    if s.is_empty() {
        "/".to_string()
    } else {
        s
    }
}

/// A segment that is NEVER a legitimate WRITE target at any depth (writing under
/// it = system tamper). Compared against the canonical, lowercased first segment.
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
const SYSTEM_WRITE_TREES: &[&str] = &[
    "usr", "bin", "sbin", "lib", "opt", "etc", "dev", "proc", "sys", "system", "library", "boot",
    "root", "var", "windows",
];
/// Home CONTAINERS: "/Users", "/home" (all users) and a bare "/Users/<name>" are
/// too broad to grant — the secret dirs live directly inside.
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
const HOME_CONTAINERS: &[&str] = &["users", "home"];

/// pty/write sensitive-dir set (governance.ts `isSensitiveDir`). Narrower than the
/// read-secret set below: e.g. `.config` alone is fine to WRITE (a project may put
/// scratch there) but `.config/gcloud` is not. `pub(crate)` so the pty.spawn gate
/// (lib.rs) reuses the SAME sensitive-cwd rule the sandbox write-root check uses —
/// one source of truth, no drift between the two enforcement points.
pub(crate) fn is_sensitive_dir(cwd: &str) -> bool {
    let p = canonicalize_path(cwd).to_lowercase();
    const EXACT: &[&str] = &[
        "/", "/etc", "/var", "/usr", "/bin", "/sbin", "/lib", "/boot", "/dev", "/proc", "/sys",
        "/root", "c:", "c:/windows", "c:/windows/system32",
    ];
    if EXACT.contains(&p.as_str()) {
        return true;
    }
    const PREFIX: &[&str] = &[
        "/etc/", "/root/", "/boot/", "/dev/", "/proc/", "/sys/", "/var/root/", "c:/windows/",
    ];
    let p_slash = format!("{p}/");
    if PREFIX.iter().any(|pre| p_slash.starts_with(pre)) {
        return true;
    }
    // SECRET_DIR_SEGMENT: /.(ssh|aws|gnupg|gpg|kube|docker|config/gcloud)(/|$)
    let segs: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
    const SINGLES: &[&str] = &[".ssh", ".aws", ".gnupg", ".gpg", ".kube", ".docker"];
    if segs.iter().any(|s| SINGLES.contains(s)) {
        return true;
    }
    segs.windows(2).any(|w| w[0] == ".config" && w[1] == "gcloud")
}

/// A WRITE grant is safe only if it's a real project/scratch subtree, not a
/// system tree, a home root, or a bare top-level dir. Canonicalizes first so
/// /private/etc, //etc, and trailing-slash spellings can't slip past. Mirror of
/// TS `isSafeWriteRoot`.
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
fn is_safe_write_root(root: &str) -> bool {
    if !is_absolute_path(root) || is_traversal(root) || has_control_chars(root) {
        return false;
    }
    let canon = canonicalize_path(root);
    let lc = canon.to_lowercase();
    if is_sensitive_dir(&canon) {
        return false;
    }
    let mut segs: Vec<&str> = lc.split('/').filter(|s| !s.is_empty()).collect();
    // Drop a leading Windows drive letter ("c:") so the depth/home/system-tree
    // heuristics see the REAL segments (else "C:\Users\me" reads as depth-3).
    if segs.first().is_some_and(|s| is_drive_letter(s)) {
        segs.remove(0);
    }
    if segs.len() <= 1 {
        return false; // "/", "/Users", "/opt", "C:\", "C:\Users" — too broad
    }
    if SYSTEM_WRITE_TREES.contains(&segs[0]) {
        return false; // /usr/local/bin, /Library/LaunchAgents…
    }
    if segs.len() == 2 && HOME_CONTAINERS.contains(&segs[0]) {
        return false; // whole home "/Users/me"
    }
    true
}

/// A lowercased "c:"-style Windows drive-letter segment.
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
fn is_drive_letter(seg: &str) -> bool {
    let b = seg.as_bytes();
    b.len() == 2 && b[0].is_ascii_lowercase() && b[1] == b':'
}

/// A read root that is a whole home or all-homes container exposes every
/// dotfile-secret — too broad. Home-specific (system roots are depth-1 but
/// legitimate). Mirror of TS `isBroadHomeReadRoot`.
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
fn is_broad_home_read_root(root: &str) -> bool {
    let lc = canonicalize_path(root).to_lowercase();
    let mut segs: Vec<&str> = lc.split('/').filter(|s| !s.is_empty()).collect();
    if segs.first().is_some_and(|s| is_drive_letter(s)) {
        segs.remove(0);
    }
    !segs.is_empty() && segs.len() <= 2 && HOME_CONTAINERS.contains(&segs[0])
}

/// True when `anc` is a STRICT ancestor of `desc` (canonical, case-folded).
/// Mirror of TS `isStrictAncestor`.
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
fn is_strict_ancestor(anc: &str, desc: &str) -> bool {
    let a = canonicalize_path(anc).to_lowercase();
    let d = canonicalize_path(desc).to_lowercase();
    a != d && format!("{d}/").starts_with(&format!("{a}/"))
}

/// Secret stores a READ root must not name — a SUPERSET of the write/pty secret
/// set (a read grant + the always-writable cwd is an exfil path even with network
/// off). Manual, regex-free port of TS `SECRET_READ_SEGMENT`. Input is the
/// canonicalized path; matching is case-insensitive.
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
fn names_secret_read_segment(canon_path: &str) -> bool {
    let lc = canon_path.to_lowercase();
    let segs: Vec<&str> = lc.split('/').filter(|s| !s.is_empty()).collect();
    const DOTFILE_SECRETS: &[&str] = &[
        ".ssh", ".aws", ".gnupg", ".gpg", ".kube", ".docker", ".config", ".netrc",
        ".git-credentials", ".npmrc", ".password-store",
    ];
    if segs.iter().any(|s| DOTFILE_SECRETS.contains(s)) {
        return true;
    }
    // library/keychains
    if segs.windows(2).any(|w| w[0] == "library" && w[1] == "keychains") {
        return true;
    }
    // library/application support/<profile>/(cookies|login data)
    for i in 0..segs.len() {
        if segs[i] == "library"
            && i + 1 < segs.len()
            && segs[i + 1] == "application support"
            && i + 3 < segs.len()
            && (segs[i + 3] == "cookies" || segs[i + 3] == "login data")
        {
            return true;
        }
    }
    false
}

/// A policy the host will ENFORCE must itself be safe. Write roots go through the
/// allowlist-shaped `is_safe_write_root` (a denylist is bypassable by granting a
/// parent). Read roots must be absolute, clean, and not name a secrets dir. No
/// write root may be a strict ancestor of a read root. Mirror of TS
/// `validateSandboxPolicy`. Runs on the RESOLVED paths in the host flow, so it
/// catches the "symlinked write root really points at ~/.ssh" class the TS
/// string-check cannot see.
#[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
pub fn validate(p: &SandboxPolicy) -> Result<(), String> {
    for w in &p.write_roots {
        let ws = path_str(w);
        // A nested cwd must not turn a protected directory into its own grant.
        if w.iter().any(|part| part.eq_ignore_ascii_case(".git")
            || PROJECT_CONTROLS.iter().any(|name| part.eq_ignore_ascii_case(name))) {
            return Err("project control directory cannot be a write root".into());
        }
        if !is_safe_write_root(&ws) {
            return Err(format!("unsafe write root (system/home/too-broad/dirty): {ws}"));
        }
    }
    for r in &p.read_roots {
        let rs = path_str(r);
        if !is_absolute_path(&rs) || is_traversal(&rs) || has_control_chars(&rs) {
            return Err(format!("read root not absolute/clean: {rs}"));
        }
        if names_secret_read_segment(&canonicalize_path(&rs)) {
            return Err(format!("read root names a secrets dir: {rs}"));
        }
        if is_broad_home_read_root(&rs) {
            return Err(format!("read root is a whole home / all-homes dir: {rs}"));
        }
    }
    for w in &p.write_roots {
        for r in &p.read_roots {
            if is_strict_ancestor(&path_str(w), &path_str(r)) {
                return Err(format!(
                    "write root {} is an ancestor of read root {}",
                    path_str(w),
                    path_str(r)
                ));
            }
        }
    }
    // Read-only carve-outs end up inside an SBPL string / a bwrap argv: absolute,
    // clean, no control characters.
    for ro in &p.read_only_subpaths {
        let rs = path_str(ro);
        if !is_absolute_path(&rs) || is_traversal(&rs) || has_control_chars(&rs) {
            return Err(format!("read-only path not absolute/clean: {rs}"));
        }
    }
    Ok(())
}

/// Render a policy path for a profile/bind. In the host flow the roots have
/// ALREADY been realpath-resolved by `resolve_policy`, so they are emitted
/// verbatim — deliberately NOT re-folded through `canonicalize_path`, because
/// folding a resolved `/private/etc` back to `/etc` would make a seatbelt subpath
/// stop matching the kernel's post-resolution access path.
fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

// ── macOS: sandbox-exec SBPL profile ─────────────────────────────────────────

/// Escape a path for an SBPL double-quoted string literal. Backslash first (so we
/// don't double-escape), then the quote — the complete terminator set for an SBPL
/// string. Control chars are already rejected in validation before generation.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn sbpl_quote(path: &str) -> String {
    format!("\"{}\"", path.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Build the SBPL profile. VALIDATES first (a generator must never emit an unsafe
/// profile) — an unsafe policy is an error, never a silently-permissive profile.
/// Mirror of TS `toSeatbeltProfile`.
#[cfg(any(target_os = "macos", test))]
pub fn to_seatbelt_profile(p: &SandboxPolicy) -> Result<String, String> {
    validate(p)?;
    let read: Vec<String> = p.read_roots.iter().map(|r| path_str(r)).collect();
    let write: Vec<String> = p.write_roots.iter().map(|w| path_str(w)).collect();
    let mut lines = vec![
        "(version 1)".to_string(),
        "(deny default)".to_string(),
        "(allow process-fork)".to_string(),
        "(allow process-exec)".to_string(),
        "(allow sysctl-read)".to_string(),
        "(allow signal (target self))".to_string(),
        // Root-dir traversal: exec + dyld resolve every path THROUGH `/`, so
        // without read on the root NODE itself even `/usr/bin/true` SIGABRTs at
        // launch (empirically verified: file-read-metadata is NOT enough; the
        // dynamic linker needs file-read* on `/`). `literal` (not `subpath`)
        // grants ONLY the `/` node — the entry needed to walk into the allowed
        // subpaths — never its subtree, so nothing outside the read roots leaks.
        "(allow file-read* (literal \"/\"))".to_string(),
    ];
    if !read.is_empty() {
        let subs: Vec<String> = read.iter().map(|r| format!("(subpath {})", sbpl_quote(r))).collect();
        lines.push(format!("(allow file-read* {})", subs.join(" ")));
    }
    if !write.is_empty() {
        let subs: Vec<String> = write.iter().map(|w| format!("(subpath {})", sbpl_quote(w))).collect();
        lines.push(format!("(allow file-write* {})", subs.join(" ")));
    }
    // Read-only carve-outs AFTER the write allow: in SBPL the last matching rule wins,
    // so this denies writes (create, modify, unlink) below each path even though it
    // sits inside a write root. Path-based, so a path that does not exist yet is
    // denied as well.
    if !p.read_only_subpaths.is_empty() {
        let subs: Vec<String> = p.read_only_subpaths.iter().map(|r| format!("(subpath {})", sbpl_quote(&path_str(r)))).collect();
        lines.push(format!("(deny file-write* {})", subs.join(" ")));
    }
    for root in &p.write_roots {
        if project_root(p, root) {
            lines.push(format!(
                r##"(deny file-write* (require-all (subpath {}) (regex #"{}")))"##,
                sbpl_quote(&path_str(root)), nested_control_pattern()
            ));
        }
    }
    // Network + socket creation are covered by (deny default); only opened on grant.
    if p.allow_network {
        lines.push("(allow network*)".to_string());
        lines.push("(allow system-socket)".to_string());
    }
    Ok(lines.join("\n") + "\n")
}

// ── Linux: bubblewrap argv ───────────────────────────────────────────────────

/// A minimal, secret-free env the child gets after --clearenv. HOME points at the
/// first write root (the project dir), never the real $HOME.
#[cfg(any(target_os = "linux", test))]
fn sandbox_env_args(p: &SandboxPolicy) -> Vec<String> {
    let home = p.write_roots.first().map(|w| path_str(w)).unwrap_or_else(|| "/tmp".to_string());
    vec![
        "--clearenv".to_string(),
        "--setenv".to_string(),
        "PATH".to_string(),
        "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin".to_string(),
        "--setenv".to_string(),
        "HOME".to_string(),
        home,
        "--setenv".to_string(),
        "TERM".to_string(),
        "xterm-256color".to_string(),
    ]
}

// A bind to an absent file cannot protect its future name. A project
// can always acquire new subprojects, so never mount it writable on Linux.
// For non-project roots retain writable state only when every exclusion
// exists. Mandatory binds below fail closed if a target then disappears.
#[cfg(any(target_os = "linux", test))]
fn linux_read_only(p: &SandboxPolicy, root: &Path) -> bool {
    p.write_roots.iter().any(|parent| {
        (root.starts_with(parent) || parent.starts_with(root))
            && (project_root(p, parent)
                || p.read_only_subpaths.iter().any(|ro| ro.starts_with(parent) && !ro.exists()))
    })
}

/// bwrap argv (array form → no shell, no injection). --unshare-pid (no sibling
/// /proc/<pid>/environ snoop), --unshare-ipc (no shm snoop), --unshare-net when
/// network is denied, --cap-drop ALL, minimal --dev/--proc, and --clearenv so
/// host secret env doesn't leak in. Read roots are ro-bound FIRST, then write
/// roots, so a rw project subdir overrides its ro parent. VALIDATES first. Mirror
/// of TS `toBubblewrapArgs`.
#[cfg(any(target_os = "linux", test))]
pub fn to_bubblewrap_args(p: &SandboxPolicy) -> Result<Vec<String>, String> {
    validate(p)?;
    let mut args: Vec<String> = [
        "--die-with-parent",
        "--new-session",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--cap-drop",
        "ALL",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    args.extend(sandbox_env_args(p));
    for r in &p.read_roots {
        let c = path_str(r);
        // Skip /dev: the minimal `--dev /dev` above already mounts a fresh, safe
        // devtmpfs (null/zero/full/random/urandom/tty). A `--ro-bind-try /dev /dev`
        // of the HOST /dev would REPLACE that minimal mount with the host's full
        // device tree, undoing the isolation. Deliberate divergence from the TS
        // generator: the TS is the reference MODEL, the Rust generator is the
        // ENFORCER and owns this host-only hardening.
        if canonicalize_path(&c) == "/dev" {
            continue;
        }
        args.push("--ro-bind-try".to_string());
        args.push(c.clone());
        args.push(c);
    }
    // Decide once per root. Rechecking after the writable bind could skip
    // a mandatory exclusion if its target disappeared in between.
    let protected: Vec<_> = p.write_roots.iter().filter(|w| linux_read_only(p, w)).collect();
    for w in &p.write_roots {
        let c = path_str(w);
        let flag = if protected.contains(&w) { "--ro-bind" } else { "--bind-try" };
        args.extend([flag.to_string(), c.clone(), c]);
    }
    for ro in &p.read_only_subpaths {
        if protected.iter().any(|w| ro.starts_with(w)) {
            continue;
        }
        let c = path_str(ro);
        args.extend(["--ro-bind".to_string(), c.clone(), c]);
    }
    if !p.allow_network {
        args.push("--unshare-net".to_string());
    }
    Ok(args)
}

// ── honest summary ───────────────────────────────────────────────────────────

/// One-line human summary for the audit line / approval modal. Spells out write
/// roots + any read root OUTSIDE the standard system set (the exfil source a
/// reviewer needs to see) + network state. No secrets. Mirror of TS
/// `describeSandbox`.
pub fn describe_sandbox(p: &SandboxPolicy) -> String {
    let roots = p.write_roots.iter();
    #[cfg(target_os = "linux")]
    let roots = roots.filter(|w| !linux_read_only(p, w));
    let write = roots.map(|w| path_str(w)).collect::<Vec<_>>();
    let write = if write.is_empty() { "(nothing)".to_string() } else { write.join(", ") };
    let sys: Vec<String> = SYSTEM_READ_ROOTS.iter().map(|r| canonicalize_path(r).to_lowercase()).collect();
    let extra: Vec<String> = p
        .read_roots
        .iter()
        .filter(|r| !sys.contains(&canonicalize_path(&path_str(r)).to_lowercase()))
        .map(|r| path_str(r))
        .collect();
    let reads = if extra.is_empty() {
        "system only".to_string()
    } else {
        format!("system + {}", extra.join(", "))
    };
    format!(
        "sandbox: write→{write}, read {reads}, network {}",
        if p.allow_network { "ON" } else { "OFF" }
    )
}

// ── host-only: realpath resolution (BR-003) + command wrapping ────────────────

/// Resolve a root that MUST exist (write roots, cwd): control-char reject → real
/// canonicalize (symlinks + firmlinks). Any failure is a hard error — write
/// authority is never granted to a path we can't pin to a real inode.
fn resolve_required(root: &Path) -> Result<PathBuf, String> {
    let raw = root.to_string_lossy();
    if has_control_chars(&raw) {
        return Err(format!("sandbox root has control characters: {raw}"));
    }
    let real = fs::canonicalize(root).map_err(|e| format!("cannot resolve sandbox root {raw}: {e}"))?;
    if has_control_chars(&real.to_string_lossy()) {
        return Err(format!("resolved sandbox root has control characters: {}", real.display()));
    }
    Ok(real)
}

/// Resolve a read root: a control char is still a hard error (an injection
/// attempt), but a path that simply does not resolve (missing/inaccessible) is
/// DROPPED (`Ok(None)`) rather than failing the policy — the default read set is
/// a superset and the generators tolerate absent reads (`--ro-bind-try` /
/// unmatched subpath). A symlink to an EXISTING secret still resolves to its real
/// target and is then caught by `validate`.
fn resolve_optional(root: &Path) -> Result<Option<PathBuf>, String> {
    let raw = root.to_string_lossy();
    if has_control_chars(&raw) {
        return Err(format!("sandbox root has control characters: {raw}"));
    }
    match fs::canonicalize(root) {
        Ok(real) => {
            if has_control_chars(&real.to_string_lossy()) {
                return Err(format!("resolved sandbox root has control characters: {}", real.display()));
            }
            Ok(Some(real))
        }
        Err(_) => Ok(None), // absent read root → simply not granted (not unsandboxed)
    }
}

/// BR-003 GATE. Realpath-resolve every root BEFORE validation/generation so the
/// checks see through symlinks and mount aliases to the real target. Write roots
/// (and cwd) fail closed if unresolvable; absent read roots are dropped. The
/// returned policy carries only real, canonical inode paths.
pub fn resolve_policy(p: &SandboxPolicy) -> Result<SandboxPolicy, String> {
    let write_roots = p
        .write_roots
        .iter()
        .map(|w| resolve_required(w))
        .collect::<Result<Vec<_>, _>>()?;
    let mut read_roots = Vec::with_capacity(p.read_roots.len());
    for r in &p.read_roots {
        if let Some(real) = resolve_optional(r)? {
            read_roots.push(real);
        }
    }
    // Anchor exclusions to the already resolved write root. A Linux ro-bind
    // must not grant read access through a link outside the approved workspace.
    let mut read_only_subpaths = Vec::new();
    for ro in &p.read_only_subpaths {
        let (relative, base) = p.write_roots.iter().zip(&write_roots)
            .filter_map(|(root, base)| ro.strip_prefix(root).ok().map(|rel| (rel, base)))
            .min_by_key(|(rel, _)| rel.components().count())
            .ok_or("read-only path outside write roots")?;
        if relative.as_os_str().is_empty() || has_control_chars(&path_str(ro)) ||
            relative.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
            return Err("invalid read-only path".into());
        }
        let mut literal = base.clone();
        for part in relative {
            literal.push(part);
            match fs::symlink_metadata(&literal) {
                Ok(meta) if meta.is_dir() => {}
                // A linked worktree has a .git pointer file instead of a
                // directory. Protect that file itself, never bind its children.
                Ok(meta) if meta.is_file() => break,
                Ok(_) => return Err("linked or special project control path".into()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    literal = base.join(relative);
                    break;
                }
                Err(_) => return Err("unreadable project control path".into()),
            }
        }
        if !read_only_subpaths.contains(&literal) {
            read_only_subpaths.push(literal);
        }
    }
    Ok(SandboxPolicy {
        read_roots,
        write_roots,
        allow_network: p.allow_network,
        read_only_subpaths,
    })
}

// The read-only settings probe must use the very same fixed candidates as
// launch. A regular file is not proof of execute permission or kernel support.
#[cfg(target_os = "macos")]
const LAUNCHERS: &[&str] = &["/usr/bin/sandbox-exec"];
#[cfg(target_os = "linux")]
const LAUNCHERS: &[&str] = &["/usr/bin/bwrap", "/usr/local/bin/bwrap"];
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
const LAUNCHERS: &[&str] = &[];

fn launcher() -> Option<&'static str> {
    LAUNCHERS.iter().copied().find(|p| Path::new(p).is_file())
}

fn launcher_status(os: &str, found: bool) -> &'static str {
    match (os, found) {
        ("macos", true) => "seatbelt",
        ("linux", true) => "bubblewrap",
        ("linux" | "macos", false) => "missing",
        _ => "unsupported",
    }
}

#[tauri::command]
pub fn sandbox_status(window: tauri::WebviewWindow) -> &'static str {
    if window.label() != super::MAIN_WINDOW_LABEL {
        return "unknown";
    }
    launcher_status(std::env::consts::OS, launcher().is_some())
}

#[test]
fn sandbox_status_never_claims_an_unsupported_launcher() {
    assert_eq!(launcher_status("macos", true), "seatbelt");
    assert_eq!(launcher_status("linux", true), "bubblewrap");
    for os in ["macos", "linux"] {
        assert_eq!(launcher_status(os, false), "missing");
    }
    for os in ["windows", "other"] {
        assert_eq!(launcher_status(os, true), "unsupported");
        assert_eq!(launcher_status(os, false), "unsupported");
    }
}

/// Wrap `argv` in the OS sandbox launcher for this platform: macOS
/// `[sandbox-exec, -p, <profile>, --, ...argv]`. Validates + builds the profile,
/// then requires the launcher to exist — FAIL CLOSED otherwise. The launcher
/// path is HARD-CODED to the SIP-protected `/usr/bin/sandbox-exec`, never
/// resolved via PATH: a PATH-first lookup would let a hijacked PATH shadow the
/// launcher with an attacker binary that "runs" the command with no sandbox.
#[cfg(target_os = "macos")]
pub fn wrap_command(argv: &[String], policy: &SandboxPolicy) -> Result<Vec<String>, String> {
    let profile = to_seatbelt_profile(policy)?;
    let exe = launcher().ok_or_else(|| "/usr/bin/sandbox-exec not found — refusing to run unsandboxed".to_string())?;
    let mut out = Vec::with_capacity(argv.len() + 4);
    out.push(exe.to_string());
    out.push("-p".to_string());
    out.push(profile);
    out.push("--".to_string());
    out.extend(argv.iter().cloned());
    Ok(out)
}

/// Linux `[bwrap, ...args, --, ...argv]`. Same fail-closed contract; the launcher
/// is looked up ONLY in fixed root-owned locations (`/usr/bin`, `/usr/local/bin`),
/// never via PATH, so a hijacked PATH can't substitute the sandbox launcher.
#[cfg(target_os = "linux")]
pub fn wrap_command(argv: &[String], policy: &SandboxPolicy) -> Result<Vec<String>, String> {
    let exe = launcher()
        .ok_or_else(|| "bwrap not found in /usr/bin or /usr/local/bin — refusing to run unsandboxed".to_string())?;
    let bwrap_args = to_bubblewrap_args(policy)?;
    let mut out = Vec::with_capacity(bwrap_args.len() + argv.len() + 2);
    out.push(exe.to_string());
    out.extend(bwrap_args);
    out.push("--".to_string());
    out.extend(argv.iter().cloned());
    Ok(out)
}

/// Unsupported platform (Windows: AppContainer / Job Object wrapping is a
/// documented follow-up) — FAIL CLOSED so the host refuses to spawn unsandboxed.
#[cfg(any(not(any(target_os = "macos", target_os = "linux")), test))]
pub const SANDBOX_UNSUPPORTED: &str =
    "OS sandbox not implemented on this platform — host must fail-closed (refuse to spawn unsandboxed)";

/// Platform decision as a pure function of the OS name (`std::env::consts::OS`
/// values) so the fail-closed table is testable on any CI runner.
/// Only macOS (Seatbelt) and Linux (bubblewrap) have a sandbox; EVERYTHING else
/// (windows, unknown) is `Unsupported` → shell/exec is refused.
#[cfg(any(not(any(target_os = "macos", target_os = "linux")), test))]
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum SandboxSupport {
    Seatbelt,
    Bubblewrap,
    Unsupported,
}

#[cfg(any(not(any(target_os = "macos", target_os = "linux")), test))]
pub fn sandbox_support(os: &str) -> SandboxSupport {
    match os {
        "macos" => SandboxSupport::Seatbelt,
        "linux" => SandboxSupport::Bubblewrap,
        _ => SandboxSupport::Unsupported,
    }
}

/// Fail-closed gate for an OS name: Err(SANDBOX_UNSUPPORTED) when no sandbox.
#[cfg(any(not(any(target_os = "macos", target_os = "linux")), test))]
pub fn require_sandbox_for(os: &str) -> Result<SandboxSupport, String> {
    match sandbox_support(os) {
        SandboxSupport::Unsupported => Err(SANDBOX_UNSUPPORTED.to_string()),
        s => Ok(s),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn wrap_command(_argv: &[String], _policy: &SandboxPolicy) -> Result<Vec<String>, String> {
    match require_sandbox_for(std::env::consts::OS) {
        Err(e) => Err(e),
        Ok(_) => Err(SANDBOX_UNSUPPORTED.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_support_table_windows_and_unknown_are_unsupported() {
        assert_eq!(sandbox_support("macos"), SandboxSupport::Seatbelt);
        assert_eq!(sandbox_support("linux"), SandboxSupport::Bubblewrap);
        assert_eq!(sandbox_support("windows"), SandboxSupport::Unsupported);
        assert_eq!(sandbox_support("freebsd"), SandboxSupport::Unsupported);
        assert_eq!(sandbox_support("Windows"), SandboxSupport::Unsupported);
        assert_eq!(sandbox_support("WINDOWS"), SandboxSupport::Unsupported);
        assert_eq!(sandbox_support(""), SandboxSupport::Unsupported);
    }

    #[cfg(windows)]
    #[test]
    fn windows_wrap_command_fails_closed() {
        let argv = vec!["cmd".to_string(), "/c".to_string(), "echo".to_string()];
        assert_eq!(
            wrap_command(&argv, &policy()),
            Err(SANDBOX_UNSUPPORTED.to_string())
        );
    }

    #[test]
    fn windows_shell_fails_closed_with_fixed_message() {
        for os in ["windows", "freebsd", "unknown"] {
            assert_eq!(require_sandbox_for(os), Err(SANDBOX_UNSUPPORTED.to_string()), "{os}");
        }
        assert!(SANDBOX_UNSUPPORTED.contains("fail-closed"));
        assert_eq!(require_sandbox_for("macos"), Ok(SandboxSupport::Seatbelt));
        assert_eq!(require_sandbox_for("linux"), Ok(SandboxSupport::Bubblewrap));
    }

    const CWD: &str = "/Users/me/project";

    /// A clean project policy (mirror of the TS test's `policy()` helper).
    fn policy() -> SandboxPolicy {
        SandboxPolicy {
            read_roots: vec![PathBuf::from("/usr"), PathBuf::from(CWD)],
            write_roots: vec![PathBuf::from(CWD)],
            allow_network: false,
            read_only_subpaths: vec![],
        }
    }

    #[cfg_attr(windows, allow(dead_code))] // BRA-544: used only by the macOS/Linux paths
    fn unique_tmpdir() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let c = COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut p = std::env::temp_dir();
        p.push(format!("braavolabs-sandbox-{n}-{c}"));
        fs::create_dir_all(&p).unwrap();
        p
    }

    // ── default_policy — least privilege (mirror TS) ──

    #[cfg(unix)]
    #[test]
    fn workspace_controls_refuse_linked_targets() {
        let root = std::env::temp_dir().join(format!("braavo-controls-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let path = root.join("package.json");
        std::os::unix::fs::symlink(root.join("missing"), &path).unwrap();
        assert!(resolve_policy(&default_policy(&root)).is_err());
        fs::remove_file(path).unwrap();
        let pointer = root.join(".git");
        fs::write(&pointer, "gitdir: synthetic").unwrap();
        let policy = resolve_policy(&default_policy(&root)).unwrap();
        let real = fs::canonicalize(&pointer).unwrap();
        assert!(policy.read_only_subpaths.contains(&real));
        assert!(!policy.read_only_subpaths.contains(&real.join("hooks")));
        let mut outside = default_policy(&root);
        outside.read_only_subpaths.push(root.join("../outside"));
        assert!(resolve_policy(&outside).is_err());
        fs::remove_file(pointer).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn workspace_controls_cannot_become_write_roots() {
        for dir in [".GiT/hooks", ".github/workflows", ".circleci", "package.json"] {
            assert!(validate(&default_policy(&Path::new(CWD).join(dir))).is_err(), "{dir}");
        }
        assert!(validate(&default_policy(&Path::new(CWD).join("src"))).is_ok());
    }

    #[test]
    fn default_policy_is_least_privilege() {
        let cwd = PathBuf::from(CWD);
        let p = default_policy(&cwd);
        assert_eq!(p.write_roots, vec![cwd.clone()]);
        assert!(!p.allow_network);
        assert!(p.read_roots.contains(&cwd));
        for sys in SYSTEM_READ_ROOTS {
            assert!(p.read_roots.iter().any(|r| r == Path::new(sys)), "reads {sys}");
        }
        for leaky in ["/private", "/var", "/tmp", "/Users/me", "/Users"] {
            assert!(!p.read_roots.iter().any(|r| r == Path::new(leaky)), "must not read {leaky}");
        }
        assert!(validate(&p).is_ok());
    }

    // ── is_safe_write_root — allowlist-shaped (mirror TS adversarial B) ──

    #[test]
    fn safe_write_root_accepts_real_project_subtrees() {
        for ok in ["/Users/me/project", "/home/x/proj", "/tmp/scratch/build", "/Users/me/a/b"] {
            assert!(is_safe_write_root(ok), "{ok}");
        }
    }

    #[test]
    fn safe_write_root_rejects_home_roots() {
        for bad in ["/Users", "/home", "/Users/me", "/home/x"] {
            assert!(!is_safe_write_root(bad), "{bad}");
        }
    }

    #[test]
    fn safe_write_root_rejects_windows_home_and_system() {
        for bad in ["C:/Users", "C:/Users/me", "C:\\Users\\me", "C:/Windows/System32"] {
            assert!(!is_safe_write_root(bad), "{bad}");
        }
        assert!(is_safe_write_root("C:/Users/me/project"));
    }

    #[test]
    fn safe_write_root_rejects_system_trees_at_any_depth() {
        for bad in ["/usr/local/bin", "/Library/LaunchAgents", "/etc/cron.d", "/opt", "/var/root"] {
            assert!(!is_safe_write_root(bad), "{bad}");
        }
    }

    #[test]
    fn safe_write_root_rejects_private_aliases_and_double_slash() {
        assert!(!is_safe_write_root("/private/etc"));
        assert!(!is_safe_write_root("//etc"));
        assert!(!is_safe_write_root("/private/var"));
    }

    #[test]
    fn safe_write_root_rejects_shallow_relative_traversal_control() {
        for bad in ["/", "/opt", "rel/dir", "/a/../b"] {
            assert!(!is_safe_write_root(bad), "{bad}");
        }
        assert!(!is_safe_write_root("/Users/me/pr\0oj"));
    }

    // ── validate (mirror TS) ──

    #[test]
    fn validate_accepts_clean_policy() {
        assert!(validate(&policy()).is_ok());
    }

    #[test]
    fn validate_rejects_unsafe_write_root_with_honest_reason() {
        let p = SandboxPolicy { write_roots: vec![PathBuf::from("/Users/me")], ..policy() };
        let err = validate(&p).unwrap_err();
        assert!(err.contains("unsafe write root"), "{err}");
    }

    #[test]
    fn validate_rejects_read_root_naming_a_secrets_dir() {
        for secret in [
            "/Users/me/.ssh",
            "/home/x/.aws",
            "/Users/me/.config",
            "/Users/me/.netrc",
            "/Users/me/.git-credentials",
            "/Users/me/.npmrc",
            "/Users/me/Library/Keychains",
            "/Users/me/Library/Application Support/Google/Cookies",
        ] {
            let p = SandboxPolicy {
                read_roots: vec![PathBuf::from("/usr"), PathBuf::from(secret)],
                ..policy()
            };
            assert!(validate(&p).is_err(), "{secret}");
        }
    }

    #[test]
    fn validate_rejects_whole_home_read_root() {
        for home in ["/Users", "/home", "/Users/me", "C:/Users/me"] {
            let p = SandboxPolicy {
                read_roots: vec![PathBuf::from("/usr"), PathBuf::from(home)],
                ..policy()
            };
            let err = validate(&p).unwrap_err();
            assert!(err.contains("whole home"), "{home}: {err}");
        }
        // A deeper home subdir (not the whole home, not under the write root) is fine.
        let ok = SandboxPolicy {
            read_roots: vec![PathBuf::from("/usr"), PathBuf::from("/Users/me/shared-docs")],
            ..policy()
        };
        assert!(validate(&ok).is_ok());
    }

    #[test]
    fn validate_rejects_nonabsolute_traversal_control_read_root() {
        for bad in ["usr", "/a/../etc", "/u\n(x)"] {
            let p = SandboxPolicy { read_roots: vec![PathBuf::from(bad)], ..policy() };
            assert!(validate(&p).is_err(), "{bad}");
        }
    }

    #[test]
    fn validate_rejects_write_root_that_is_ancestor_of_read_root() {
        let p = SandboxPolicy {
            write_roots: vec![PathBuf::from("/Users/me/proj")],
            read_roots: vec![PathBuf::from("/Users/me/proj/vendor")],
            allow_network: false,
            read_only_subpaths: vec![],
        };
        let err = validate(&p).unwrap_err();
        assert!(err.contains("ancestor"), "{err}");
        // Equal write+read root (the default cwd case) is fine — not a STRICT ancestor.
        assert!(validate(&policy()).is_ok());
    }

    // ── seatbelt (macOS SBPL) — mirror TS ──

    #[test]
    fn seatbelt_denies_default_allows_subpaths_omits_network_when_off() {
        let prof = to_seatbelt_profile(&policy()).unwrap();
        assert!(prof.contains("(deny default)"));
        // Root-dir traversal grant (P2-1) — without it every spawned child SIGABRTs.
        assert!(prof.contains("(allow file-read* (literal \"/\"))"));
        assert!(prof.contains(&format!(
            "(allow file-read* (subpath \"/usr\") (subpath \"{CWD}\"))"
        )));
        assert!(prof.contains(&format!("(allow file-write* (subpath \"{CWD}\"))")));
        assert!(!prof.contains("(allow network*)"));
        assert!(!prof.contains("(allow system-socket)"));
    }

    #[test]
    fn seatbelt_grants_network_only_when_allowed() {
        let p = SandboxPolicy { allow_network: true, ..policy() };
        let prof = to_seatbelt_profile(&p).unwrap();
        assert!(prof.contains("(allow network*)"));
        assert!(prof.contains("(allow system-socket)"));
    }

    #[test]
    fn seatbelt_errors_rather_than_emit_unsafe_profile() {
        let p = SandboxPolicy { write_roots: vec![PathBuf::from("/etc")], ..policy() };
        assert!(to_seatbelt_profile(&p).is_err());
        let p2 = SandboxPolicy { write_roots: vec![PathBuf::from("/Users/me")], ..policy() };
        assert!(to_seatbelt_profile(&p2).is_err());
    }

    #[test]
    fn seatbelt_escapes_injection_path() {
        let evil = "/Users/me/pr\")(allow default)(\"";
        let p = SandboxPolicy {
            write_roots: vec![PathBuf::from(evil)],
            read_roots: vec![PathBuf::from("/usr")],
            allow_network: false,
            read_only_subpaths: vec![],
        };
        let prof = to_seatbelt_profile(&p).unwrap();
        assert!(prof.contains("\\\""), "embedded quote must be escaped");
        assert!(!prof.contains("\n(allow default)"), "must NOT become a top-level directive");
        assert_eq!(sbpl_quote("a\"b\\c"), "\"a\\\"b\\\\c\"");
    }

    // ── bubblewrap (Linux) — mirror TS ──

    #[test]
    fn bubblewrap_unshares_clears_env_binds_reads_and_writes() {
        let args = to_bubblewrap_args(&policy()).unwrap();
        for flag in ["--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--clearenv"] {
            assert!(args.iter().any(|a| a == flag), "{flag}");
        }
        assert!(args.windows(2).any(|w| w == ["--cap-drop", "ALL"]));
        assert!(args.windows(3).any(|w| w == ["--setenv", "HOME", CWD]));
        assert!(args.windows(3).any(|w| w == ["--ro-bind-try", "/usr", "/usr"]));
        assert!(args.windows(3).any(|w| w == ["--bind-try", CWD, CWD]));
    }

    #[test]
    fn bubblewrap_omits_unshare_net_when_network_allowed() {
        let p = SandboxPolicy { allow_network: true, ..policy() };
        assert!(!to_bubblewrap_args(&p).unwrap().contains(&"--unshare-net".to_string()));
    }

    #[test]
    fn bubblewrap_errors_on_unsafe_policy() {
        let p = SandboxPolicy { write_roots: vec![PathBuf::from("/usr/local/bin")], ..policy() };
        assert!(to_bubblewrap_args(&p).is_err());
    }

    #[test]
    fn bubblewrap_skips_dev_read_root_to_preserve_minimal_dev() {
        let p = SandboxPolicy {
            read_roots: vec![PathBuf::from("/usr"), PathBuf::from("/dev")],
            write_roots: vec![PathBuf::from(CWD)],
            allow_network: false,
            read_only_subpaths: vec![],
        };
        let args = to_bubblewrap_args(&p).unwrap();
        // The minimal --dev mount survives, but the host /dev is NOT ro-bound over it.
        assert!(args.windows(2).any(|w| w == ["--dev", "/dev"]));
        assert!(args.windows(3).any(|w| w == ["--ro-bind-try", "/usr", "/usr"]));
        assert!(
            !args.windows(3).any(|w| w == ["--ro-bind-try", "/dev", "/dev"]),
            "host /dev must not override the minimal --dev"
        );
    }

    #[test]
    fn bubblewrap_is_argv_form_never_shell_split() {
        let evil = "/Users/me/x; rm -rf ~";
        let p = SandboxPolicy {
            write_roots: vec![PathBuf::from(evil)],
            read_roots: vec![],
            allow_network: false,
            read_only_subpaths: vec![],
        };
        let args = to_bubblewrap_args(&p).unwrap();
        // Appears verbatim as discrete argv elements (setenv HOME + the bind pair),
        // never word-split into `rm`,`-rf`,`~`.
        assert_eq!(args.iter().filter(|a| a.as_str() == evil).count(), 3);
        assert!(!args.contains(&"rm".to_string()));
    }

    // ── describe_sandbox — honest (mirror TS) ──

    #[test]
    fn describe_spells_out_writes_nonsystem_reads_and_network() {
        assert_eq!(
            describe_sandbox(&policy()),
            format!("sandbox: write→{CWD}, read system + {CWD}, network OFF")
        );
        let sys_only = SandboxPolicy {
            read_roots: SYSTEM_READ_ROOTS.iter().map(PathBuf::from).collect(),
            write_roots: vec![PathBuf::from(CWD)],
            allow_network: true,
            read_only_subpaths: vec![],
        };
        assert_eq!(
            describe_sandbox(&sys_only),
            format!("sandbox: write→{CWD}, read system only, network ON")
        );
    }

    #[test]
    fn describe_does_not_hide_a_nonsystem_read_behind_a_count() {
        let p = SandboxPolicy {
            read_roots: vec![PathBuf::from("/usr"), PathBuf::from("/Users/me/secrets-cache")],
            write_roots: vec![PathBuf::from(CWD)],
            allow_network: false,
            read_only_subpaths: vec![],
        };
        assert!(describe_sandbox(&p).contains("/Users/me/secrets-cache"));
    }

    // ── host-only: resolve_policy realpath (BR-003) ──

    #[cfg(unix)]
    #[test]
    fn resolve_policy_follows_symlink_so_validate_flags_the_secret_target() {
        use std::os::unix::fs::symlink;
        let base = unique_tmpdir();
        // A real directory whose name makes it a secrets dir.
        let secret = base.join("home").join(".ssh");
        fs::create_dir_all(&secret).unwrap();
        // An innocent-looking symlinked write root that actually points at it.
        let link = base.join("project-link");
        symlink(&secret, &link).unwrap();
        let proj = base.join("proj");
        fs::create_dir_all(&proj).unwrap();

        let p = SandboxPolicy {
            read_roots: vec![proj.clone()],
            write_roots: vec![link.clone()],
            allow_network: false,
            read_only_subpaths: vec![],
        };
        let resolved = resolve_policy(&p).expect("roots exist → resolves");
        // The symlink was followed to its REAL target (BR-003) — the string-only
        // TS check could never have seen through it.
        assert_eq!(resolved.write_roots[0], fs::canonicalize(&secret).unwrap());
        // And validation on the RESOLVED path rejects the secret target.
        assert!(validate(&resolved).is_err(), "resolved secret write root must be rejected");
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_policy_fails_closed_on_unresolvable_write_root() {
        let base = unique_tmpdir();
        let p = SandboxPolicy {
            read_roots: vec![],
            write_roots: vec![base.join("does-not-exist")],
            allow_network: false,
            read_only_subpaths: vec![],
        };
        assert!(resolve_policy(&p).is_err(), "an unresolvable write root must fail closed");
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_policy_drops_absent_read_root_keeps_present() {
        let base = unique_tmpdir();
        let present = base.join("present");
        fs::create_dir_all(&present).unwrap();
        let p = SandboxPolicy {
            read_roots: vec![present.clone(), base.join("absent")],
            write_roots: vec![present.clone()],
            allow_network: false,
            read_only_subpaths: vec![],
        };
        let resolved = resolve_policy(&p).expect("present roots resolve");
        assert_eq!(resolved.read_roots, vec![fs::canonicalize(&present).unwrap()]);
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_policy_rejects_control_char_root() {
        let p = SandboxPolicy {
            read_roots: vec![],
            write_roots: vec![PathBuf::from("/tmp/pr\noj")],
            allow_network: false,
            read_only_subpaths: vec![],
        };
        assert!(resolve_policy(&p).is_err());
    }

    // ── host-only: wrap_command ──

    #[cfg(target_os = "macos")]
    #[test]
    fn wrap_command_macos_wraps_argv_in_sandbox_exec() {
        let argv = vec!["echo".to_string(), "hi".to_string()];
        let wrapped = wrap_command(&argv, &policy()).expect("sandbox-exec present on macOS");
        assert!(wrapped[0].contains("sandbox-exec"), "first element is the sandbox-exec binary");
        assert!(wrapped.contains(&"-p".to_string()));
        assert!(wrapped.contains(&"--".to_string()));
        // The user's argv survives verbatim after the `--` separator.
        let sep = wrapped.iter().position(|a| a == "--").unwrap();
        assert_eq!(&wrapped[sep + 1..], &["echo".to_string(), "hi".to_string()]);
        // The profile string is the -p argument and denies by default.
        let p = wrapped.iter().position(|a| a == "-p").unwrap();
        assert!(wrapped[p + 1].contains("(deny default)"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn wrap_command_macos_fails_closed_on_unsafe_policy() {
        let bad = SandboxPolicy { write_roots: vec![PathBuf::from("/etc")], ..policy() };
        assert!(wrap_command(&["ls".to_string()], &bad).is_err());
    }

    // ── BRA-090: read-only carve-outs inside a write root ──

    fn policy_with_ro() -> SandboxPolicy {
        SandboxPolicy {
            read_only_subpaths: vec![PathBuf::from("/Users/me/project/.git/hooks"), PathBuf::from("/Users/me/project/.git/config")],
            ..policy()
        }
    }

    #[test]
    fn seatbelt_denies_writes_to_carve_outs_after_the_write_allow() {
        let prof = to_seatbelt_profile(&policy_with_ro()).unwrap();
        let allow = prof.find("(allow file-write*").expect("write allow");
        let deny = prof.find("(deny file-write*").expect("carve-out deny");
        assert!(deny > allow, "the deny must come AFTER the allow (SBPL: last matching rule wins)");
        assert!(prof.contains("(subpath \"/Users/me/project/.git/hooks\")"));
        assert!(prof.contains("(subpath \"/Users/me/project/.git/config\")"));
        // no carve-outs → no deny line at all (profile unchanged for every other caller)
        assert!(!to_seatbelt_profile(&policy()).unwrap().contains("(deny file-write*"));
    }

    #[test]
    fn bubblewrap_never_grants_an_unprotected_parent_or_nested_override() {
        for mut p in [default_policy(Path::new(CWD)), policy_with_ro()] {
            p.write_roots.push(Path::new(CWD).join("packages/new"));
            let args = to_bubblewrap_args(&p).unwrap();
            assert!(!args.iter().any(|a| a == "--bind-try" || a == "--bind"));
            assert!(args.windows(3).any(|w| w == ["--ro-bind", CWD, CWD]));
        }
    }

    #[cfg(unix)]
    #[test]
    fn bubblewrap_keeps_separate_state_writable_only_with_mandatory_binds() {
        #[cfg(target_os = "macos")]
        let root = home_test_dir();
        #[cfg(not(target_os = "macos"))]
        let root = unique_tmpdir();
        let project = root.join("project");
        let state = root.join("state");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&state).unwrap();
        let control = state.join("settings.json");
        let mut p = default_policy(&project);
        p.write_roots.push(state.clone());
        p.read_only_subpaths.push(control.clone());
        let args = to_bubblewrap_args(&p).unwrap();
        assert!(!args.iter().any(|a| a == "--bind-try"));
        assert!(!control.exists());
        fs::write(&control, "test").unwrap();
        let args = to_bubblewrap_args(&p).unwrap();
        let rw = args.windows(3).position(|w| w == ["--bind-try", &path_str(&state), &path_str(&state)]).unwrap();
        let ro = args.windows(3).position(|w| w == ["--ro-bind", &path_str(&control), &path_str(&control)]).unwrap();
        assert!(ro > rw);
        assert!(args.windows(3).any(|w| w == ["--ro-bind", &path_str(&project), &path_str(&project)]));
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn nested_controls_cover_future_projects_without_blocking_source() {
        use std::process::Command;
        if !Path::new("/usr/bin/sandbox-exec").is_file() { return; }
        let cwd = home_test_dir();
        let policy = resolve_policy(&default_policy(&cwd)).unwrap();
        let nested = cwd.join("packages/a.b (test)/src");
        fs::create_dir_all(nested.join(".git/hooks")).unwrap();
        fs::write(nested.join("package.json"), "original").unwrap();
        let touch = |name: &str| {
            let args = wrap_command(&["/usr/bin/touch".into(), name.into()], &policy).unwrap();
            Command::new(&args[0]).args(&args[1..]).current_dir(&nested).status().unwrap().success()
        };
        for name in ["file.rs", "package.json.example", ".git/index", ".github-backup"] {
            assert!(touch(name), "{name}");
        }
        for name in PROJECT_CONTROLS.iter().copied().chain([".GiTHub", ".git/config", ".git/hooks/new"]) {
            assert!(!touch(name), "{name}");
        }
        let script = "mkdir future && touch future/normal && ! touch future/package.json";
        let args = wrap_command(&["/bin/sh".into(), "-c".into(), script.into()], &policy).unwrap();
        assert!(Command::new(&args[0]).args(&args[1..]).current_dir(&nested).status().unwrap().success());
        assert!(nested.join("future/normal").is_file());
        assert!(!nested.join("future/package.json").exists());
        fs::remove_dir_all(cwd).unwrap();
    }

    #[test]
    fn carve_outs_must_be_absolute_and_clean() {
        for bad in ["relative/.git", "/Users/me/project/../.git", "/Users/me/pro\nject/.git"] {
            let p = SandboxPolicy { read_only_subpaths: vec![PathBuf::from(bad)], ..policy() };
            assert!(validate(&p).is_err(), "{bad:?} must be refused");
            assert!(to_seatbelt_profile(&p).is_err());
        }
    }

    // cwd under $HOME: resolve_policy validates, and a /var/folders temp dir is (correctly) refused as a write root.
    #[cfg(target_os = "macos")]
    #[test]
    fn resolve_policy_keeps_a_carve_out_that_does_not_exist_yet() {
        // `git init` inside a session creates `.git`: the deny must already cover the path.
        let cwd = home_test_dir();
        let real = fs::canonicalize(&cwd).unwrap();
        let p = SandboxPolicy { read_only_subpaths: vec![cwd.join(".git").join("hooks")], ..default_policy(&cwd) };
        let r = resolve_policy(&p).expect("home-anchored write root resolves");
        assert!(r.read_only_subpaths.contains(&real.join(".git").join("hooks")),
            "a not-yet-existing carve-out is kept under its resolved parent: {:?}", r.read_only_subpaths);
        let _ = fs::remove_dir_all(&cwd);
    }

    #[cfg(all(unix, target_os = "macos"))]
    #[test]
    fn carve_out_below_a_symlinked_write_root_is_resolved_even_when_git_does_not_exist() {
        let real_dir = home_test_dir();
        let link = real_dir.parent().unwrap().join(format!("braavo-link-{}", std::process::id()));
        let _ = fs::remove_file(&link);
        std::os::unix::fs::symlink(&real_dir, &link).unwrap();
        let p = SandboxPolicy { read_only_subpaths: vec![link.join(".git").join("hooks")], ..default_policy(&link) };
        let r = resolve_policy(&p).expect("symlinked home-anchored write root resolves");
        let want = fs::canonicalize(&real_dir).unwrap().join(".git").join("hooks");
        assert!(r.read_only_subpaths.contains(&want), "denied spelling starts from the real directory: {:?}", r.read_only_subpaths);
        let _ = fs::remove_file(&link);
        let _ = fs::remove_dir_all(&real_dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_real_spawn_carve_out_is_read_only_but_the_rest_of_the_write_root_is_not() {
        use std::process::Command;
        if !Path::new("/usr/bin/sandbox-exec").is_file() {
            return;
        }
        let cwd = home_test_dir();
        fs::create_dir_all(cwd.join(".git/hooks")).unwrap();
        fs::write(cwd.join(".git/config"), "[core]\n").unwrap();
        let pol = SandboxPolicy {
            read_only_subpaths: vec![cwd.join(".git/hooks"), cwd.join(".git/config"), cwd.join(".git/future")],
            ..default_policy(&cwd)
        };
        let resolved = resolve_policy(&pol).expect("resolves");
        let touch = |path: &Path| -> bool {
            let w = wrap_command(&["/usr/bin/touch".to_string(), path.to_string_lossy().into_owned()], &resolved).unwrap();
            Command::new(&w[0]).args(&w[1..]).current_dir(&cwd).status().unwrap().success()
        };
        // ordinary writes inside the write root, including the rest of `.git` (so the CLI can still commit), stay allowed
        assert!(touch(&cwd.join("work.txt")), "plain file in cwd");
        assert!(touch(&cwd.join(".git/index")), "git index stays writable");
        // the carve-outs are not writable: existing file, new file in an existing dir, and a path that does not exist yet
        assert!(!touch(&cwd.join(".git/hooks/pre-commit")), "no hook may be planted");
        assert!(!cwd.join(".git/hooks/pre-commit").exists());
        let before = fs::read_to_string(cwd.join(".git/config")).unwrap();
        let w = wrap_command(&["/bin/sh".to_string(), "-c".to_string(), format!("echo '[core]\nfsmonitor=evil' >> '{}'", cwd.join(".git/config").display())], &resolved).unwrap();
        let st = Command::new(&w[0]).args(&w[1..]).current_dir(&cwd).status().unwrap();
        assert!(!st.success(), "appending to .git/config is denied");
        assert_eq!(fs::read_to_string(cwd.join(".git/config")).unwrap(), before, ".git/config is unchanged");
        let mk = wrap_command(&["/bin/mkdir".to_string(), cwd.join(".git/future").to_string_lossy().into_owned()], &resolved).unwrap();
        assert!(!Command::new(&mk[0]).args(&mk[1..]).current_dir(&cwd).status().unwrap().success(), "a not-yet-existing carve-out is denied as well");
        assert!(!cwd.join(".git/future").exists());
        let _ = fs::remove_dir_all(&cwd);
    }

    // ── macOS REAL-SPAWN regression (P2-1): the generated profile must let a
    //    child actually launch, and must actually confine writes to cwd. Gated to
    //    macOS + skipped when sandbox-exec is absent, so a Linux CI never runs it.
    //    cwd lives UNDER $HOME (a /var/folders temp dir is — correctly — rejected
    //    as a write root by validate, mirror-consistent), created + cleaned here.

    #[cfg(target_os = "macos")]
    fn home_test_dir() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};
        static NEXT_DIR: AtomicU64 = AtomicU64::new(0);
        let home = std::env::var("HOME").expect("HOME is set on macOS");
        let n = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        // SystemTime can repeat across parallel tests on macOS. A process-local
        // sequence prevents one test from deleting another test's write root.
        let id = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = PathBuf::from(home).join(format!("braavo-test-{n}-{}-{id}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_real_spawn_true_exits_zero_under_generated_profile() {
        use std::process::Command;
        if !Path::new("/usr/bin/sandbox-exec").is_file() {
            return; // no launcher (unexpected on macOS) → skip rather than fail
        }
        let cwd = home_test_dir();
        let resolved = resolve_policy(&default_policy(&cwd)).expect("cwd resolves");
        let wrapped = wrap_command(&["/usr/bin/true".to_string()], &resolved).expect("wraps");
        let status = Command::new(&wrapped[0])
            .args(&wrapped[1..])
            .current_dir(&cwd)
            .status()
            .expect("spawn sandbox-exec");
        assert!(
            status.success(),
            "a sandboxed /usr/bin/true must exit 0 — root-dir traversal must be granted"
        );
        let _ = fs::remove_dir_all(&cwd);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_sandbox_allows_write_in_cwd_but_denies_outside() {
        use std::process::Command;
        if !Path::new("/usr/bin/sandbox-exec").is_file() {
            return;
        }
        let cwd = home_test_dir();
        let resolved = resolve_policy(&default_policy(&cwd)).expect("cwd resolves");

        // Write INSIDE cwd → allowed (cwd is the sole write root).
        let inside = cwd.join("probe.txt");
        let w_in = wrap_command(
            &["/usr/bin/touch".to_string(), inside.to_string_lossy().into_owned()],
            &resolved,
        )
        .unwrap();
        let ok = Command::new(&w_in[0]).args(&w_in[1..]).current_dir(&cwd).status().unwrap();
        assert!(ok.success(), "touch inside cwd must succeed");
        assert!(inside.is_file(), "the file must actually exist inside cwd");

        // Write OUTSIDE cwd (its parent $HOME, not a write root) → denied.
        let outside = cwd
            .parent()
            .unwrap()
            .join(format!("braavo-outside-{}.txt", std::process::id()));
        let _ = fs::remove_file(&outside);
        let w_out = wrap_command(
            &["/usr/bin/touch".to_string(), outside.to_string_lossy().into_owned()],
            &resolved,
        )
        .unwrap();
        let denied = Command::new(&w_out[0]).args(&w_out[1..]).current_dir(&cwd).status().unwrap();
        assert!(!denied.success(), "touch outside cwd must be denied by the sandbox");
        assert!(!outside.is_file(), "the outside file must NOT have been created");

        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&cwd);
    }
}
