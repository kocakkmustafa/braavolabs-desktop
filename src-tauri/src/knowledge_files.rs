//! BRA-532/BRA-533 (SOH-11 c, EK1-02 b): native file grant for the knowledge
//! picker. The webview may lack `showOpenFilePicker` (WKWebView, WebKitGTK), so
//! the user picks individual files in the Tauri dialog here. The webview only
//! ever receives an opaque token and a display name, never a path; reading is by
//! token, one bounded file at a time. Nothing is enumerated and no directory is
//! walked. The dialog returns a path, so the grant starts at the file found there
//! right after the dialog closes; from then on only that file (see `FileId`) can be read.
use std::{collections::HashMap, fs::{File, Metadata}, io::Read, path::{Path, PathBuf}, sync::Mutex, time::{Duration, Instant, SystemTime}};
use serde::Serialize;
use tauri::{AppHandle, State};

pub const MAX_FILES: usize = 4;
pub const MAX_BYTES: u64 = 65_536;
/// Same life as a platform selection (30 minutes); stale tokens free their slot.
const TTL: Duration = Duration::from_secs(30 * 60);
/// Fail closed where no file identity is implemented (Windows): nothing can be
/// picked or read there, because a replaced or hardlinked file would go unseen.
const SUPPORTED: bool = cfg!(unix);
const UNAVAILABLE: &str = "file not available";

/// Device, inode and creation time: a freed inode number may be given to a new file
/// (ext4), the creation time then differs. File systems that report no creation time
/// (some network mounts, ext4 with small inodes) are compared by device and inode only.
type FileId = (u64, u64, Option<SystemTime>);
/// Both clocks: `Instant` may stop while the machine sleeps, the wall clock can be set back.
struct Picked { path: PathBuf, id: FileId, at: Instant, wall: SystemTime }
struct Admitted { path: PathBuf, name: String, id: FileId }
/// `tokens` counts issued tokens, `picks` started picks (only the newest may register).
#[derive(Default)]
struct Grants { tokens: u64, picks: u64, map: HashMap<String, Picked> }
#[derive(Default, Clone)]
pub struct KnowledgeFiles(std::sync::Arc<Mutex<Grants>>);

#[derive(Serialize, Debug, PartialEq)]
pub struct PickedFile { pub token: String, pub name: String }

/// Same name rule as the #185 reader (`^[\w -]{1,100}\.(txt|md)$`, ASCII `\w`).
fn name_ok(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    (ext.eq_ignore_ascii_case("txt") || ext.eq_ignore_ascii_case("md"))
        && (1..=100).contains(&stem.chars().count())
        && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ' ')
}

/// Identity of an open file; none when it has another name (hardlink) or was unlinked.
#[cfg(unix)]
fn identity(m: &Metadata) -> Option<FileId> {
    use std::os::unix::fs::MetadataExt;
    (m.nlink() == 1).then(|| (m.dev(), m.ino(), m.created().ok()))
}
#[cfg(not(unix))]
fn identity(_: &Metadata) -> Option<FileId> { None }

/// Never follows a symlink in the last component and never blocks on a FIFO.
#[cfg(unix)]
fn open_plain(path: &Path) -> Option<File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path).ok()
}
#[cfg(not(unix))]
fn open_plain(_: &Path) -> Option<File> { None }

/// Opens `path` and checks the open handle, not the path: a regular file with a
/// single link and 1..=64 KiB. Returns the handle with its identity.
fn open_checked(path: &Path) -> Option<(File, FileId)> {
    let file = open_plain(path)?;
    let meta = file.metadata().ok()?;
    if !(meta.is_file() && (1..=MAX_BYTES).contains(&meta.len())) { return None; }
    let id = identity(&meta)?;
    Some((file, id))
}

/// Admits a picked path: allowed name, itself not a symlink, and `open_checked`.
/// A symlinked parent is allowed here: it is resolved once and only the canonical
/// path is kept, so re-pointing that parent later cannot redirect the read.
fn admit(path: &Path) -> Option<Admitted> {
    let name = path.file_name()?.to_str()?.to_string();
    if !name_ok(&name) || std::fs::symlink_metadata(path).ok()?.is_symlink() { return None; }
    let canon = std::fs::canonicalize(path).ok()?;
    if canon.file_name() != path.file_name() { return None; }
    let (_, id) = open_checked(&canon)?;
    Some(Admitted { path: canon, name, id })
}

