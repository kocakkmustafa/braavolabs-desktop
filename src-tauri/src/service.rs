//! User-scoped independent daemon, distinct from window visibility. No
//! installation, login item, service manager, shell, remote relay or PID kill.
use crate::{daemon, Governance};
use base64::Engine;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tauri::{AppHandle, Manager, State};

const OWNER: &str = "desktop-owner";
const BRIDGE: &str = concat!(
    include_str!("service-bridge.mjs"),
    r#"
import * as fs from 'node:fs';
import { homedir } from 'node:os';
const id = process.env.BRAAVO_DESKTOP_LEASE;
delete process.env.BRAAVO_DESKTOP_LEASE;
supervise(fs, process, homedir() + '/.braavo/daemon', id, setInterval, clearInterval);
"#
);

#[derive(Debug, Clone, Copy, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    Off,
    Running,
    External,
    Unavailable,
    Unverified,
    Stopping,
    Cancelled,
    Failed,
}
#[derive(Clone, Copy, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Status,
    Start,
    Stop,
}
#[derive(PartialEq)]
struct Runtime {
    node: PathBuf,
    script: PathBuf,
}

fn runtime() -> Option<Runtime> {
    // Only known global installations. Do not search PATH, the checkout,
    // .cmd wrappers, or a directory selected by the renderer.
    #[cfg(windows)]
    let (nodes, packages) = {
        let root = PathBuf::from(r"C:\Program Files\nodejs");
        let mut packages = vec![root.join("node_modules")];
        if let Some(dir) = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
        {
            packages.push(dir.join("npm/node_modules"));
        }
        (vec![root.join("node.exe")], packages)
    };
    #[cfg(not(windows))]
    let (nodes, packages) = {
        let roots = ["/opt/homebrew", "/usr/local", "/usr"].map(PathBuf::from);
        (
            roots.each_ref().map(|p| p.join("bin/node")),
            roots.each_ref().map(|p| p.join("lib/node_modules")),
        )
    };
    let node = nodes.into_iter().find_map(|path| {
        let trusted = if cfg!(windows) {
            path.parent()?
        } else {
            path.parent()?.parent()?
        };
        contained(trusted, &path)
    })?;
    packages.into_iter().find_map(|base| package(&base, &node))
}

fn contained(root: &Path, file: &Path) -> Option<PathBuf> {
    // Reject links and Windows junctions in the installation root itself.
    for part in root.ancestors().filter(|part| part.parent().is_some()) {
        let meta = fs::symlink_metadata(part).ok()?;
        if !meta.is_dir() {
            return None;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return None;
            }
        }
    }
    let actual = file.canonicalize().ok()?;
    let prefix = root.canonicalize().ok()?;
    (actual.is_file() && actual.starts_with(prefix)).then_some(actual)
}
fn package(base: &Path, node: &Path) -> Option<Runtime> {
    let dir = base.join("@braavolabs/cli");
    let manifest = contained(&dir, &dir.join("package.json"))?;
    let json: serde_json::Value = serde_json::from_slice(&fs::read(manifest).ok()?).ok()?;
    if json["name"] != "@braavolabs/cli" || json["bin"]["braavo"] != "./dist/braavo.js" {
        return None;
    }
    Some(Runtime {
        node: node.to_owned(),
        script: contained(&dir, &dir.join("dist/braavo.js"))?,
    })
}

/// EK1-06: the service gets no environment of ours, so the build's switch for masking
/// personal data in text for a model is handed on by name (docs/model-text-masking.md). OFF by default.
fn hand_on_masking(cmd: &mut Command, on: bool) {
    if on {
        cmd.env("BRAAVO_MODEL_TEXT_MASKING", "1");
    }
}

fn plan(rt: &Runtime, home: &Path, id: &str) -> Command {
    let mut cmd = Command::new(&rt.node);
    cmd.env_clear()
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env("BRAAVO_DESKTOP_LEASE", id)
        .env("HOME", home)
        .arg("--import")
        .arg(format!(
            "data:text/javascript;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(BRIDGE)
        ))
        .arg(&rt.script)
        .args(["daemon", "run"]);
    hand_on_masking(
        &mut cmd,
        option_env!("BRAAVO_MODEL_TEXT_MASKING") == Some("1"),
    );
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0)
            .env("PATH", "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        cmd.creation_flags(0x00000008 | 0x00000200)
            .env("USERPROFILE", home);
        for key in ["SystemRoot", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP"] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
    }
    cmd
}

