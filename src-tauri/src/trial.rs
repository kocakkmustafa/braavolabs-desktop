//! BRA-457 (BIL-04): scope of the macOS app trial: the agent tests the app it is building.
//!
//! This is the permission and isolation boundary only. It does not drive the app: clicks,
//! typing and screenshots of the trial app stay on the governed `computer_*` path (BIL-02),
//! where every effect needs its one-use permit. What this module decides:
//!
//! - **Which app may be launched.** Only a `.app` bundle the user named for the trial, inside
//!   the user's home (never `/System`, `/Applications`, `/Library`, `~/Library`, a hidden or
//!   symlinked path), whose bundle id is not a never-controllable app, a browser, a finance or
//!   identity app, or Braavolabs itself. Launch is one app, never a shell, never a script.
//! - **What it can reach.** The trial process starts with an empty environment (no tokens, no
//!   `PATH` tools, no inherited `HOME`) and a private `HOME`/`TMPDIR` directory that is removed
//!   when the run ends. The agent supplies no arguments and no environment.
//! - **How long.** One run at a time, at most `TRIAL_MAX_SECS`; it is terminated at the end.
//!
//! macOS has no network sandbox for an unsigned child without entitlements, so network and
//! the user's other files are NOT isolated by this module; the device stage lists that gap.
//! The launch itself is not wired to a command yet: it must go through `EffectPermit`, whose
//! verifier is not installed (BIL-02 gap), so nothing here is reachable from the webview.
#![allow(dead_code)]

use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

pub const TRIAL_MAX_SECS: u64 = 10 * 60;
const ENV_ALLOWED_LANG: &[&str] = &["en_US.UTF-8", "tr_TR.UTF-8", "C.UTF-8", "en_US", "C"];

/// Why a trial app is refused (static text for the gate and the audit).
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Refusal {
    NotAbsolute,
    NotAnApp,
    OutsideHome,
    Protected,
    Hidden,
    Symlink,
    Missing,
    BadBundleId,
    Blocked(&'static str),
    Busy,
    Expired,
}

impl Refusal {
    pub fn text(self) -> &'static str {
        match self {
            Refusal::NotAbsolute => "the trial app path must be absolute",
            Refusal::NotAnApp => "the trial target must be a .app bundle",
            Refusal::OutsideHome => "the trial app must be inside your home folder",
            Refusal::Protected => "system, shared and Library locations cannot hold a trial app",
            Refusal::Hidden => "hidden folders cannot hold a trial app",
            Refusal::Symlink => "a symbolic link cannot be a trial app",
            Refusal::Missing => "the trial app does not exist",
            Refusal::BadBundleId => "the trial app has no valid bundle id",
            Refusal::Blocked(r) => r,
            Refusal::Busy => "a trial app is already running",
            Refusal::Expired => "the trial run time is over",
        }
    }
}

/// A validated trial target. Only `check_app` makes one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrialApp {
    app_path: PathBuf,
    bundle_id: String,
    executable: String,
}

impl TrialApp {
    pub fn bundle_id(&self) -> &str {
        &self.bundle_id
    }
}

/// Pure path rules (no file access): absolute, a `.app`, inside `home`, no `..`, no hidden or
/// protected component. `home` is the user's home directory.
pub fn check_path(app: &Path, home: &Path) -> Result<(), Refusal> {
    if !app.is_absolute() {
        return Err(Refusal::NotAbsolute);
    }
    // A home of "/" or "/Users" would make "inside home" meaningless.
    if !home.is_absolute() || home.components().count() < 3 {
        return Err(Refusal::OutsideHome);
    }
    if app.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return Err(Refusal::OutsideHome);
    }
    if app.extension().and_then(|e| e.to_str()) != Some("app") {
        return Err(Refusal::NotAnApp);
    }
    let rel = app.strip_prefix(home).map_err(|_| Refusal::OutsideHome)?;
    let mut parts = rel.components().filter_map(|c| match c {
        Component::Normal(s) => s.to_str(),
        _ => None,
    });
    let first = parts.next().ok_or(Refusal::OutsideHome)?;
    // APFS is case-insensitive by default, so compare without case.
    if ["library", "applications", "public"].iter().any(|p| first.eq_ignore_ascii_case(p)) {
        return Err(Refusal::Protected);
    }
    if rel.components().any(|c| matches!(c, Component::Normal(s) if s.to_str().map_or(true, |n| n.starts_with('.')))) {
        return Err(Refusal::Hidden);
    }
    Ok(())
}

