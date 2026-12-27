//! BIL-04: which app may be started for a trial, and the isolated process itself.
//!
//! The app is agent-authored code, so it starts under `sandbox-exec` with a profile it cannot leave,
//! an environment that holds nothing of the user's, private folders that go away with it, and its own
//! identity for the macOS permissions: without that a child of Braavolabs would use the Screen
//! Recording and Accessibility grants of Braavolabs itself.

use super::pulse::Pulse;
use std::ffi::{CStr, CString};
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

/// Only apps below this folder of the user's home.
pub const FOLDER: &str = "Developer";
const PREFIX: &str = "braavo-trial-";
const LANGS: &[&str] = &["en_US.UTF-8", "tr_TR.UTF-8", "C.UTF-8", "en_US", "C"];

/// Why a trial app is refused (static text for the gate and the audit).
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Refusal {
    NotAbsolute,
    NotAnApp,
    OutsideFolder,
    Hidden,
    Symlink,
    Missing,
    BadBundleId,
    Unreadable,
    Blocked(&'static str),
}

impl Refusal {
    pub fn text(self) -> &'static str {
        match self {
            Refusal::NotAbsolute => "the trial app path must be absolute",
            Refusal::NotAnApp => "the trial target must be a .app bundle",
            Refusal::OutsideFolder => "the trial app must be inside the Developer folder of your home folder",
            Refusal::Hidden => "hidden folders cannot hold a trial app",
            Refusal::Symlink => "a symbolic link cannot be a trial app",
            Refusal::Missing => "the trial app does not exist",
            Refusal::BadBundleId => "the trial app has no valid bundle id",
            Refusal::Unreadable => "the name or place of the trial app cannot be shown in full",
            Refusal::Blocked(r) => r,
        }
    }
}

/// A validated trial target. Only `check_app` makes one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrialApp {
    path: PathBuf,
    bundle_id: String,
    name: String,
    executable: String,
}

impl TrialApp {
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn bundle_id(&self) -> &str {
        &self.bundle_id
    }
    pub fn name(&self) -> &str {
        &self.name
    }
    pub fn executable(&self) -> &str {
        &self.executable
    }
}

/// Pure path rules (no file access): absolute, a `.app`, inside `home`/Developer, no `..`, no hidden component.
pub fn check_path(app: &Path, home: &Path) -> Result<(), Refusal> {
    if !app.is_absolute() {
        return Err(Refusal::NotAbsolute);
    }
    // A home of "/" or "/Users" would make "inside home" meaningless.
    if !home.is_absolute() || home.components().count() < 3 || app.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err(Refusal::OutsideFolder);
    }
    if app.extension().and_then(|e| e.to_str()) != Some("app") {
        return Err(Refusal::NotAnApp);
    }
    let mut parts = app.strip_prefix(home).map_err(|_| Refusal::OutsideFolder)?.components().map(|c| c.as_os_str().to_str());
    // APFS is case-insensitive by default, so compare without case. At least one more component: the app.
    if !parts.next().flatten().is_some_and(|first| first.eq_ignore_ascii_case(FOLDER)) {
        return Err(Refusal::OutsideFolder);
    }
    let mut inside = 0;
    for part in parts {
        inside += 1;
        if part.map_or(true, |n| n.starts_with('.')) {
            return Err(Refusal::Hidden);
        }
    }
    if inside == 0 { Err(Refusal::OutsideFolder) } else { Ok(()) }
}

/// Bundle id and executable come from Info.plist; the rules here are pure so tests need no bundle.
pub fn check_identity(bundle_id: &str, name: &str, executable: &str) -> Result<(), Refusal> {
    if !crate::computer::is_bundle_id(bundle_id) || executable.is_empty() || executable.contains('/') || executable.starts_with('.') || executable.len() > 200 {
        return Err(Refusal::BadBundleId);
    }
    match crate::computer::blocked_reason(Some(bundle_id), Some(name)) {
        Some(r) => Err(Refusal::Blocked(r)),
        None => Ok(()),
    }
}