/// Reads the admitted file. The path must still be canonical and the opened
/// handle must have the identity stored at pick time. An in-place edit of that
/// same file is allowed: the user picked the file, not a snapshot of it. (Backdating
/// it on macOS also moves its creation time; it must then be picked again.)
fn read_picked(path: &Path, id: FileId) -> Result<String, String> {
    if std::fs::canonicalize(path).ok().as_deref() != Some(path) { return Err(UNAVAILABLE.into()); }
    match open_checked(path) {
        Some((file, now)) if now == id => read_text(file),
        _ => Err(UNAVAILABLE.into()),
    }
}

/// At most 64 KiB (also when the file grows while it is read), strict UTF-8,
/// non-blank, no NUL. Any doubt is an error and the webview sends nothing.
fn read_text(source: impl Read) -> Result<String, String> {
    let mut bytes = Vec::new();
    source.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|_| UNAVAILABLE)?;
    if bytes.len() as u64 > MAX_BYTES { return Err(UNAVAILABLE.into()); }
    let text = String::from_utf8(bytes).map_err(|_| UNAVAILABLE)?;
    if text.trim().is_empty() || text.contains('\0') { return Err(UNAVAILABLE.into()); }
    Ok(text)
}

impl Picked {
    /// Young on both clocks; a wall clock set back to before the pick counts as expired.
    fn live(&self, now: Instant, wall: SystemTime) -> bool {
        now.saturating_duration_since(self.at) < TTL && matches!(wall.duration_since(self.wall), Ok(age) if age < TTL)
    }
}

impl KnowledgeFiles {
    fn prune(map: &mut HashMap<String, Picked>) {
        let (now, wall) = (Instant::now(), SystemTime::now());
        map.retain(|_, p| p.live(now, wall));
    }
    /// Admits paths (file system work, done without the lock) and registers them
    /// up to the free slots; returns their tokens. A pick that is no longer the newest
    /// (its page was reloaded and picked again) registers nothing.
    fn register(&self, pick: u64, paths: Vec<PathBuf>) -> Result<Vec<PickedFile>, String> {
        let admitted: Vec<Admitted> = paths.iter().filter_map(|p| admit(p)).take(MAX_FILES).collect();
        let mut guard = self.0.lock().map_err(|_| "state poisoned")?;
        let Grants { tokens: counter, picks, map } = &mut *guard;
        let mut out = Vec::new();
        if *picks != pick { return Ok(out); }
        Self::prune(map);
        for Admitted { path, name, id } in admitted {
            if map.len() >= MAX_FILES { break; }
            *counter += 1;
            let salt = { use std::hash::{BuildHasher, Hasher}; let mut h = std::collections::hash_map::RandomState::new().build_hasher(); h.write_u64(*counter); h.finish() };
            let token = format!("{salt:016x}{counter:08x}");
            map.insert(token.clone(), Picked { path, id, at: Instant::now(), wall: SystemTime::now() });
            out.push(PickedFile { token, name });
        }
        Ok(out)
    }
    /// The file behind a token that is neither released nor expired.
    fn granted(&self, token: &str) -> Result<(PathBuf, FileId), String> {
        let mut guard = self.0.lock().map_err(|_| "state poisoned")?;
        Self::prune(&mut guard.map);
        guard.map.get(token).map(|p| (p.path.clone(), p.id)).ok_or_else(|| UNAVAILABLE.into())
    }
    fn read(&self, token: &str) -> Result<String, String> { self.read_with(token, read_picked) }
    /// Reads without the lock, then returns the text only if the token is still granted.
    fn read_with(&self, token: &str, reader: impl FnOnce(&Path, FileId) -> Result<String, String>) -> Result<String, String> {
        let (path, id) = self.granted(token)?;
        let text = reader(&path, id)?;
        self.granted(token)?;
        Ok(text)
    }
    fn release(&self, token: &str) { if let Ok(mut g) = self.0.lock() { g.map.remove(token); } }
    /// Starts a pick: drops every token the page no longer names (a reloaded page
    /// names none) and returns the pick's number for `register`.
    fn begin(&self, keep: &[String]) -> Result<u64, String> {
        let mut g = self.0.lock().map_err(|_| "state poisoned")?;
        g.map.retain(|t, _| keep.contains(t));
        g.picks += 1;
        Ok(g.picks)
    }
}