/// Bundle id and executable are read by the host (Info.plist) and passed in; the rules here
/// are pure so tests need no bundle.
pub fn check_identity(bundle_id: &str, name: Option<&str>, executable: &str) -> Result<(), Refusal> {
    if !crate::computer::is_bundle_id(bundle_id) {
        return Err(Refusal::BadBundleId);
    }
    if executable.is_empty() || executable.contains('/') || executable.starts_with('.') || executable.len() > 200 {
        return Err(Refusal::BadBundleId);
    }
    if let Some(r) = crate::computer::blocked_reason(Some(bundle_id), name) {
        return Err(Refusal::Blocked(r));
    }
    Ok(())
}

/// The scrubbed environment of the trial process: nothing inherited. Only a private `HOME`
/// and `TMPDIR` inside `private`, a minimal `PATH`, and an allowed `LANG`.
pub fn isolated_env(private: &Path, lang: Option<&str>) -> Vec<(String, String)> {
    let home = private.join("home");
    let tmp = private.join("tmp");
    let mut env = vec![
        ("HOME".to_string(), home.to_string_lossy().into_owned()),
        ("CFFIXED_USER_HOME".to_string(), home.to_string_lossy().into_owned()),
        ("TMPDIR".to_string(), format!("{}/", tmp.to_string_lossy())),
        ("PATH".to_string(), "/usr/bin:/bin".to_string()),
    ];
    if let Some(l) = lang.filter(|l| ENV_ALLOWED_LANG.contains(l)) {
        env.push(("LANG".to_string(), l.to_string()));
    }
    env
}

/// One run at a time. A run holds the slot until it is really over (`end`), even past its
/// time limit: an expired but still-live process never frees the slot.
pub struct TrialState {
    started: Option<Instant>,
}

impl TrialState {
    pub fn new() -> Self {
        TrialState { started: None }
    }
    pub fn begin(&mut self, now: Instant) -> Result<(), Refusal> {
        if self.started.is_some() {
            return Err(Refusal::Busy);
        }
        self.started = Some(now);
        Ok(())
    }
    pub fn live(&self, now: Instant) -> Result<(), Refusal> {
        match self.started {
            Some(s) if now.duration_since(s) < Duration::from_secs(TRIAL_MAX_SECS) => Ok(()),
            _ => Err(Refusal::Expired),
        }
    }
    pub fn end(&mut self) {
        self.started = None;
    }
}

impl Default for TrialState {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(unix)]
pub mod host {
    use super::*;
    use std::os::unix::fs::DirBuilderExt;
    use std::process::{Child, Command, Stdio};

    /// Validate the bundle on disk: no symlinks anywhere on the bundle path, an Info.plist
    /// with a bundle id and executable, and the executable inside `Contents/MacOS`.
    pub fn check_app(app: &Path, home: &Path) -> Result<TrialApp, Refusal> {
        check_path(app, home)?;
        let meta = std::fs::symlink_metadata(app).map_err(|_| Refusal::Missing)?;
        if meta.file_type().is_symlink() {
            return Err(Refusal::Symlink);
        }
        if !meta.is_dir() {
            return Err(Refusal::NotAnApp);
        }
        no_symlinks(app, home)?;
        no_symlinks(&app.join("Contents"), home)?;
        no_symlinks(&app.join("Contents/MacOS"), home)?;
        let plist = app.join("Contents/Info.plist");
        let id = plutil(&plist, "CFBundleIdentifier").ok_or(Refusal::BadBundleId)?;
        let exe = plutil(&plist, "CFBundleExecutable").ok_or(Refusal::BadBundleId)?;
        let name = plutil(&plist, "CFBundleName");
        check_identity(&id, name.as_deref(), &exe)?;
        let exe_path = app.join("Contents/MacOS").join(&exe);
        no_symlinks(&exe_path, home)?;
        let em = std::fs::symlink_metadata(&exe_path).map_err(|_| Refusal::Missing)?;
        if !em.is_file() {
            return Err(Refusal::Symlink);
        }
        Ok(TrialApp { app_path: app.to_path_buf(), bundle_id: id, executable: exe })
    }

    /// No component of `path` below `home` (and `path` itself) is a symbolic link; a missing
    /// component is `Missing`.
    fn no_symlinks(path: &Path, home: &Path) -> Result<(), Refusal> {
        let rel = path.strip_prefix(home).map_err(|_| Refusal::OutsideHome)?;
        let mut cur = home.to_path_buf();
        for c in rel.components() {
            cur.push(c);
            let m = std::fs::symlink_metadata(&cur).map_err(|_| Refusal::Missing)?;
            if m.file_type().is_symlink() {
                return Err(Refusal::Symlink);
            }
        }
        Ok(())
    }