fn owner(dir: &Path) -> Result<Option<String>, ()> {
    let path = dir.join(OWNER);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() && m.len() == 20 => {}
        _ => return Err(()),
    }
    let id = fs::read_to_string(path).map_err(|_| ())?;
    id.bytes()
        .all(|b| b.is_ascii_alphanumeric())
        .then_some(Some(id))
        .ok_or(())
}
fn marker(dir: &Path, kind: &str, id: &str) -> PathBuf {
    dir.join(format!("{kind}-{id}"))
}
fn withdraw(dir: &Path, id: &str) -> bool {
    if owner(dir).ok().flatten().as_deref() != Some(id) {
        return false;
    }
    let path = marker(dir, "stop", id);
    fs::File::create_new(&path).is_ok() || path.is_file()
}
fn release(dir: &Path, id: &str) {
    if owner(dir).ok().flatten().as_deref() == Some(id) {
        let _ = fs::remove_file(marker(dir, "commit", id));
        let _ = fs::remove_file(marker(dir, "stop", id));
        let _ = fs::remove_file(marker(dir, "ready", id));
        let _ = fs::remove_file(dir.join(OWNER));
    }
}
// Inherit an exclusive, empty file as stdin. The kernel drops the
// reservation even if the detached process crashes while the app is gone.
fn lock(dir: &Path) -> std::io::Result<fs::File> {
    let path = dir.join("desktop.lock");
    if fs::symlink_metadata(&path).is_ok_and(|m| !m.is_file() || m.len() != 0) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: valid live file descriptor, no pointer arguments.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(file)
}

// Only release after process exit or explicit stop. No PID
// operations or deletion of an unrelated CLI instance's discovery file.
fn recover(dir: &Path, id: &str) -> bool {
    let Ok(_guard) = lock(dir) else { return false };
    if owner(dir) != Ok(Some(id.to_owned())) {
        return false;
    }
    let recovered = match fs::read(dir.join("state.json")) {
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        Ok(raw) => {
            retired(dir, &raw)
                || (fs::read(marker(dir, "ready", id))
                    .as_ref()
                    .is_ok_and(|data| data == &raw)
                    && remember_retired(dir, &raw))
        }
    };
    // The kernel lock proves this lease is abandoned. Release only our
    // markers even when a different CLI now owns the shared discovery file.
    release(dir, id);
    recovered && owner(dir) == Ok(None)
}

// Never unlink the shared discovery file. Only the CLI itself can clear
// stale PIDs. A matching receipt permits it to perform its own startup check.
fn remember_retired(dir: &Path, bytes: &[u8]) -> bool {
    let Ok(mut tmp) = tempfile::NamedTempFile::new_in(dir) else {
        return false;
    };
    tmp.write_all(bytes).is_ok() && tmp.persist(dir.join("desktop-retired")).is_ok()
}
fn retired(dir: &Path, raw: &[u8]) -> bool {
    fs::read(dir.join("desktop-retired")).is_ok_and(|data| data == raw)
}

fn prepare_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(dir)
}

fn reserve(dir: &Path) -> Result<String, ()> {
    prepare_dir(dir).map_err(|_| ())?;
    if dir.join("state.json").try_exists().unwrap_or(true)
        && !fs::read(dir.join("state.json")).is_ok_and(|raw| retired(dir, &raw))
    {
        return Err(());
    }
    let mut file = tempfile::Builder::new()
        .prefix("")
        .rand_bytes(20)
        .tempfile_in(dir)
        .map_err(|_| ())?;
    let id = file
        .path()
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(())?
        .to_owned();
    file.write_all(id.as_bytes()).map_err(|_| ())?;
    file.persist_noclobber(dir.join(OWNER)).map_err(|_| ())?;
    Ok(id)
}