/// Validate the bundle on disk: no symlink on the way to the executable, an Info.plist with a bundle
/// id and executable, and nothing in the question that the user could not read. `home` is a real path.
pub fn check_app(app: &Path, home: &Path) -> Result<TrialApp, Refusal> {
    check_path(app, home)?;
    if !no_symlinks(app, home)?.is_dir() {
        return Err(Refusal::NotAnApp);
    }
    let plist = app.join("Contents/Info.plist");
    no_symlinks(&plist, home)?;
    let id = plutil(&plist, "CFBundleIdentifier").ok_or(Refusal::BadBundleId)?;
    let executable = plutil(&plist, "CFBundleExecutable").ok_or(Refusal::BadBundleId)?;
    let name = plutil(&plist, "CFBundleName").or_else(|| app.file_stem()?.to_str().map(String::from)).ok_or(Refusal::Unreadable)?;
    check_identity(&id, &name, &executable)?;
    if !app.to_str().is_some_and(crate::shown_whole) || !crate::shown_whole(&name) || !crate::shown_whole(&executable) {
        return Err(Refusal::Unreadable);
    }
    if !no_symlinks(&app.join("Contents/MacOS").join(&executable), home)?.is_file() {
        return Err(Refusal::NotAnApp);
    }
    Ok(TrialApp { path: app.to_path_buf(), bundle_id: id, name, executable })
}

/// No component of `path` below `home` (and `path` itself) is a symbolic link; a missing component is `Missing`.
fn no_symlinks(path: &Path, home: &Path) -> Result<std::fs::Metadata, Refusal> {
    let mut at = home.to_path_buf();
    let mut last = Err(Refusal::OutsideFolder);
    for c in path.strip_prefix(home).map_err(|_| Refusal::OutsideFolder)?.components() {
        at.push(c);
        let m = std::fs::symlink_metadata(&at).map_err(|_| Refusal::Missing)?;
        if m.file_type().is_symlink() {
            return Err(Refusal::Symlink);
        }
        last = Ok(m);
    }
    last
}

/// How long a small program of macOS may take here.
const TOOL: Duration = Duration::from_secs(10);

fn plutil(plist: &Path, key: &str) -> Option<String> {
    let out = Command::new("/usr/bin/plutil").args(["-extract", key, "raw", "-o", "-"]).arg(plist).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    // One value of a plist fits into the pipe, so nobody has to read while it runs.
    let (status, mut child) = crate::computer_step::ended(out, TOOL)?;
    let mut s = String::new();
    child.stdout.take()?.take(4096).read_to_string(&mut s).ok()?;
    let s = s.trim();
    (status.success() && !s.is_empty() && s.len() <= 200).then(|| s.to_string())
}

pub fn random_name() -> Result<String, String> {
    let mut b = [0u8; 16];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut b).map_err(|_| "no random numbers")?;
    Ok(crate::computer_dispatch::hex(&b))
}

/// The user's own temporary and cache folders of macOS. An app gets them from the system, not from
/// `TMPDIR`, so a trial gets a private folder inside each (`DIRHELPER_USER_DIR_SUFFIX`).
fn user_dirs() -> Vec<PathBuf> {
    [libc::_CS_DARWIN_USER_TEMP_DIR, libc::_CS_DARWIN_USER_CACHE_DIR].into_iter().filter_map(|name| {
        let mut buf = [0u8; 1024];
        // SAFETY: the buffer and its length belong together; the result is checked before it is read.
        let n = unsafe { libc::confstr(name, buf.as_mut_ptr().cast(), buf.len()) };
        if n == 0 || n > buf.len() { return None; }
        std::fs::canonicalize(CStr::from_bytes_until_nul(&buf).ok()?.to_str().ok()?).ok()
    }).collect()
}