    fn plutil(plist: &Path, key: &str) -> Option<String> {
        let out = Command::new("/usr/bin/plutil").args(["-extract", key, "raw", "-o", "-"]).arg(plist).stdin(Stdio::null()).output().ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8(out.stdout).ok()?;
        let s = s.trim();
        (!s.is_empty() && s.len() <= 200).then(|| s.to_string())
    }

    /// A private run directory (0700, removed on drop) holding the trial's `home` and `tmp`.
    pub struct PrivateRun {
        dir: PathBuf,
    }

    impl PrivateRun {
        pub fn create_in(base: &Path) -> std::io::Result<Self> {
            let mut b = [0u8; 16];
            use std::io::Read;
            std::fs::File::open("/dev/urandom")?.read_exact(&mut b)?;
            let name: String = b.iter().map(|x| format!("{x:02x}")).collect();
            let dir = base.join(format!("braavo-trial-{name}"));
            std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
            let run = PrivateRun { dir };
            for d in ["home", "tmp"] {
                std::fs::DirBuilder::new().mode(0o700).create(run.dir.join(d))?;
            }
            Ok(run)
        }
        pub fn path(&self) -> &Path {
            &self.dir
        }
    }

    impl Drop for PrivateRun {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// A running trial app, alone in its own process group. Dropping it kills the whole group,
    /// removes the private dir and frees the slot. A watchdog kills the group at the time limit.
    pub struct TrialRun {
        child: Child,
        _private: PrivateRun,
        state: std::sync::Arc<std::sync::Mutex<TrialState>>,
        done: std::sync::Arc<std::sync::atomic::AtomicBool>,
        pub pid: u32,
    }

    fn kill_group(pid: u32) {
        // SAFETY: plain signal to the group this run created (pgid == pid via process_group(0)).
        unsafe {
            libc::killpg(pid as i32, libc::SIGKILL);
        }
    }