/// Opens the OS dialog (non-blocking show + oneshot, as native_confirm) for
/// individual `.txt` / `.md` files. Cancel yields an empty list. `keep` names the
/// tokens the page still uses; the rest (left by a reloaded page) are released first.
#[tauri::command]
pub async fn knowledge_pick_files(
    app: AppHandle, window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>, keep: Vec<String>,
) -> Result<Vec<PickedFile>, String> {
    use tauri_plugin_dialog::DialogExt;
    if window.label() != crate::MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    if !SUPPORTED { return Err("not supported on this platform".into()); }
    let pick = state.begin(&keep)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().set_parent(&window)
        .add_filter("Text and Markdown", &["txt", "md"])
        .pick_files(move |files| { let _ = tx.send(files); });
    let picked = rx.await.ok().flatten().unwrap_or_default();
    let paths = picked.into_iter().filter_map(|f| f.into_path().ok()).collect();
    let files = state.inner().clone();
    tokio::task::spawn_blocking(move || files.register(pick, paths)).await.map_err(|_| UNAVAILABLE.to_string())?
}

#[tauri::command]
pub async fn knowledge_read_file(window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>, token: String) -> Result<String, String> {
    if window.label() != crate::MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    // Off the main thread: a cloud-only or network file may take a while to open.
    let files = state.inner().clone();
    tokio::task::spawn_blocking(move || files.read(&token)).await.map_err(|_| UNAVAILABLE.to_string())?
}

#[tauri::command]
pub fn knowledge_release_file(window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>, token: String) -> Result<(), String> {
    if window.label() != crate::MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    state.release(&token);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn name_rule_matches_the_reader() {
        for ok in ["a.txt", "Notes 1.md", "x_y-z.MD"] { assert!(name_ok(ok), "{ok}"); }
        for bad in [".txt", "a.pdf", "a", "ü.txt", "a/b.txt", "a.txt.exe", &format!("{}.md", "x".repeat(101))] { assert!(!name_ok(bad), "{bad}"); }
    }
    #[test] fn the_reader_stops_at_the_limit_even_if_the_source_never_ends() {
        struct Endless(u64);
        impl Read for Endless {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.0 > MAX_BYTES * 8 { return Err(std::io::Error::other("read past the limit")); }
                buf.fill(b'x');
                self.0 += buf.len() as u64;
                Ok(buf.len())
            }
        }
        let mut endless = Endless(0);
        assert!(read_text(&mut endless).is_err());
        assert_eq!(endless.0, MAX_BYTES + 1); // one byte over proves "too large"; nothing more is read
        assert_eq!(read_text(&vec![b'x'; MAX_BYTES as usize][..]).unwrap().len() as u64, MAX_BYTES);
    }
    #[test] fn a_grant_ends_on_either_clock() {
        let (at, wall) = (Instant::now(), SystemTime::now());
        let p = Picked { path: PathBuf::new(), id: (0, 0, None), at, wall };
        let almost = TTL - Duration::from_secs(1);
        assert!(p.live(at + almost, wall + almost));
        assert!(!p.live(at + TTL, wall)); // wall clock held back
        assert!(!p.live(at, wall + TTL)); // machine slept: Instant stood still
        assert!(!p.live(at, wall - Duration::from_secs(1))); // clock set back to before the pick
    }
    #[test] fn the_webview_cannot_open_dialogs_itself() {
        // The plugin's own `open` command would hand real paths to the page.
        assert!(!include_str!("../capabilities/default.json").contains("\"dialog:"));
    }
    #[cfg(not(unix))]
    #[test] fn without_a_file_identity_nothing_is_admitted_or_read() {
        let d = tempfile::tempdir().unwrap();
        let a = d.path().join("a.txt");
        std::fs::write(&a, b"one").unwrap();
        assert!(KnowledgeFiles::default().register(0, vec![a.clone()]).unwrap().is_empty());
        assert!(read_picked(&std::fs::canonicalize(&a).unwrap(), (0, 0, None)).is_err());
    }
}