/// The private folders of one run (0700), removed on drop.
struct Private {
    name: String,
    dirs: Vec<PathBuf>,
}

impl Private {
    fn create(base: &Path) -> Result<Self, String> {
        let make = |dir: &Path| std::fs::DirBuilder::new().mode(0o700).create(dir).map_err(|e| format!("private folder: {e}"));
        std::fs::create_dir_all(base).map_err(|e| format!("private folder: {e}"))?;
        let base = std::fs::canonicalize(base).map_err(|e| format!("private folder: {e}"))?;
        let users = user_dirs();
        if users.len() != 2 { return Err("no temporary folder".into()); }
        let mut out = Private { name: format!("{PREFIX}{}", random_name()?), dirs: vec![] };
        for parent in std::iter::once(base).chain(users) {
            let dir = parent.join(&out.name);
            make(&dir)?;
            out.dirs.push(dir);
        }
        make(&out.home())?;
        Ok(out)
    }
    fn home(&self) -> PathBuf {
        self.dirs[0].join("home")
    }
    /// Nothing is inherited: no tokens, no tools on the `PATH`, not the real `HOME`.
    fn env(&self, lang: Option<&str>) -> Vec<(&'static str, String)> {
        let home = self.home().to_string_lossy().into_owned();
        let mut env = vec![("HOME", home.clone()), ("CFFIXED_USER_HOME", home), ("TMPDIR", format!("{}/", self.dirs[1].to_string_lossy())),
            ("DIRHELPER_USER_DIR_SUFFIX", self.name.clone()), ("PATH", "/usr/bin:/bin".into())];
        if let Some(l) = lang.filter(|l| LANGS.contains(l)) { env.push(("LANG", l.into())); }
        env
    }
}

impl Drop for Private {
    fn drop(&mut self) {
        for dir in &self.dirs { let _ = std::fs::remove_dir_all(dir); }
    }
}

/// Folders of runs that Braavolabs could not clean up itself (it was killed). At app start.
pub fn sweep(base: &Path) {
    sweep_in(base);
    for parent in user_dirs() { sweep_in(&parent); }
}

fn sweep_in(parent: &Path) {
    for e in std::fs::read_dir(parent).into_iter().flatten().flatten() {
        let ours = e.file_name().to_str().and_then(|n| n.strip_prefix(PREFIX)).is_some_and(|n| n.len() == 32 && n.bytes().all(|b| b.is_ascii_hexdigit()));
        if ours { let _ = std::fs::remove_dir_all(e.path()); }
    }
}