    /// Spawn the validated app's own executable with an empty environment plus the isolated
    /// one. No arguments, stdin closed, output discarded. The bundle is checked again right
    /// before the spawn (narrows, but cannot close, the check-to-use window; see the doc).
    pub fn spawn(app: &TrialApp, home: &Path, base: &Path, lang: Option<&str>, state: &std::sync::Arc<std::sync::Mutex<TrialState>>) -> Result<TrialRun, String> {
        use std::os::unix::process::CommandExt;
        let again = check_app(&app.app_path, home).map_err(|r| r.text().to_string())?;
        if again != *app {
            return Err("the trial app changed since it was checked".into());
        }
        state.lock().map_err(|_| "trial state poisoned".to_string())?.begin(Instant::now()).map_err(|r| r.text().to_string())?;
        let free = |e: String| {
            if let Ok(mut s) = state.lock() {
                s.end();
            }
            e
        };
        let private = PrivateRun::create_in(base).map_err(|e| free(format!("private run dir: {e}")))?;
        let exe = app.app_path.join("Contents/MacOS").join(&app.executable);
        let mut cmd = Command::new(exe);
        cmd.env_clear().stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).current_dir(private.path().join("home")).process_group(0);
        for (k, v) in isolated_env(private.path(), lang) {
            cmd.env(k, v);
        }
        let child = cmd.spawn().map_err(|e| free(format!("launch failed: {e}")))?;
        let pid = child.id();
        let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (flag, st) = (done.clone(), state.clone());
        std::thread::spawn(move || {
            let end = Instant::now() + Duration::from_secs(TRIAL_MAX_SECS);
            while !flag.load(std::sync::atomic::Ordering::SeqCst) {
                if Instant::now() >= end {
                    kill_group(pid);
                    return;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            drop(st);
        });
        Ok(TrialRun { child, _private: private, state: state.clone(), done, pid })
    }

    impl TrialRun {
        pub fn running(&mut self) -> bool {
            matches!(self.child.try_wait(), Ok(None))
        }
        pub fn terminate(&mut self) {
            kill_group(self.pid);
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.done.store(true, std::sync::atomic::Ordering::SeqCst);
            if let Ok(mut s) = self.state.lock() {
                s.end();
            }
        }
    }

    impl Drop for TrialRun {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> PathBuf {
        PathBuf::from("/Users/dev")
    }

    #[test]
    #[cfg(unix)]
    fn path_rules() {
        let p = |s: &str| check_path(Path::new(s), &home());
        assert_eq!(p("/Users/dev/Developer/Demo/build/Demo.app"), Ok(()));
        assert_eq!(p("Demo.app"), Err(Refusal::NotAbsolute));
        assert_eq!(p("/Users/dev/Developer/Demo"), Err(Refusal::NotAnApp));
        assert_eq!(p("/Applications/Safari.app"), Err(Refusal::OutsideHome));
        assert_eq!(p("/System/Applications/Notes.app"), Err(Refusal::OutsideHome));
        assert_eq!(p("/Users/dev/Applications/Demo.app"), Err(Refusal::Protected));
        assert_eq!(p("/Users/dev/Library/Demo.app"), Err(Refusal::Protected));
        assert_eq!(p("/Users/dev/library/Demo.app"), Err(Refusal::Protected));
        assert_eq!(p("/Users/dev/APPLICATIONS/Demo.app"), Err(Refusal::Protected));
        assert_eq!(check_path(Path::new("/System/Applications/Notes.app"), Path::new("/")), Err(Refusal::OutsideHome));
        assert_eq!(p("/Users/dev/Public/Demo.app"), Err(Refusal::Protected));
        assert_eq!(p("/Users/dev/.hidden/Demo.app"), Err(Refusal::Hidden));
        assert_eq!(p("/Users/dev/x/.Demo.app"), Err(Refusal::Hidden));
        assert_eq!(p("/Users/dev/x/../../other/Demo.app"), Err(Refusal::OutsideHome));
        assert_eq!(p("/Users/devil/Demo.app"), Err(Refusal::OutsideHome));
        assert_eq!(p("/Users/dev/Demo.app"), Ok(()));
    }

    #[test]
    fn identity_rules() {
        assert_eq!(check_identity("com.acme.demo", Some("Demo"), "Demo"), Ok(()));
        assert!(matches!(check_identity("com.apple.Safari", None, "Safari"), Err(Refusal::Blocked(_))));
        assert!(matches!(check_identity("com.braavolabs.desktop", None, "x"), Err(Refusal::Blocked(_))));
        assert!(matches!(check_identity("com.acme.mybank", Some("My Bank"), "x"), Err(Refusal::Blocked(_))));
        assert!(matches!(check_identity("com.apple.Terminal", None, "x"), Err(Refusal::Blocked(_))));
        assert_eq!(check_identity("nodot", None, "x"), Err(Refusal::BadBundleId));
        assert_eq!(check_identity("com.acme.demo", None, "../evil"), Err(Refusal::BadBundleId));
        assert_eq!(check_identity("com.acme.demo", None, ""), Err(Refusal::BadBundleId));
    }

    #[test]
    #[cfg(unix)]
    fn environment_is_scrubbed_and_private() {
        let env = isolated_env(Path::new("/tmp/braavo-trial-x"), Some("en_US.UTF-8"));
        let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, ["HOME", "CFFIXED_USER_HOME", "TMPDIR", "PATH", "LANG"]);
        assert!(env.iter().find(|(k, _)| k == "HOME").unwrap().1.starts_with("/tmp/braavo-trial-x/"));
        assert!(isolated_env(Path::new("/p"), Some("evil; rm")).iter().all(|(k, _)| k != "LANG"));
    }

    #[test]
    fn one_run_at_a_time_and_bounded() {
        let mut s = TrialState::new();
        let t0 = Instant::now();
        assert_eq!(s.live(t0), Err(Refusal::Expired));
        s.begin(t0).unwrap();
        assert_eq!(s.begin(t0), Err(Refusal::Busy));
        assert_eq!(s.begin(t0 + Duration::from_secs(TRIAL_MAX_SECS + 5)), Err(Refusal::Busy));
        assert_eq!(s.live(t0), Ok(()));
        assert_eq!(s.live(t0 + Duration::from_secs(TRIAL_MAX_SECS)), Err(Refusal::Expired));
        s.end();
        assert_eq!(s.live(t0), Err(Refusal::Expired));
        assert!(s.begin(t0).is_ok());
    }

    #[cfg(unix)]
    mod host_tests {
        use super::super::host::*;
        use super::super::*;
        use std::os::unix::fs::PermissionsExt;

        fn make_app(root: &Path, name: &str, id: &str, script: &str) -> PathBuf {
            let app = root.join(format!("{name}.app"));
            std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
            let plist = format!("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>{id}</string><key>CFBundleExecutable</key><string>{name}</string><key>CFBundleName</key><string>{name}</string></dict></plist>");
            std::fs::write(app.join("Contents/Info.plist"), plist).unwrap();
            let exe = app.join("Contents/MacOS").join(name);
            std::fs::write(&exe, script).unwrap();
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
            app
        }

        #[test]
        #[cfg(target_os = "macos")]
        fn a_real_bundle_launches_isolated_and_is_removed() {
            let root = tempfile::tempdir().unwrap();
            let home = std::fs::canonicalize(root.path()).unwrap();
            let out = home.join("out.txt");
            let script = format!("#!/bin/sh\n/usr/bin/env > '{}'\necho \"$HOME\" >> '{}'\nsleep 30\n", out.display(), out.display());
            let app = make_app(&home, "Demo", "com.acme.demo", &script);
            let ta = check_app(&app, &home).unwrap();
            assert_eq!(ta.bundle_id(), "com.acme.demo");
            let state = std::sync::Arc::new(std::sync::Mutex::new(TrialState::new()));
            let mut run = spawn(&ta, &home, &home, Some("en_US.UTF-8"), &state).unwrap();
            assert!(spawn(&ta, &home, &home, None, &state).is_err(), "second run refused while one is live");
            for _ in 0..50 {
                if out.exists() && std::fs::metadata(&out).map(|m| m.len() > 0).unwrap_or(false) { break; }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
            assert!(run.running());
            let text = std::fs::read_to_string(&out).unwrap();
            let keys: std::collections::BTreeSet<&str> = text.lines().filter_map(|l| l.split_once('=').map(|(k, _)| k)).collect();
            // Only the isolated variables (plus the few the shell itself adds): nothing inherited.
            for k in &keys { assert!(["HOME", "CFFIXED_USER_HOME", "TMPDIR", "PATH", "LANG", "PWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"].contains(k), "leaked {k}: {text}"); }
            assert!(text.contains("HOME=") && text.contains("braavo-trial-"), "{text}");
            let privdir: Vec<_> = std::fs::read_dir(&home).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with("braavo-trial-")).collect();
            assert_eq!(privdir.len(), 1);
            let grand = run.pid;
            run.terminate();
            assert!(!run.running());
            std::thread::sleep(std::time::Duration::from_millis(200));
            assert_eq!(unsafe { libc::killpg(grand as i32, 0) }, -1, "whole process group is gone");
            assert!(state.lock().unwrap().live(Instant::now()).is_err(), "slot freed");
            drop(run);
            let left = std::fs::read_dir(&home).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with("braavo-trial-")).count();
            assert_eq!(left, 0);
        }

        #[test]
        #[cfg(target_os = "macos")]
        fn bundle_checks_refuse_symlinks_blocked_ids_and_missing() {
            let root = tempfile::tempdir().unwrap();
            let home = std::fs::canonicalize(root.path()).unwrap();
            let safari = make_app(&home, "Fake", "com.apple.Safari", "#!/bin/sh\n");
            assert!(matches!(check_app(&safari, &home), Err(Refusal::Blocked(_))));
            let good = make_app(&home, "Good", "com.acme.good", "#!/bin/sh\n");
            let link = home.join("Link.app");
            std::os::unix::fs::symlink(&good, &link).unwrap();
            assert_eq!(check_app(&link, &home), Err(Refusal::Symlink));
            assert_eq!(check_app(&home.join("None.app"), &home), Err(Refusal::Missing));
            let tl = make_app(&home, "Evil", "com.acme.evil", "#!/bin/sh\n");
            std::fs::remove_file(tl.join("Contents/MacOS/Evil")).unwrap();
            std::os::unix::fs::symlink("/bin/sh", tl.join("Contents/MacOS/Evil")).unwrap();
            assert_eq!(check_app(&tl, &home), Err(Refusal::Symlink));
            // A symlinked Contents/MacOS directory pointing at a blocked app's binaries.
            let ev = make_app(&home, "Evil2", "com.acme.evil2", "#!/bin/sh\n");
            let real = home.join("realmacos");
            std::fs::rename(ev.join("Contents/MacOS"), &real).unwrap();
            std::os::unix::fs::symlink(&real, ev.join("Contents/MacOS")).unwrap();
            assert_eq!(check_app(&ev, &home), Err(Refusal::Symlink));
        }

        #[test]
        fn private_run_is_0700_and_removed() {
            let root = tempfile::tempdir().unwrap();
            let r = PrivateRun::create_in(root.path()).unwrap();
            let p = r.path().to_path_buf();
            assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o700);
            assert!(p.join("home").is_dir() && p.join("tmp").is_dir());
            drop(r);
            assert!(!p.exists());
        }
    }
}