fn classify(
    dir: &Path,
    id: Option<&str>,
    raw: Option<&[u8]>,
    healthy: bool,
    available: bool,
) -> Status {
    match id {
        Some(id) if marker(dir, "stop", id).exists() => Status::Stopping,
        Some(id)
            if healthy
                && raw.is_some()
                && fs::read(marker(dir, "ready", id)).ok().as_deref() == raw =>
        {
            Status::Running
        }
        Some(_) => Status::Unverified,
        None if healthy => Status::External,
        None if !available || raw.is_some_and(|data| !retired(dir, data)) => Status::Unavailable,
        None => Status::Off,
    }
}
async fn inspect(dir: &Path) -> Status {
    let Ok(id) = owner(dir) else {
        return Status::Unavailable;
    };
    let state = dir.join("state.json");
    let raw = match fs::read(&state) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        _ => return Status::Unavailable,
    };
    let mut healthy = false;
    if let Ok(ep) = daemon::read_endpoint(dir) {
        healthy = matches!(tokio::time::timeout(Duration::from_secs(2),daemon::request(&ep,"GET","/v1/health",None)).await,
            Ok(Ok(r)) if r.status==200 && r.body["ok"]==true);
    }
    if owner(dir) != Ok(id.clone()) || raw != fs::read(&state).ok() {
        return Status::Failed;
    }
    classify(
        dir,
        id.as_deref(),
        raw.as_deref(),
        healthy,
        runtime().is_some(),
    )
}

struct Pending<'a> {
    dir: &'a Path,
    id: String,
    committed: bool,
}
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if !self.committed {
            withdraw(self.dir, &self.id);
        }
    }
}