/// What the app cannot do. In this language the last matching rule wins, and a rule for one operation
/// (`file-read-data`) beats one for its family (`file-read*`), so the exceptions name both.
fn profile(app: &Path, home: &Path, private: &[PathBuf], network: bool) -> String {
    let subs = |paths: &mut dyn Iterator<Item = &Path>| paths.map(|p| format!("(subpath {})", crate::sandbox::sbpl_quote(&p.to_string_lossy()))).collect::<Vec<_>>().join(" ");
    let user = ["/Users", "/Volumes", "/Network", "/private/tmp", "/private/var/tmp", "/private/var/folders"].map(Path::new);
    let mut lines = vec![
        "(version 1)".to_string(),
        "(allow default)".into(),
        // It starts no other program, opens nothing through the system and steers no other app.
        "(deny process-fork)".into(),
        "(deny lsopen)".into(),
        "(deny appleevent-send)".into(),
        "(deny job-creation)".into(),
        // Every other process of the user is out of its reach, Braavolabs too: no signal, no priority, no
        // look at arguments, environment or open files. The kernel answers for the app itself all the same.
        "(deny signal)".into(),
        "(allow signal (target self))".into(),
        "(deny system-sched)".into(),
        "(deny process-info*)".into(),
        "(allow process-info* (target self))".into(),
        "(deny mach-task* mach-priv-task-port)".into(),
        "(allow mach-task* (target self))".into(),
        "(deny sysctl-read (sysctl-name-prefix \"kern.proc\"))".into(),
        // The service that tells Apple's own programs the same (pgrep), and one of them can take the app's place.
        "(deny mach-lookup (global-name \"com.apple.sysmond\"))".into(),
        // Clipboard, keychain, and the user's own settings, which a system service would write to the real home.
        "(deny mach-lookup (global-name \"com.apple.pasteboard.1\") (global-name \"com.apple.SecurityServer\") (global-name \"com.apple.securityd.xpc\") (global-name \"com.apple.secd\") (global-name \"com.apple.cfprefsd.daemon\") (global-name \"com.apple.cfprefsd.agent\"))".into(),
        // Helpers that macOS starts for an app do not inherit this profile: a web view or a background
        // download would reach the network, and a helper inside the bundle would have no limits at all.
        "(deny mach-lookup (xpc-service-name-regex #\"\"))".into(),
        "(deny mach-lookup (global-name \"com.apple.nsurlsessiond\"))".into(),
        "(deny user-preference-read)".into(),
        "(deny user-preference-write)".into(),
        "(allow user-preference-read (preference-domain \"kCFPreferencesAnyApplication\"))".into(),
        // The names of files stay visible, what is in them does not.
        format!("(deny file-read-data {})", subs(&mut user.into_iter().chain([home]))),
        "(deny file-write*)".into(),
        "(allow file-write* (literal \"/dev/null\") (literal \"/dev/dtracehelper\"))".into(),
        format!("(allow file-read* file-read-data {})", subs(&mut std::iter::once(app))),
        format!("(allow file-read* file-read-data file-write* {})", subs(&mut private.iter().map(PathBuf::as_path))),
    ];
    // A local socket is no network: behind one can be a service that acts for the user (Docker, an ssh
    // agent). Open are its own, and with the network the one through which macOS looks up names. One rule
    // for each: two paths in one rule would both have to match.
    lines.push("(deny network* (remote unix-socket))".into());
    if network {
        lines.push("(allow network-outbound (remote unix-socket (path-literal \"/private/var/run/mDNSResponder\")))".into());
        for dir in private { lines.push(format!("(allow network* (remote unix-socket {}))", subs(&mut std::iter::once(dir.as_path())))); }
    } else {
        lines.push("(deny network*)".into());
    }
    lines.join("\n")
}

// macOS has it since 10.15; the version of the crate `libc` in use does not name it.
unsafe extern "C" {
    fn posix_spawn_file_actions_addchdir_np(actions: *mut libc::posix_spawn_file_actions_t, path: *const libc::c_char) -> libc::c_int;
}

/// This macOS knows every rule of the profile. If not, `sandbox-exec` starts nothing, which would look
/// like an app that closed by itself.
fn accepted(profile: &str) -> Result<(), String> {
    let tried = crate::computer_step::ran(Command::new("/usr/bin/sandbox-exec").args(["-p", profile, "--", "/usr/bin/true"]).stdout(Stdio::null()).stderr(Stdio::null()), TOOL);
    if tried.is_some_and(|s| s.success()) { Ok(()) } else { Err("this macOS does not accept the protection of the trial; the app was not started".into()) }
}