/// File behaviour, on the platforms where a file can be admitted at all.
#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;
    use std::os::unix::fs::symlink;
    impl KnowledgeFiles {
        /// Registers as the newest pick.
        fn add(&self, paths: Vec<PathBuf>) -> Result<Vec<PickedFile>, String> { let pick = self.0.lock().unwrap().picks; self.register(pick, paths) }
    }
    fn file(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf { let p = dir.join(name); std::fs::write(&p, bytes).unwrap(); p }
    fn one(s: &KnowledgeFiles, p: &Path) -> String { s.add(vec![p.to_path_buf()]).unwrap().remove(0).token }
    fn expire(s: &KnowledgeFiles, token: &str) { s.0.lock().unwrap().map.get_mut(token).unwrap().wall -= TTL + Duration::from_secs(1); }

    #[test] fn only_picked_regular_text_files_are_admitted_and_read() {
        let d = tempfile::tempdir().unwrap();
        let ok = file(d.path(), "a.txt", b"hello\nworld\n");
        let big = file(d.path(), "big.md", &vec![b'x'; 65_537]);
        let empty = file(d.path(), "e.txt", b"");
        let blank = file(d.path(), "b.txt", b" \n ");
        let nul = file(d.path(), "n.txt", b"a\0b");
        let bad8 = file(d.path(), "u.txt", &[0xff, 0xfe]);
        let pdf = file(d.path(), "p.pdf", b"x");
        let dir = d.path().join("dir.txt");
        std::fs::create_dir(&dir).unwrap();
        let s = KnowledgeFiles::default();
        let got = s.add(vec![dir, big, empty, pdf, ok, blank, nul, bad8]).unwrap();
        // directory, oversize, empty and wrong type never get a token
        assert_eq!(got.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(), ["a.txt", "b.txt", "n.txt", "u.txt"]);
        assert_eq!(s.read(&got[0].token).unwrap(), "hello\nworld\n");
        for g in &got[1..] { assert!(s.read(&g.token).is_err(), "{}", g.name); }
        assert!(s.read("not-a-token").is_err());
    }
    #[test] fn cap_release_and_post_pick_changes() {
        let d = tempfile::tempdir().unwrap();
        let paths: Vec<_> = (0..6).map(|i| file(d.path(), &format!("f{i}.txt"), b"line")).collect();
        let s = KnowledgeFiles::default();
        let got = s.add(paths.clone()).unwrap();
        assert_eq!(got.len(), MAX_FILES);
        assert!(s.add(vec![paths[5].clone()]).unwrap().is_empty()); // full
        s.release(&got[0].token);
        assert!(s.read(&got[0].token).is_err());
        assert_eq!(s.add(vec![paths[5].clone()]).unwrap().len(), 1); // slot freed
        // grown past the limit after the pick: refused at read time
        std::fs::write(&paths[1], vec![b'x'; 65_537]).unwrap();
        assert!(s.read(&got[1].token).is_err());
        // deleted after the pick
        std::fs::remove_file(&paths[2]).unwrap();
        assert!(s.read(&got[2].token).is_err());
    }
    #[test] fn symlinks_are_refused_at_pick_at_open_and_after_a_swap() {
        let d = tempfile::tempdir().unwrap();
        let real = file(d.path(), "real.txt", b"secret");
        let sub = d.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        let link = d.path().join("link.txt");
        symlink(&real, &link).unwrap();
        let same_name = sub.join("real.txt");
        symlink(&real, &same_name).unwrap();
        let s = KnowledgeFiles::default();
        assert!(s.add(vec![link.clone(), same_name]).unwrap().is_empty());
        assert!(open_checked(&real).is_some() && open_checked(&link).is_none()); // O_NOFOLLOW
        let a = file(d.path(), "a.txt", b"one");
        let t = one(&s, &a);
        std::fs::remove_file(&a).unwrap();
        symlink(&real, &a).unwrap();
        assert!(s.read(&t).is_err());
    }
    #[test] fn another_file_at_the_picked_path_is_refused_on_the_handle() {
        let d = tempfile::tempdir().unwrap();
        let s = KnowledgeFiles::default();
        let secret = file(d.path(), "secret.txt", b"secret");
        let a = file(d.path(), "a.txt", b"one");
        let t = one(&s, &a);
        let (path, id) = s.granted(&t).unwrap();
        std::fs::write(&a, b"edited").unwrap(); // the same file, edited in place
        assert_eq!(s.read(&t).unwrap(), "edited");
        std::fs::rename(&secret, &a).unwrap(); // same path, regular, one link: only the identity differs
        assert!(open_checked(&path).is_some());
        assert!(read_picked(&path, id).is_err());
        assert!(s.read(&t).is_err());
    }
    #[test] fn hardlinks_are_refused_at_pick_and_when_added_later() {
        let d = tempfile::tempdir().unwrap();
        let s = KnowledgeFiles::default();
        let a = file(d.path(), "a.txt", b"one");
        let t = one(&s, &a);
        let h = d.path().join("h.txt");
        std::fs::hard_link(&a, &h).unwrap();
        assert!(s.read(&t).is_err());
        assert!(s.add(vec![h.clone(), a]).unwrap().is_empty());
        std::fs::remove_file(&h).unwrap();
        assert_eq!(s.read(&t).unwrap(), "one");
    }
    #[test] fn a_symlinked_parent_is_resolved_once_and_never_followed_again() {
        let d = tempfile::tempdir().unwrap();
        let s = KnowledgeFiles::default();
        let sub = d.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        file(&sub, "c.txt", b"x");
        let via = d.path().join("via");
        symlink(&sub, &via).unwrap();
        let t = one(&s, &via.join("c.txt"));
        let (path, id) = s.granted(&t).unwrap();
        assert_eq!(path, std::fs::canonicalize(sub.join("c.txt")).unwrap());
        assert_eq!(s.read(&t).unwrap(), "x");
        // The stored directory becomes a symlink to the same file: the identity still matches, only the path is no longer canonical.
        let moved = d.path().join("moved");
        std::fs::rename(&sub, &moved).unwrap();
        symlink(&moved, &sub).unwrap();
        assert_eq!(open_checked(&path).unwrap().1, id);
        assert!(s.read(&t).is_err());
    }
    #[test] fn a_fifo_never_blocks() {
        use std::os::unix::ffi::OsStrExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("pipe.txt");
        let c = std::ffi::CString::new(p.as_os_str().as_bytes()).unwrap();
        // SAFETY: `c` is a valid NUL-terminated path for the duration of the call.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || { let _ = tx.send(open_checked(&p).is_none()); });
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(true)); // a blocking open would time out
    }
    #[test] fn expired_tokens_are_refused_and_free_their_slot() {
        let d = tempfile::tempdir().unwrap();
        let s = KnowledgeFiles::default();
        let paths: Vec<_> = (0..5).map(|i| file(d.path(), &format!("f{i}.txt"), b"x")).collect();
        let got = s.add(paths[..4].to_vec()).unwrap();
        assert_eq!(got.len(), MAX_FILES);
        assert!(s.add(vec![paths[4].clone()]).unwrap().is_empty());
        expire(&s, &got[0].token);
        assert_eq!(s.add(vec![paths[4].clone()]).unwrap().len(), 1); // the expired slot is free
        expire(&s, &got[1].token);
        assert!(s.read(&got[1].token).is_err());
        assert_eq!(s.read(&got[2].token).unwrap(), "x");
    }
    #[test] fn text_read_while_the_grant_ends_is_dropped() {
        let d = tempfile::tempdir().unwrap();
        let s = KnowledgeFiles::default();
        let a = file(d.path(), "a.txt", b"one");
        let t = one(&s, &a);
        assert_eq!(s.read_with(&t, read_picked).unwrap(), "one");
        let ends: [&dyn Fn(&str); 3] = [&|t| s.release(t), &|t| expire(&s, t), &|_| { s.begin(&[]).unwrap(); }];
        for end in ends {
            let t = one(&s, &a);
            let got = s.read_with(&t, |p, id| {
                let text = read_picked(p, id);
                assert!(text.is_ok());
                end(&t);
                text
            });
            assert!(got.is_err());
        }
    }
    #[test] fn a_new_pick_frees_the_tokens_a_reloaded_page_left() {
        let d = tempfile::tempdir().unwrap();
        let s = KnowledgeFiles::default();
        let paths: Vec<_> = (0..4).map(|i| file(d.path(), &format!("f{i}.txt"), b"x")).collect();
        let got = s.add(paths.clone()).unwrap();
        s.begin(&[got[2].token.clone(), "unknown".into()]).unwrap();
        assert_eq!(got.iter().map(|g| s.read(&g.token).is_ok()).collect::<Vec<_>>(), [false, false, true, false]);
        s.begin(&[]).unwrap();
        assert_eq!(s.add(paths).unwrap().len(), MAX_FILES);
    }
    #[test] fn a_dialog_left_open_across_a_newer_pick_registers_nothing() {
        let d = tempfile::tempdir().unwrap();
        let s = KnowledgeFiles::default();
        let a = file(d.path(), "a.txt", b"x");
        let old = s.begin(&[]).unwrap();
        let new = s.begin(&[]).unwrap();
        assert!(s.register(old, vec![a.clone()]).unwrap().is_empty());
        assert_eq!(s.register(new, vec![a]).unwrap().len(), 1);
    }
    #[test] fn a_reused_inode_number_is_not_the_picked_file() {
        let d = tempfile::tempdir().unwrap();
        let s = KnowledgeFiles::default();
        let a = file(d.path(), "a.txt", b"one");
        let t = one(&s, &a);
        let (path, (dev, ino, created)) = s.granted(&t).unwrap();
        assert_eq!(created, std::fs::metadata(&a).unwrap().created().ok());
        #[cfg(target_os = "macos")]
        assert!(created.is_some());
        assert!(read_picked(&path, (dev, ino, created)).is_ok());
        // same device and inode number, created at another time
        assert!(read_picked(&path, (dev, ino, Some(SystemTime::UNIX_EPOCH))).is_err());
    }
}