async fn launch(home: &Path, dir: &Path, rt: &Runtime, cancel: &AtomicBool) -> Status {
    if cancel.load(Ordering::SeqCst) {
        return Status::Cancelled;
    }
    if prepare_dir(dir).is_err() {
        return Status::Failed;
    }
    let Ok(guard) = lock(dir) else {
        return Status::Failed;
    };
    let Ok(id) = reserve(dir) else {
        return Status::Failed;
    };
    if cancel.load(Ordering::SeqCst) {
        release(dir, &id);
        return Status::Cancelled;
    }
    let Ok(mut child) = plan(rt, home, &id).stdin(Stdio::from(guard)).spawn() else {
        release(dir, &id);
        return Status::Failed;
    };
    let mut pending = Pending {
        dir,
        id: id.clone(),
        committed: false,
    };
    let folder = dir.to_owned();
    let child_id = id.clone();
    // Reap while this app is alive. Closing the app never kills an opted-in
    // service. The bridge also releases its lease on independent shutdown.
    std::thread::spawn(move || {
        if child.wait().is_ok() && owner(&folder) == Ok(Some(child_id.clone())) {
            recover(&folder, &child_id);
        }
    });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while tokio::time::Instant::now() < deadline {
        if cancel.load(Ordering::SeqCst) {
            return Status::Cancelled;
        }
        if owner(dir) != Ok(Some(id.clone())) {
            return Status::Failed;
        }
        if marker(dir, "ready", &id).exists()
            && inspect(dir).await == Status::Running
            && owner(dir) == Ok(Some(id.clone()))
            && !cancel.load(Ordering::SeqCst)
        {
            if tokio::time::Instant::now() >= deadline
                || fs::File::create_new(marker(dir, "commit", &id)).is_err()
                || cancel.load(Ordering::SeqCst)
            {
                return Status::Failed;
            }
            pending.committed = true;
            return Status::Running;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    Status::Failed
}

async fn stop(dir: &Path, id: &str) -> Status {
    if recover(dir, id) {
        return Status::Off;
    }
    if !withdraw(dir, id) {
        return Status::Failed;
    }
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        match owner(dir) {
            Ok(None) if !dir.join("state.json").try_exists().unwrap_or(true) => return Status::Off,
            // A child descriptor may outlive its parent briefly. Retry
            // only private lease cleanup, never launch or signal again.
            Ok(Some(current)) if current == id => {
                if recover(dir, id) {
                    return Status::Off;
                }
            }
            _ => return Status::Failed,
        }
    }
    Status::Failed
}

#[tauri::command]
pub(crate) async fn background_service(
    app: AppHandle,
    window: tauri::WebviewWindow,
    gov: State<'_, Governance>,
    action: Action,
) -> Result<Status, ()> {
    if window.label() != crate::MAIN_WINDOW_LABEL
        || option_env!("BRAAVO_DGR05_SERVICE") != Some("1")
    {
        return Err(());
    }
    let home = app.path().home_dir().map_err(|_| ())?;
    let dir = daemon::daemon_dir(&home);
    if action == Action::Status {
        return Ok(inspect(&dir).await);
    }
    let (locale, cancel) = {
        let mut gate = gov.0.lock().map_err(|_| ())?;
        (gate.ui_locale.clone(), gate.register_active())
    };
    let prior = owner(&dir)?;
    let target = if action == Action::Start {
        if prior.is_some() || inspect(&dir).await != Status::Off {
            return Ok(Status::Unavailable);
        }
        Some(runtime().ok_or(())?)
    } else {
        if prior.is_none() {
            return Ok(Status::Failed);
        }
        None
    };
    let key = if target.is_some() {
        "service_start"
    } else {
        "service_stop"
    };
    let mut message = crate::native_presentation::message(&locale, key).to_owned();
    if let Some(rt) = &target {
        message.push_str(&format!("\n{:?}\n{:?} daemon run", rt.node, rt.script));
    }
    if cancel.load(Ordering::SeqCst)
        || !crate::native_confirm(&app, Some(&window), &message).await
        || cancel.load(Ordering::SeqCst)
    {
        return Ok(Status::Cancelled);
    }
    if let Some(rt) = target {
        if runtime().as_ref() != Some(&rt) {
            return Ok(Status::Unavailable);
        }
        Ok(launch(&home, &dir, &rt, &cancel).await)
    } else {
        Ok(stop(&dir, &prior.ok_or(())?).await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(f)
    }
    #[test]
    fn no_shell_no_user_args_no_inherited_credentials() {
        let rt = Runtime {
            node: "node".into(),
            script: "global CLI/bin.js".into(),
        };
        let cmd = plan(&rt, Path::new("."), "opaque");
        let args: Vec<_> = cmd.get_args().map(|s| s.to_str().unwrap()).collect();
        assert_eq!(args[0], "--import");
        assert!(args[1].starts_with("data:text/javascript;base64,"));
        assert_eq!(&args[2..], ["global CLI/bin.js", "daemon", "run"]);
        assert!(cmd.get_envs().all(|(k, _)| matches!(
            k.to_str().unwrap(),
            "HOME"
                | "USERPROFILE"
                | "SystemRoot"
                | "LOCALAPPDATA"
                | "APPDATA"
                | "TEMP"
                | "TMP"
                | "PATH"
                | "BRAAVO_DESKTOP_LEASE"
                | "BRAAVO_MODEL_TEXT_MASKING"
        )));
    }
    #[test]
    fn the_service_masks_model_text_only_with_the_builds_switch() {
        for on in [false, true] {
            let mut cmd = Command::new("node");
            hand_on_masking(&mut cmd, on);
            let given: Vec<_> = cmd.get_envs().collect();
            let expected = (
                std::ffi::OsStr::new("BRAAVO_MODEL_TEXT_MASKING"),
                Some(std::ffi::OsStr::new("1")),
            );
            assert_eq!(given, if on { vec![expected] } else { vec![] });
        }
    }
    #[test]
    fn ownership_is_exclusive_and_external_daemons_stay_external() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        assert_eq!(classify(dir, None, None, false, true), Status::Off);
        assert_eq!(classify(dir, None, None, false, false), Status::Unavailable);
        fs::write(dir.join("state.json"), "existing").unwrap();
        assert!(reserve(dir).is_err());
        assert_eq!(
            classify(dir, None, Some(b"existing"), true, true),
            Status::External
        );
        assert!(!withdraw(dir, "external"));
        fs::remove_file(dir.join("state.json")).unwrap();
        let id = reserve(dir).unwrap();
        assert_eq!(owner(dir), Ok(Some(id.clone())));
        assert!(reserve(dir).is_err());
        assert_eq!(
            classify(dir, Some(&id), None, false, true),
            Status::Unverified
        );
        fs::write(marker(dir, "ready", &id), "owner").unwrap();
        assert_eq!(
            classify(dir, Some(&id), Some(b"owner"), false, true),
            Status::Unverified
        );
        assert_eq!(
            classify(dir, Some(&id), Some(b"external"), true, true),
            Status::Unverified
        );
        assert_eq!(
            classify(dir, Some(&id), Some(b"owner"), true, true),
            Status::Running
        );
        release(dir, &id);
        let next = reserve(dir).unwrap();
        assert!(!withdraw(dir, &id));
        release(dir, &id);
        assert_eq!(owner(dir), Ok(Some(next)));
    }
    #[test]
    fn denied_or_failed_launch_leaves_no_service() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let rt = Runtime {
            node: dir.join("absent"),
            script: dir.join("nothing"),
        };
        for denied in [true, false] {
            let result = run(launch(dir, dir, &rt, &AtomicBool::new(denied)));
            assert_eq!(
                result,
                if denied {
                    Status::Cancelled
                } else {
                    Status::Failed
                }
            );
            assert_eq!(
                fs::read_dir(dir)
                    .unwrap()
                    .filter(|p| p.as_ref().unwrap().file_name() != "desktop.lock")
                    .count(),
                0
            );
        }
    }
    #[test]
    fn cancellation_before_commit_requests_stop_but_app_exit_after_commit_does_not() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let _guard = lock(dir).unwrap();
        let id = reserve(dir).unwrap();
        drop(Pending {
            dir,
            id: id.clone(),
            committed: true,
        });
        assert!(!marker(dir, "stop", &id).exists());
        drop(Pending {
            dir,
            id: id.clone(),
            committed: false,
        });
        assert_eq!(
            classify(dir, Some(&id), None, false, true),
            Status::Stopping
        );
        run(async {
            tokio::time::pause();
            assert_eq!(stop(dir, &id).await, Status::Failed);
            let finished = async {
                tokio::time::sleep(Duration::from_millis(30)).await;
                release(dir, &id);
            };
            let (result, _) = futures_util::future::join(stop(dir, &id), finished).await;
            assert_eq!(result, Status::Off);
        });
        assert_eq!(
            fs::read_dir(dir)
                .unwrap()
                .filter(|p| p.as_ref().unwrap().file_name() != "desktop.lock")
                .count(),
            0
        );
    }
    #[test]
    fn corrupted_ownership_cannot_target_another_process() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        fs::write(dir.join(OWNER), "../../untrusted-value").unwrap();
        assert!(owner(dir).is_err());
        assert!(!withdraw(dir, "../../untrusted-value"));
        assert_eq!(run(inspect(dir)), Status::Unavailable);
    }

    #[test]
    fn crash_recovery_requires_unheld_lock_and_identical_receipt() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let guard = lock(dir).unwrap();
        let id = reserve(dir).unwrap();
        let ready = marker(dir, "ready", &id);
        fs::write(&ready, "mine").unwrap();
        fs::write(dir.join("state.json"), "mine").unwrap();
        assert!(!recover(dir, &id));
        drop(guard);
        fs::write(dir.join("state.json"), "other").unwrap();
        assert_eq!(run(stop(dir, &id)), Status::Failed);
        assert_eq!(fs::read(dir.join("state.json")).unwrap(), b"other");
        assert_eq!(owner(dir), Ok(None));
        fs::remove_file(dir.join("state.json")).unwrap();
        let id = reserve(dir).unwrap();
        fs::write(marker(dir, "ready", &id), "mine").unwrap();
        fs::write(dir.join("state.json"), "mine").unwrap();
        assert_eq!(run(stop(dir, &id)), Status::Off);
        assert_eq!(fs::read(dir.join("state.json")).unwrap(), b"mine");
        let retry = reserve(dir).unwrap();
        assert_eq!(run(stop(dir, &retry)), Status::Off);
        assert_eq!(owner(dir), Ok(None));
        assert!(reserve(dir).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn linked_workspace_is_not_a_global_installation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap().join("global");
        let project = tmp.path().join("checkout");
        fs::create_dir_all(root.join("@braavolabs")).unwrap();
        fs::create_dir_all(project.join("dist")).unwrap();
        fs::write(
            project.join("package.json"),
            r#"{"name":"@braavolabs/cli","bin":{"braavo":"./dist/braavo.js"}}"#,
        )
        .unwrap();
        fs::write(project.join("dist/braavo.js"), "").unwrap();
        std::os::unix::fs::symlink(&project, root.join("@braavolabs/cli")).unwrap();
        assert!(package(&root, Path::new("node")).is_none());
        let dir = root.join("@braavolabs/cli");
        fs::remove_file(&dir).unwrap();
        fs::create_dir_all(dir.join("dist")).unwrap();
        fs::copy(project.join("package.json"), dir.join("package.json")).unwrap();
        std::os::unix::fs::symlink(project.join("dist/braavo.js"), dir.join("dist/braavo.js"))
            .unwrap();
        assert!(package(&root, Path::new("node")).is_none());
        fs::remove_file(dir.join("dist/braavo.js")).unwrap();
        fs::write(dir.join("dist/braavo.js"), "").unwrap();
        assert!(package(&root, Path::new("node")).is_some());
        let modules = tmp.path().canonicalize().unwrap().join("node_modules");
        std::os::unix::fs::symlink(&root, &modules).unwrap();
        assert!(package(&modules, Path::new("node")).is_none());
    }

    #[test]
    fn detached_synthetic_cli_holds_lock_across_controller_drop_and_stops_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let dir = daemon::daemon_dir(home);
        fs::create_dir_all(&dir).unwrap();
        let id = reserve(&dir).unwrap();
        let script = home.join("stub.cjs");
        fs::write(
            &script,
            r#"
            const fs=require('node:fs');
            const path='.braavo/daemon/state.json';
            fs.writeFileSync(path,JSON.stringify({pid:process.pid}));
            const watchdog=setTimeout(()=>process.exit(2),8000);
            process.once('SIGTERM',()=>{
                fs.unlinkSync(path);clearTimeout(watchdog);
            });
        "#,
        )
        .unwrap();
        let node = std::env::split_paths(&std::env::var_os("PATH").unwrap())
            .map(|dir| dir.join(if cfg!(windows) { "node.exe" } else { "node" }))
            .find(|file| file.is_absolute() && file.is_file())
            .expect("Node test runtime");
        let rt = Runtime { node, script };
        let mut child = plan(&rt, home, &id)
            .stdin(Stdio::from(lock(&dir).unwrap()))
            .spawn()
            .unwrap();
        for _ in 0..100 {
            if marker(&dir, "ready", &id).exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(marker(&dir, "ready", &id).exists());
        assert!(lock(&dir).is_err());
        fs::File::create_new(marker(&dir, "commit", &id)).unwrap();
        drop(Pending {
            dir: &dir,
            id: id.clone(),
            committed: true,
        });
        assert!(child.try_wait().unwrap().is_none());
        assert_eq!(run(stop(&dir, &id)), Status::Off);
        assert!(child.wait().unwrap().success());
        assert!(lock(&dir).is_ok());
        assert_eq!(owner(&dir), Ok(None));
        assert!(!marker(&dir, "commit", &id).exists());
    }

    #[test]
    fn stop_recovers_when_last_descriptor_closes_after_the_request() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("daemon");
        prepare_dir(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o077, 0);
        }
        let guard = lock(&dir).unwrap();
        let id = reserve(&dir).unwrap();
        run(async {
            let delayed = async {
                tokio::time::sleep(Duration::from_millis(40)).await;
                assert!(marker(&dir, "stop", &id).exists());
                drop(guard);
            };
            let (result, _) = futures_util::future::join(stop(&dir, &id), delayed).await;
            assert_eq!(result, Status::Off);
        });
        assert_eq!(owner(&dir), Ok(None));
    }
}