/// Start `argv` in its own process group with exactly `env`, no open files of ours, `/dev/null` for
/// the three streams, and as its own responsible process for the macOS permissions.
fn spawn(argv: &[CString], env: &[CString], cwd: &CStr) -> Result<i32, String> {
    type Disclaim = unsafe extern "C" fn(*mut libc::posix_spawnattr_t, libc::c_int) -> libc::c_int;
    // SAFETY: a plain symbol lookup.
    let symbol = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"responsibility_spawnattrs_setdisclaim".as_ptr()) };
    if symbol.is_null() {
        return Err("this macOS cannot start the app without the permissions of Braavolabs".into());
    }
    let list = |v: &[CString]| v.iter().map(|s| s.as_ptr().cast_mut()).chain([std::ptr::null_mut()]).collect::<Vec<_>>();
    let (args, vars) = (list(argv), list(env));
    let flags = libc::POSIX_SPAWN_SETPGROUP | libc::POSIX_SPAWN_CLOEXEC_DEFAULT | libc::POSIX_SPAWN_SETSIGDEF | libc::POSIX_SPAWN_SETSIGMASK;
    let mut pid = 0;
    // SAFETY: the attributes and actions are initialised first and destroyed on every way out; all
    // strings and both lists live until the call is over; the symbol has this signature since macOS 10.14.
    let code = unsafe {
        let disclaim: Disclaim = std::mem::transmute(symbol);
        let (mut attr, mut files) = (std::mem::zeroed(), std::mem::zeroed());
        let (mut all, mut none) = (std::mem::zeroed(), std::mem::zeroed());
        libc::sigfillset(&mut all);
        libc::sigemptyset(&mut none);
        libc::posix_spawnattr_init(&mut attr);
        libc::posix_spawn_file_actions_init(&mut files);
        let mut steps = vec![
            libc::posix_spawnattr_setflags(&mut attr, flags as libc::c_short),
            libc::posix_spawnattr_setpgroup(&mut attr, 0),
            libc::posix_spawnattr_setsigdefault(&mut attr, &all),
            libc::posix_spawnattr_setsigmask(&mut attr, &none),
            disclaim(&mut attr, 1),
            posix_spawn_file_actions_addchdir_np(&mut files, cwd.as_ptr()),
        ];
        for fd in 0..3 { steps.push(libc::posix_spawn_file_actions_addopen(&mut files, fd, c"/dev/null".as_ptr(), libc::O_RDWR, 0)); }
        let code = steps.into_iter().find(|c| *c != 0).unwrap_or_else(|| libc::posix_spawn(&mut pid, args[0], &files, &attr, args.as_ptr(), vars.as_ptr()));
        libc::posix_spawnattr_destroy(&mut attr);
        libc::posix_spawn_file_actions_destroy(&mut files);
        code
    };
    if code == 0 { Ok(pid) } else { Err(format!("launch failed: {}", std::io::Error::from_raw_os_error(code))) }
}

/// The process ended by itself. It stays a zombie, so its id and its group cannot go to another process.
/// macOS also names one that is only paused (`CLD_STOPPED`) here, although it was not asked for that.
fn exited(pid: i32) -> bool {
    const ENDED: [libc::c_int; 3] = [1, 2, 3]; // CLD_EXITED, CLD_KILLED, CLD_DUMPED of sys/signal.h; `libc` does not name them
    // SAFETY: `info` is plain data the call fills in.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) != 0 || (info.si_pid != 0 && ENDED.contains(&info.si_code))
    }
}

fn kill(pid: i32) {
    // SAFETY: our own child, not collected before this, so both ids are still its own.
    unsafe {
        libc::killpg(pid, libc::SIGKILL);
        libc::kill(pid, libc::SIGKILL);
        let mut status = 0;
        while libc::waitpid(pid, &mut status, 0) == -1 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {}
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum End {
    Stopped,
    TimeOver,
    SessionOver,
    Closed,
    /// The main thread of Braavolabs hung, and with it every way to stop the app.
    Frozen,
}

impl End {
    pub fn word(self) -> &'static str {
        match self {
            End::Stopped => "stopped",
            End::TimeOver => "time",
            End::SessionOver => "session",
            End::Closed => "closed",
            End::Frozen => "frozen",
        }
    }
}

pub struct Launch {
    /// The user's real home, as a real path.
    pub home: PathBuf,
    /// Where the private folder is made.
    pub base: PathBuf,
    pub network: bool,
    pub limit: Duration,
    /// Whether a stop could still reach native.
    pub pulse: Pulse,
}

/// Every text field that has the focus asks the password helper of macOS for suggestions. The profile
/// denies that helper, because it leads to saved passwords, and AppKit then asks again without end and
/// uses a whole processor. This ends the asking; the helper stays denied.
const QUIET: [&str; 2] = ["-NSAutoFillHeuristicsEnabled", "NO"];

/// Start the app and watch it from one thread, which alone owns the process and its folders. `began`
/// runs before this returns, `over` once the process and the folders are gone; neither runs when the
/// start failed. The bundle is checked again right before the start (narrows, but cannot close, the
/// window between check and use; see the doc).
pub fn launch(app: &TrialApp, mut how: Launch, stop: Arc<AtomicBool>, wanted: impl Fn() -> bool + Send + 'static, began: impl FnOnce(i32) + Send + 'static, over: impl FnOnce(End) + Send + 'static) -> Result<(), String> {
    let app = app.clone();
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new().name("app-trial".into()).spawn(move || {
        let start = || -> Result<(i32, Private), String> {
            if check_app(&app.path, &how.home).as_ref() != Ok(&app) { return Err("the trial app changed since it was checked".into()); }
            let private = Private::create(&how.base)?;
            let rules = profile(&app.path, &how.home, &private.dirs, how.network);
            accepted(&rules)?;
            let c = |bytes: &[u8]| CString::new(bytes).map_err(|_| "launch failed: bad path".to_string());
            let exe = app.path.join("Contents/MacOS").join(&app.executable);
            let argv = [c(b"/usr/bin/sandbox-exec")?, c(b"-p")?, c(rules.as_bytes())?, c(b"--")?, c(exe.as_os_str().as_bytes())?, c(QUIET[0].as_bytes())?, c(QUIET[1].as_bytes())?];
            let env = private.env(std::env::var("LANG").ok().as_deref()).into_iter().map(|(k, v)| c(format!("{k}={v}").as_bytes())).collect::<Result<Vec<_>, _>>()?;
            // The checks above can take long. What was stopped meanwhile does not start.
            if stop.load(SeqCst) || !wanted() { return Err("stopped before the start".into()); }
            Ok((spawn(&argv, &env, &c(private.home().as_os_str().as_bytes())?)?, private))
        };
        let (pid, private) = match start() {
            Ok(started) => started,
            Err(e) => { let _ = tx.send(Err(e)); return; }
        };
        // Also counts while the Mac sleeps.
        let until = crate::computer_dispatch::Deadline::after(Instant::now(), crate::computer_dispatch::wall_ms(), how.limit.as_millis() as u64);
        began(pid);
        let _ = tx.send(Ok(()));
        // Without this macOS slows the looks down as soon as Braavolabs is out of sight.
        let awake = objc2_foundation::NSProcessInfo::processInfo().beginActivityWithOptions_reason(
            objc2_foundation::NSActivityOptions::UserInitiatedAllowingIdleSystemSleep, objc2_foundation::ns_string!("app trial"));
        let end = loop {
            if stop.load(SeqCst) { break End::Stopped; }
            if until.passed() { break End::TimeOver; }
            if exited(pid) { break End::Closed; }
            if !wanted() { break End::SessionOver; }
            if how.pulse.lost(Instant::now()) { break End::Frozen; }
            std::thread::sleep(Duration::from_millis(100));
        };
        // SAFETY: the token came from the call above and is given back once.
        unsafe { objc2_foundation::NSProcessInfo::processInfo().endActivity(&awake) };
        // From here on its number is offered to nobody: once it is collected, macOS may give it to another process.
        stop.store(true, SeqCst);
        kill(pid);
        drop(private);
        over(end);
    }).map_err(|e| format!("launch failed: {e}"))?;
    rx.recv().map_err(|_| "launch failed".to_string())?
}

#[cfg(test)]
pub(crate) mod tests;
