//! BRA-532/BRA-533 (SOH-11, EK1-02): native file grant for the knowledge
//! picker. The webview may lack `showOpenFilePicker` (WKWebView, WebKitGTK), so
//! the user picks individual files in the Tauri dialog here. The webview only
//! ever receives an opaque token and a display name, never a path; reading is by
//! token, one bounded file at a time. A folder the user picks is listed one level
//! deep (names only, nothing is read); the files the user then ticks become the
//! same single-file grants. The dialog returns a path, so a grant starts at the
//! file found there right after the dialog closes; from then on only that file
//! (see `FileId`) can be read. Rules and limits: docs/knowledge-files.md.
use std::{collections::HashMap, fs::{File, Metadata}, io::Read, path::{Path, PathBuf}, sync::{Mutex, MutexGuard}, time::{Duration, Instant, SystemTime}};
use serde::Serialize;
use tauri::{AppHandle, State};

pub const MAX_FILES: usize = 4;
pub const MAX_BYTES: u64 = 65_536;
/// Same life as a platform selection (30 minutes); stale tokens free their slot.
const TTL: Duration = Duration::from_secs(30 * 60);
/// A folder is read one level deep: at most this many entries are looked at ...
const MAX_ENTRIES: usize = 5_000;
/// ... and at most this many files are offered.
const MAX_LISTED: usize = 200;
/// A stalled network mount or cloud file ends the request, not the picker.
const IO_LIMIT: Duration = Duration::from_secs(30);
const UNAVAILABLE: &str = "file not available";

/// Which file an open handle is. Volume and file number come from the handle, never
/// from the path. A freed number may be given to a new file (ext4); the creation time
/// then differs. `stable` says that the three never name another file. Where that does
/// not hold (no creation time, or only the short Windows index) the grant keeps the
/// file open, see `Pin`, so that its number stays taken.
#[derive(Clone, Copy, Debug, PartialEq)]
struct FileId { volume: u64, file: u128, created: Option<SystemTime>, stable: bool }

/// A handle that is only held, never read. Closing one on a stalled network mount may
/// block, so it is closed on its own thread: never under the lock or on the main thread.
#[derive(Default)]
struct Pin(Option<File>);
impl Pin {
    fn new(file: File, id: &FileId) -> Self { Pin((!id.stable).then_some(file)) }
}
impl Drop for Pin {
    fn drop(&mut self) {
        if let Some(file) = self.0.take() { let _ = std::thread::Builder::new().spawn(move || drop(file)); }
    }
}

/// Both clocks: `Instant` may stop while the machine sleeps, the wall clock can be set back.
#[derive(Clone, Copy)]
struct Since { at: Instant, wall: SystemTime }
/// `reading`: one read at a time, so a stalled drive cannot collect threads.
struct Picked { path: PathBuf, id: FileId, since: Since, reading: bool, _pin: Pin }
struct Admitted { path: PathBuf, name: String, id: FileId, pin: Pin }
/// The files listed for a folder the user picked; one answer (`take_folder`) ends it.
struct Folder { token: String, files: Vec<Admitted>, since: Since }
/// `tokens` counts issued tokens, `picks` started picks (only the newest may register).
#[derive(Default)]
struct Grants { tokens: u64, picks: u64, map: HashMap<String, Picked>, folder: Option<Folder> }
#[derive(Default, Clone)]
pub struct KnowledgeFiles(std::sync::Arc<Mutex<Grants>>);

#[derive(Serialize, Debug, PartialEq)]
pub struct PickedFile { pub token: String, pub name: String }
/// `refused`: how many of the files the user chose gave no grant.
#[derive(Serialize, Debug, PartialEq)]
pub struct PickedFiles { pub files: Vec<PickedFile>, pub refused: usize }
impl PickedFiles {
    fn of(chosen: usize, files: Vec<PickedFile>) -> Self { PickedFiles { refused: chosen.saturating_sub(files.len()), files } }
}
/// `more`: the folder may hold further files that are not listed.
#[derive(Serialize, Debug, PartialEq)]
pub struct FolderList { pub token: String, pub files: Vec<String>, pub more: bool }

/// Same name rule as the #185 reader (`^[\w -]{1,100}\.(txt|md)$`, ASCII `\w`).
fn name_ok(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    (ext.eq_ignore_ascii_case("txt") || ext.eq_ignore_ascii_case("md"))
        && (1..=100).contains(&stem.chars().count())
        && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ' ')
}

/// A visible text file by its name, whether or not `name_ok` allows the rest of it.
fn text_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.starts_with('.') && (lower.ends_with(".txt") || lower.ends_with(".md"))
}

/// Identity of an open file; none when it has another name (hardlink) or was unlinked.
#[cfg(unix)]
fn identity(_: &File, meta: &Metadata) -> Option<FileId> {
    use std::os::unix::fs::MetadataExt;
    let created = meta.created().ok();
    (meta.nlink() == 1).then(|| FileId { volume: meta.dev(), file: meta.ino().into(), created, stable: created.is_some() })
}
/// The 128-bit file id (NTFS, ReFS). Where the file system has none (FAT, some network
/// shares) the 64-bit index, which may be reused and is therefore not `stable`.
#[cfg(windows)]
fn identity(file: &File, meta: &Metadata) -> Option<FileId> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, BY_HANDLE_FILE_INFORMATION, FILE_ID_INFO,
    };
    let handle = file.as_raw_handle();
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: `handle` is open for the whole call and `info` is a writable struct of the expected type.
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 || info.nNumberOfLinks != 1 { return None; }
    let created = meta.created().ok();
    let mut full = FILE_ID_INFO::default();
    let size = std::mem::size_of::<FILE_ID_INFO>() as u32;
    // SAFETY: as above, and `size` is the size of the struct behind the pointer.
    if unsafe { GetFileInformationByHandleEx(handle, FileIdInfo, (&mut full as *mut FILE_ID_INFO).cast(), size) } != 0 {
        let number = u128::from_le_bytes(full.FileId.Identifier);
        return Some(FileId { volume: full.VolumeSerialNumber, file: number, created, stable: created.is_some() });
    }
    let index = (u128::from(info.nFileIndexHigh) << 32) | u128::from(info.nFileIndexLow);
    (index != 0).then(|| FileId { volume: info.dwVolumeSerialNumber.into(), file: index, created, stable: false })
}

/// Opens exactly `path` (canonical). Never follows a symlink in the last component
/// and never blocks on a FIFO.
#[cfg(unix)]
fn open_plain(path: &Path) -> Option<File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path).ok()
}
/// Opens exactly `path` (canonical). The system follows links, so the open handle is
/// asked where it really is: a symlink or junction anywhere on the way shows there.
/// (Refusing every reparse point instead could also refuse OneDrive files.)
#[cfg(windows)]
fn open_plain(path: &Path) -> Option<File> {
    let file = File::open(path).ok()?;
    (final_path(&file)? == path).then_some(file)
}
/// Where an open file is, in the same normalized form that `canonicalize` returns.
#[cfg(windows)]
fn final_path(file: &File) -> Option<PathBuf> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let mut buf = vec![0u16; 32_768]; // the longest path Windows knows
    // SAFETY: the handle is open for the whole call and the length passed is the buffer's.
    let len = unsafe { GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0) } as usize;
    (1..buf.len()).contains(&len).then(|| std::ffi::OsString::from_wide(&buf[..len]).into())
}

/// Opens `path` and checks the open handle, not the path: a regular file with a
/// single link and 1..=64 KiB. Returns the handle with its identity.
fn open_checked(path: &Path) -> Option<(File, FileId)> {
    let file = open_plain(path)?;
    let meta = file.metadata().ok()?;
    if !(meta.is_file() && (1..=MAX_BYTES).contains(&meta.len())) { return None; }
    let id = identity(&file, &meta)?;
    Some((file, id))
}

/// The open file at `path` if it still has this identity and the path is still
/// canonical (no directory on the way became a link).
fn open_same(path: &Path, id: FileId) -> Option<File> {
    if std::fs::canonicalize(path).ok()? != path { return None; }
    open_checked(path).filter(|(_, now)| *now == id).map(|(file, _)| file)
}

/// Windows names ignore case, and its dialog may return what the user typed.
fn same_name(a: &Path, b: &Path) -> bool {
    match (a.file_name(), b.file_name()) {
        (Some(a), Some(b)) => a == b || (cfg!(windows) && a.eq_ignore_ascii_case(b)),
        _ => false,
    }
}

/// Admits a picked path: allowed name, itself not a symlink, and `open_checked`.
/// A symlinked parent is allowed here: it is resolved once and only the canonical
/// path is kept, so re-pointing that parent later cannot redirect the read.
fn admit(path: &Path) -> Option<Admitted> {
    let name = path.file_name()?.to_str()?.to_string();
    if !name_ok(&name) || std::fs::symlink_metadata(path).ok()?.is_symlink() { return None; }
    let canon = std::fs::canonicalize(path).ok()?;
    if !same_name(&canon, path) { return None; }
    let (file, id) = open_checked(&canon)?;
    Some(Admitted { path: canon, name, id, pin: Pin::new(file, &id) })
}

/// When a path itself (a link, not its target) was last changed or moved; `Ok(None)`
/// where the file system does not say. Unlike the modification time, no ordinary program
/// sets it (on Windows one that means to can).
#[cfg(unix)]
fn change_time(path: &Path) -> std::io::Result<Option<SystemTime>> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::symlink_metadata(path)?;
    let (Ok(secs), Ok(nanos)) = (u64::try_from(meta.ctime()), u32::try_from(meta.ctime_nsec())) else { return Ok(None) };
    Ok(SystemTime::UNIX_EPOCH.checked_add(Duration::new(secs, nanos)))
}
#[cfg(windows)]
fn change_time(path: &Path) -> std::io::Result<Option<SystemTime>> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    // Access 0 reads attributes only; the flags open folders, and links themselves.
    let file = std::fs::OpenOptions::new().access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).open(path)?;
    let mut info = FILE_BASIC_INFO::default();
    let size = std::mem::size_of::<FILE_BASIC_INFO>() as u32;
    // SAFETY: the handle is open for the whole call and `size` is the size of the struct behind the pointer.
    if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), FileBasicInfo, (&mut info as *mut FILE_BASIC_INFO).cast(), size) } == 0 { return Err(std::io::Error::last_os_error()); }
    // 100 ns steps since 1601; 0 where the file system does not keep it.
    let Some(ticks) = u64::try_from(info.ChangeTime).ok().and_then(|t| t.checked_sub(116_444_736_000_000_000)) else { return Ok(None) };
    Ok(SystemTime::UNIX_EPOCH.checked_add(Duration::new(ticks / 10_000_000, (ticks % 10_000_000) as u32 * 100)))
}

/// Whether the picked path, or a folder or link on the way to it, was changed after the
/// dialog closed: it may then name another file than the user saw. The way goes through
/// every link, and ends at `real`, the canonical path. A time in the future is another
/// computer's clock (network share) and says nothing.
fn moved_since(path: &Path, real: &Path, closed: SystemTime) -> bool {
    let now = SystemTime::now();
    let mut ways = vec![path.to_path_buf(), real.to_path_buf()];
    let mut at = 0;
    while let Some(way) = ways.get(at).cloned() {
        for step in way.ancestors() {
            match change_time(step) {
                Ok(Some(t)) if closed < t && t <= now => return true,
                Ok(_) => {}
                // Unix shows every folder that a path can pass through. Windows may pass through one it does not show.
                Err(_) => if cfg!(unix) || step == path || step == real { return true },
            }
            if let (Ok(target), Some(parent)) = (std::fs::read_link(step), step.parent()) {
                // Resolved first: `..` in the target counts from where the link really is.
                let next = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.into()).join(target);
                if !ways.contains(&next) { ways.push(next); }
            }
        }
        at += 1;
        if at > 64 { return true; } // more links than a system follows
    }
    false
}

/// Admits a file of a picked folder. `dir` is canonical, so a file that resolves to
/// anywhere else means that the folder became a link meanwhile. No pin: a folder may
/// list more files than a process may hold open; `choose` pins the chosen ones.
fn admit_in(dir: &Path, name: &str) -> Option<Admitted> {
    let Admitted { path, name, id, .. } = admit(&dir.join(name))?;
    (path.parent() == Some(dir)).then(|| Admitted { path, name, id, pin: Pin::default() })
}

/// The files directly in the picked folder that could also be picked one by one, sorted
/// by name, and whether there are or may be text files that are not listed. Subfolders are not entered.
fn list_folder(picked: &Path, closed: SystemTime, max_entries: usize, max_listed: usize) -> Option<(Vec<Admitted>, bool)> {
    let dir = std::fs::canonicalize(picked).ok()?;
    let mut entries = std::fs::read_dir(&dir).ok()?;
    let mut names: Vec<String> = entries.by_ref().take(max_entries)
        .filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|n| text_name(n)).collect();
    let texts = names.len();
    names.retain(|n| name_ok(n));
    let cut = entries.next().is_some();
    names.sort_by_cached_key(|n| (n.to_ascii_lowercase(), n.clone()));
    let mut files: Vec<Admitted> = names.iter().filter_map(|n| admit_in(&dir, n)).take(max_listed + 1).collect();
    files.truncate(max_listed);
    let more = cut || texts > files.len();
    if moved_since(picked, &dir, closed) { return None; } // last: it covers everything read above
    Some((files, more))
}

/// Reads the admitted file, only through a handle with the identity stored at pick
/// time (`open_same`). An in-place edit of that same file is allowed: the user picked
/// the file, not a snapshot of it. (Backdating it on macOS also moves its creation
/// time; it must then be picked again.)
fn read_picked(path: &Path, id: FileId) -> Result<String, String> {
    read_text(open_same(path, id).ok_or(UNAVAILABLE)?)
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

/// Runs file system work off the main thread and stops waiting after `limit`. The
/// abandoned thread ends when its system call does.
async fn bounded<T: Send + 'static>(limit: Duration, work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tokio::time::timeout(limit, tokio::task::spawn_blocking(work)).await.ok()?.ok()
}

impl Since {
    fn now() -> Self { Since { at: Instant::now(), wall: SystemTime::now() } }
    /// Young on both clocks; a wall clock set back to before the pick counts as expired.
    fn live(&self, now: Since) -> bool {
        now.at.saturating_duration_since(self.at) < TTL && matches!(now.wall.duration_since(self.wall), Ok(age) if age < TTL)
    }
}

impl Grants {
    fn prune(&mut self) {
        let now = Since::now();
        self.map.retain(|_, p| p.since.live(now));
        self.folder = self.folder.take().filter(|f| f.since.live(now));
    }
    fn token(&mut self) -> String {
        use std::hash::{BuildHasher, Hasher};
        self.tokens += 1;
        let mut salt = std::collections::hash_map::RandomState::new().build_hasher();
        salt.write_u64(self.tokens);
        format!("{:016x}{:08x}", salt.finish(), self.tokens)
    }
}

impl KnowledgeFiles {
    fn lock(&self) -> Result<MutexGuard<'_, Grants>, String> { self.0.lock().map_err(|_| "state poisoned".into()) }
    /// Admits paths (file system work, done without the lock) and registers them.
    /// `closed` is when the dialog returned them.
    fn register(&self, pick: u64, paths: Vec<PathBuf>, closed: SystemTime) -> Result<Vec<PickedFile>, String> {
        // Looked at after the file is open, so that no swap fits in between.
        self.insert(pick, paths.iter().filter_map(|p| admit(p).filter(|a| !moved_since(p, &a.path, closed))).take(MAX_FILES).collect())
    }
    /// Registers files up to the free slots and returns their tokens. A pick that is no
    /// longer the newest (its page was reloaded and picked again) registers nothing.
    fn insert(&self, pick: u64, admitted: Vec<Admitted>) -> Result<Vec<PickedFile>, String> {
        let mut g = self.lock()?;
        let mut out = Vec::new();
        if g.picks != pick { return Ok(out); }
        g.prune();
        for Admitted { path, name, id, pin } in admitted {
            if g.map.len() >= MAX_FILES { break; }
            let token = g.token();
            g.map.insert(token.clone(), Picked { path, id, since: Since::now(), reading: false, _pin: pin });
            out.push(PickedFile { token, name });
        }
        Ok(out)
    }
    /// Lists a picked folder and keeps the list, with every file's identity, for `take_folder`.
    fn list(&self, pick: u64, dir: &Path, closed: SystemTime) -> Result<Option<FolderList>, String> {
        let (files, more) = list_folder(dir, closed, MAX_ENTRIES, MAX_LISTED).ok_or(UNAVAILABLE)?;
        let mut g = self.lock()?;
        if g.picks != pick { return Ok(None); }
        let token = g.token();
        let names = files.iter().map(|f| f.name.clone()).collect();
        g.folder = Some(Folder { token: token.clone(), files, since: Since::now() });
        Ok(Some(FolderList { token, files: names, more }))
    }
    /// Ends the folder list and returns its pick with the ticked files. Names that were
    /// not offered are ignored: no path is ever built from what the page says.
    fn take_folder(&self, token: &str, names: &[String]) -> Result<(u64, Vec<Admitted>), String> {
        let mut g = self.lock()?;
        g.prune();
        if g.folder.as_ref().map(|f| f.token.as_str()) != Some(token) { return Err(UNAVAILABLE.into()); }
        let files = g.folder.take().map(|f| f.files).unwrap_or_default();
        Ok((g.picks, files.into_iter().filter(|f| names.contains(&f.name)).take(MAX_FILES).collect()))
    }
    /// Turns ticked files into single-file grants, each only if it is still the listed file.
    fn choose(&self, pick: u64, files: Vec<Admitted>) -> Result<Vec<PickedFile>, String> {
        self.insert(pick, files.into_iter().filter_map(|Admitted { path, name, id, .. }| {
            let pin = Pin::new(open_same(&path, id)?, &id);
            Some(Admitted { path, name, id, pin })
        }).collect())
    }
    /// The file behind a token that is neither released nor expired.
    fn granted(&self, token: &str) -> Result<(PathBuf, FileId), String> {
        let mut g = self.lock()?;
        g.prune();
        g.map.get(token).map(|p| (p.path.clone(), p.id)).ok_or_else(|| UNAVAILABLE.into())
    }
    /// Marks the one read of a token as begun or ended; an error if it already was.
    fn reading(&self, token: &str, begin: bool) -> Result<(), String> {
        let mut g = self.lock()?;
        let p = g.map.get_mut(token).filter(|p| p.reading != begin).ok_or(UNAVAILABLE)?;
        p.reading = begin;
        Ok(())
    }
    /// Reads without the lock, then returns the text only if the token is still granted.
    fn read_with(&self, token: &str, reader: impl FnOnce(&Path, FileId) -> Result<String, String>) -> Result<String, String> {
        let (path, id) = self.granted(token)?;
        self.reading(token, true)?;
        let text = reader(&path, id);
        self.reading(token, false)?;
        self.granted(token)?;
        text
    }
    /// Ends a file grant or a folder list.
    fn release(&self, token: &str) {
        let Ok(mut g) = self.0.lock() else { return };
        g.map.remove(token);
        g.folder = g.folder.take().filter(|f| f.token != token);
    }
    /// Starts a pick: drops every token the page no longer names (a reloaded page
    /// names none) and any folder list, and returns the pick's number.
    fn begin(&self, keep: &[String]) -> Result<u64, String> {
        let mut g = self.lock()?;
        g.map.retain(|t, _| keep.contains(t));
        g.folder = None;
        g.picks += 1;
        Ok(g.picks)
    }
    /// The file work of one pick. If it takes longer than `limit` the pick is over, so
    /// that its late result cannot fill slots the page knows nothing about.
    async fn work<T: Send + 'static>(
        &self, pick: u64, limit: Duration, job: impl FnOnce(&Self) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let files = self.clone();
        if let Some(out) = bounded(limit, move || job(&files)).await { return out; }
        let mut g = self.lock()?;
        if g.picks == pick { g.picks += 1; }
        Err(UNAVAILABLE.into())
    }
    /// `read_with` under a time limit; a file that stalls loses its grant.
    async fn read_within(
        &self, limit: Duration, token: String, reader: impl FnOnce(&Path, FileId) -> Result<String, String> + Send + 'static,
    ) -> Result<String, String> {
        let (files, name) = (self.clone(), token.clone());
        if let Some(out) = bounded(limit, move || files.read_with(&name, reader)).await { return out; }
        self.release(&token);
        Err(UNAVAILABLE.into())
    }
    /// Drops what has expired by then, also when nobody asks again.
    async fn sweep_after(self, delay: Duration) {
        tokio::time::sleep(delay).await;
        if let Ok(mut g) = self.0.lock() { g.prune(); }
    }
    fn sweep_later(&self) { tauri::async_runtime::spawn(self.clone().sweep_after(TTL + Duration::from_secs(1))); }
}

fn main_only(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == crate::MAIN_WINDOW_LABEL { Ok(()) } else { Err("Main window required".into()) }
}

/// Opens the OS dialog (non-blocking show + oneshot, as native_confirm) for
/// individual `.txt` / `.md` files. Cancel yields no file and none refused. `keep` names the
/// tokens the page still uses; the rest (left by a reloaded page) are released first.
#[tauri::command]
pub async fn knowledge_pick_files(
    app: AppHandle, window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>, keep: Vec<String>,
) -> Result<PickedFiles, String> {
    use tauri_plugin_dialog::DialogExt;
    main_only(&window)?;
    let pick = state.begin(&keep)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().set_parent(&window)
        .add_filter("Text and Markdown", &["txt", "md"])
        .pick_files(move |files| { let _ = tx.send((files, SystemTime::now())); });
    let Ok((Some(picked), closed)) = rx.await else { return Ok(PickedFiles::of(0, Vec::new())) };
    let chosen = picked.len();
    let paths = picked.into_iter().filter_map(|f| f.into_path().ok()).collect();
    let out = state.work(pick, IO_LIMIT, move |files| files.register(pick, paths, closed)).await?;
    state.sweep_later();
    Ok(PickedFiles::of(chosen, out))
}

/// Opens the OS folder dialog and returns the names of the text files directly in the
/// picked folder; null on cancel. No file is read before the user ticks it.
#[tauri::command]
pub async fn knowledge_open_folder(
    app: AppHandle, window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>, keep: Vec<String>,
) -> Result<Option<FolderList>, String> {
    use tauri_plugin_dialog::DialogExt;
    main_only(&window)?;
    let pick = state.begin(&keep)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().set_parent(&window).pick_folder(move |dir| { let _ = tx.send((dir, SystemTime::now())); });
    let Ok((Some(dir), closed)) = rx.await else { return Ok(None) };
    let dir = dir.into_path().map_err(|_| UNAVAILABLE)?;
    let out = state.work(pick, IO_LIMIT, move |files| files.list(pick, &dir, closed)).await?;
    state.sweep_later();
    Ok(out)
}

/// The files the user ticked in the folder list. The list ends here.
#[tauri::command]
pub async fn knowledge_choose_files(
    window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>, token: String, names: Vec<String>,
) -> Result<PickedFiles, String> {
    main_only(&window)?;
    let (pick, chosen) = state.take_folder(&token, &names)?;
    let out = state.work(pick, IO_LIMIT, move |files| files.choose(pick, chosen)).await?;
    state.sweep_later();
    Ok(PickedFiles::of(names.len(), out))
}

#[tauri::command]
pub async fn knowledge_read_file(window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>, token: String) -> Result<String, String> {
    main_only(&window)?;
    state.read_within(IO_LIMIT, token, read_picked).await
}

#[tauri::command]
pub fn knowledge_release_file(window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>, token: String) -> Result<(), String> {
    main_only(&window)?;
    state.release(&token);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn name_rule_matches_the_reader() {
        for ok in ["a.txt", "Notes 1.md", "x_y-z.MD"] { assert!(name_ok(ok), "{ok}"); }
        // a colon would name an alternate data stream on Windows
        for bad in [".txt", "a.pdf", "a", "ü.txt", "a/b.txt", "a.txt.exe", "a.txt:b.txt", &format!("{}.md", "x".repeat(101))] { assert!(!name_ok(bad), "{bad}"); }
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
        let start = Since::now();
        let later = |at: Duration, wall: Duration| Since { at: start.at + at, wall: start.wall + wall };
        let almost = TTL - Duration::from_secs(1);
        assert!(start.live(later(almost, almost)));
        assert!(!start.live(later(TTL, Duration::ZERO))); // wall clock held back
        assert!(!start.live(later(Duration::ZERO, TTL))); // machine slept: Instant stood still
        assert!(!start.live(Since { at: start.at, wall: start.wall - Duration::from_secs(1) })); // clock set back to before the pick
    }
    #[test] fn the_webview_cannot_open_dialogs_itself() {
        // The plugin's own `open` command would hand real paths to the page.
        assert!(!include_str!("../capabilities/default.json").contains("\"dialog:"));
    }
}

/// File behaviour, on every platform the app ships to. On Windows the symlink tests
/// need the right to create symlinks (CI has it; a developer machine: Developer Mode).
#[cfg(test)]
mod file_tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::{symlink as link_file, symlink as link_dir};
    #[cfg(windows)]
    use std::os::windows::fs::{symlink_dir as link_dir, symlink_file as link_file};
    impl KnowledgeFiles {
        /// Registers as the newest pick.
        fn add(&self, paths: Vec<PathBuf>) -> Result<Vec<PickedFile>, String> { let pick = self.newest(); self.register(pick, paths, later()) }
        fn newest(&self) -> u64 { self.0.lock().unwrap().picks }
        fn read(&self, token: &str) -> Result<String, String> { self.read_with(token, read_picked) }
        fn tick(&self, token: &str, names: &[&str]) -> Result<Vec<PickedFile>, String> {
            let (pick, files) = self.take_folder(token, &names.iter().map(|n| n.to_string()).collect::<Vec<_>>())?;
            self.choose(pick, files)
        }
    }
    fn run(test: impl std::future::Future<Output = ()>) { tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap().block_on(test) }
    /// Parallel tests change the shared temporary folder; a dialog that closes later sees none of it.
    fn later() -> SystemTime { SystemTime::now() + Duration::from_secs(3600) }
    /// A canonical temporary folder (macOS and Windows hand out links and short names).
    struct Dir { _own: tempfile::TempDir, path: PathBuf }
    impl Dir { fn path(&self) -> &Path { &self.path } }
    fn tempdir() -> Dir {
        let own = tempfile::tempdir().unwrap();
        let path = std::fs::canonicalize(own.path()).unwrap();
        Dir { _own: own, path }
    }
    /// Next to the test program: parallel tests change nothing on the way there.
    fn quiet_dir() -> Dir {
        let own = tempfile::tempdir_in(std::env::current_exe().unwrap().parent().unwrap()).unwrap();
        let path = std::fs::canonicalize(own.path()).unwrap();
        Dir { _own: own, path }
    }
    /// A moment after which `ok` holds; tried again if something else changed a folder on the way.
    fn closed_when(ok: impl Fn(SystemTime) -> bool) -> SystemTime {
        for _ in 0..100 {
            std::thread::sleep(Duration::from_millis(50)); // file system clocks are coarse
            let closed = SystemTime::now();
            if ok(closed) { return closed; }
        }
        panic!("always refused");
    }
    fn file(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf { let p = dir.join(name); std::fs::write(&p, bytes).unwrap(); p }
    fn one(s: &KnowledgeFiles, p: &Path) -> String { s.add(vec![p.to_path_buf()]).unwrap().remove(0).token }
    fn expire(s: &KnowledgeFiles, token: &str) { s.0.lock().unwrap().map.get_mut(token).unwrap().since.wall -= TTL + Duration::from_secs(1); }

    #[test] fn only_picked_regular_text_files_are_admitted_and_read() {
        let d = tempdir();
        let ok = file(d.path(), "A longer name 2026.txt", b"hello\nworld\n");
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
        assert_eq!(got.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(), ["A longer name 2026.txt", "b.txt", "n.txt", "u.txt"]);
        assert_eq!(s.read(&got[0].token).unwrap(), "hello\nworld\n");
        for g in &got[1..] { assert!(s.read(&g.token).is_err(), "{}", g.name); }
        assert!(s.read("not-a-token").is_err());
    }
    #[test] fn cap_release_and_post_pick_changes() {
        let d = tempdir();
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
        let d = tempdir();
        let real = file(d.path(), "real.txt", b"secret");
        let sub = d.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        let link = d.path().join("link.txt");
        link_file(&real, &link).unwrap();
        let same_name = sub.join("real.txt");
        link_file(&real, &same_name).unwrap();
        let s = KnowledgeFiles::default();
        assert!(s.add(vec![link.clone(), same_name]).unwrap().is_empty());
        assert!(open_checked(&real).is_some() && open_checked(&link).is_none()); // O_NOFOLLOW, on Windows the final path
        let a = file(d.path(), "a.txt", b"one");
        let t = one(&s, &a);
        std::fs::remove_file(&a).unwrap();
        link_file(&real, &a).unwrap();
        assert!(s.read(&t).is_err());
    }
    #[test] fn another_file_at_the_picked_path_is_refused_on_the_handle() {
        let d = tempdir();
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
    #[test] fn a_swap_right_after_the_dialog_closed_is_refused() {
        let d = quiet_dir();
        let s = KnowledgeFiles::default();
        let wait = || std::thread::sleep(Duration::from_millis(50)); // file system clocks are coarse
        let a = file(d.path(), "a.txt", b"one");
        let other = file(d.path(), "other.txt", b"other");
        let sub = d.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        let c = file(&sub, "c.txt", b"c");
        let closed = closed_when(|closed| {
            let s = KnowledgeFiles::default();
            s.register(0, vec![a.clone(), c.clone()], closed).unwrap().len() == 2 && s.list(0, &sub, closed).is_ok()
        });
        let changed = |p: &Path| change_time(p).unwrap().unwrap();
        assert!(changed(&a) < closed && changed(&sub) < closed);
        wait();
        std::fs::rename(&other, &a).unwrap(); // an older file moved into the picked place
        assert!(changed(&a) > closed);
        assert!(s.register(0, vec![a.clone()], closed).unwrap().is_empty());
        assert_eq!(s.register(0, vec![a], later()).unwrap().len(), 1);
        // the folder on the way becomes a link to a folder with a file of that name
        let elsewhere = d.path().join("elsewhere");
        std::fs::rename(&sub, &elsewhere).unwrap();
        link_dir(&elsewhere, &sub).unwrap();
        assert!(s.register(0, vec![c.clone()], closed).unwrap().is_empty());
        assert!(s.list(0, &sub, closed).is_err());
        assert_eq!(s.register(0, vec![c], later()).unwrap().len(), 1);
    }
    #[test] fn a_swap_behind_a_link_on_the_way_is_refused() {
        let wait = || std::thread::sleep(Duration::from_millis(50));
        // picked: links/one/c.txt; one -> hop/two -> shared/a/sub. The links stay as they are.
        for part in ["shared/a", "hop/two"] {
            let d = quiet_dir();
            let s = KnowledgeFiles::default();
            for dir in ["links", "shared/a/sub", "old/sub"] { std::fs::create_dir_all(d.path().join(dir)).unwrap(); }
            file(&d.path().join("shared/a/sub"), "c.txt", b"picked");
            file(&d.path().join("old/sub"), "c.txt", b"another");
            // `two` lies in its own folder, so that a change of it does not show on `links`
            std::fs::create_dir(d.path().join("hop")).unwrap();
            link_dir(d.path().join("shared/a/sub"), d.path().join("hop/two")).unwrap();
            link_dir(d.path().join("hop/two"), d.path().join("links/one")).unwrap();
            let picked = d.path().join("links/one/c.txt");
            let closed = closed_when(|closed| {
                let s = KnowledgeFiles::default();
                s.register(0, vec![picked.clone()], closed).unwrap().len() == 1 && s.list(0, &d.path().join("links/one"), closed).is_ok()
            });
            wait();
            if part == "shared/a" {
                std::fs::rename(d.path().join("shared/a"), d.path().join("shared/b")).unwrap();
                std::fs::rename(d.path().join("old"), d.path().join("shared/a")).unwrap();
            } else {
                link_dir(d.path().join("old/sub"), d.path().join("hop/new")).unwrap();
                #[cfg(windows)]
                std::fs::remove_dir(d.path().join("hop/two")).unwrap();
                std::fs::rename(d.path().join("hop/new"), d.path().join("hop/two")).unwrap();
            }
            assert_eq!(std::fs::read(&picked).unwrap(), b"another");
            assert!(s.register(0, vec![picked.clone()], closed).unwrap().is_empty(), "{part}");
            assert!(s.list(0, &d.path().join("links/one"), closed).is_err(), "{part}");
            assert_eq!(s.register(0, vec![picked], later()).unwrap().len(), 1);
        }
    }
    #[test] fn one_read_of_a_token_at_a_time() {
        let d = tempdir();
        let s = KnowledgeFiles::default();
        let t = one(&s, &file(d.path(), "a.txt", b"one"));
        let got = s.read_with(&t, |p, id| { assert!(s.read(&t).is_err()); read_picked(p, id) });
        assert_eq!(got.unwrap(), "one");
        assert!(s.read_with(&t, |_, _| Err("x".into())).is_err());
        assert_eq!(s.read(&t).unwrap(), "one"); // a failed read does not block the next
    }
    #[test] fn refused_files_are_counted() {
        let f = |n: &str| PickedFile { token: n.into(), name: n.into() };
        assert_eq!(PickedFiles::of(3, vec![f("a")]).refused, 2);
        assert_eq!(PickedFiles::of(0, Vec::new()).refused, 0);
    }
    #[test] fn hardlinks_are_refused_at_pick_and_when_added_later() {
        let d = tempdir();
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
        let d = tempdir();
        let s = KnowledgeFiles::default();
        let sub = d.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        file(&sub, "c.txt", b"x");
        let via = d.path().join("via");
        link_dir(&sub, &via).unwrap();
        assert!(admit_in(&via, "c.txt").is_none() && admit_in(&sub, "c.txt").is_some()); // a listed folder that became a link
        let t = one(&s, &via.join("c.txt"));
        let (path, id) = s.granted(&t).unwrap();
        assert_eq!(path, std::fs::canonicalize(sub.join("c.txt")).unwrap());
        assert_eq!(s.read(&t).unwrap(), "x");
        // The stored directory becomes a symlink to the same file: the file is the same one, only the path is no longer canonical.
        let moved = d.path().join("moved");
        std::fs::rename(&sub, &moved).unwrap();
        link_dir(&moved, &sub).unwrap();
        assert_eq!(open_checked(&moved.join("c.txt")).unwrap().1, id);
        assert_eq!(open_checked(&path).is_some(), cfg!(unix)); // Windows already sees it on the handle
        assert!(s.read(&t).is_err());
    }
    #[cfg(unix)]
    #[test] fn a_fifo_never_blocks() {
        use std::os::unix::ffi::OsStrExt;
        let d = tempdir();
        let p = d.path().join("pipe.txt");
        let c = std::ffi::CString::new(p.as_os_str().as_bytes()).unwrap();
        // SAFETY: `c` is a valid NUL-terminated path for the duration of the call.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || { let _ = tx.send(open_checked(&p).is_none()); });
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(true)); // a blocking open would time out
    }
    #[test] fn expired_tokens_are_refused_and_free_their_slot() {
        let d = tempdir();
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
        let d = tempdir();
        let s = KnowledgeFiles::default();
        let a = file(d.path(), "a.txt", b"one");
        let t = one(&s, &a);
        assert_eq!(s.read(&t).unwrap(), "one");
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
        let d = tempdir();
        let s = KnowledgeFiles::default();
        let paths: Vec<_> = (0..4).map(|i| file(d.path(), &format!("f{i}.txt"), b"x")).collect();
        let got = s.add(paths.clone()).unwrap();
        s.begin(&[got[2].token.clone(), "unknown".into()]).unwrap();
        assert_eq!(got.iter().map(|g| s.read(&g.token).is_ok()).collect::<Vec<_>>(), [false, false, true, false]);
        s.begin(&[]).unwrap();
        assert_eq!(s.add(paths).unwrap().len(), MAX_FILES);
    }
    #[test] fn a_dialog_left_open_across_a_newer_pick_registers_nothing() {
        let d = tempdir();
        let s = KnowledgeFiles::default();
        let a = file(d.path(), "a.txt", b"x");
        let old = s.begin(&[]).unwrap();
        let new = s.begin(&[]).unwrap();
        assert!(s.register(old, vec![a.clone()], later()).unwrap().is_empty());
        assert!(s.list(old, d.path(), later()).unwrap().is_none());
        assert_eq!(s.register(new, vec![a], later()).unwrap().len(), 1);
    }
    #[test] fn every_part_of_the_identity_counts() {
        let d = tempdir();
        let s = KnowledgeFiles::default();
        let a = file(d.path(), "a.txt", b"one");
        let t = one(&s, &a);
        let (path, id) = s.granted(&t).unwrap();
        assert_eq!(id.created, std::fs::metadata(&a).unwrap().created().ok());
        #[cfg(any(windows, target_os = "macos"))] // NTFS and APFS: nothing has to be held open
        assert!(id.stable);
        assert!(read_picked(&path, id).is_ok());
        assert!(read_picked(&path, FileId { created: Some(SystemTime::UNIX_EPOCH), ..id }).is_err()); // a reused number
        assert!(read_picked(&path, FileId { file: id.file ^ 1, ..id }).is_err());
        assert!(read_picked(&path, FileId { volume: id.volume ^ 1, ..id }).is_err());
    }
    #[test] fn a_file_without_a_stable_identity_is_held_open_with_its_grant() {
        let d = tempdir();
        let a = file(d.path(), "a.txt", b"one");
        let (handle, id) = open_checked(&a).unwrap();
        assert!(Pin::new(handle, &FileId { stable: true, ..id }).0.is_none());
        let (handle, _) = open_checked(&a).unwrap();
        let pin = Pin::new(handle, &FileId { stable: false, ..id });
        std::fs::remove_file(&a).unwrap(); // holding it does not stop the user from deleting it ...
        #[cfg(unix)]
        { // ... and its number stays taken
            use std::os::unix::fs::MetadataExt;
            assert_eq!(u128::from(pin.0.as_ref().unwrap().metadata().unwrap().ino()), id.file);
        }
        assert!(pin.0.is_some());
    }
    #[test] fn a_folder_lists_only_its_own_pickable_files() {
        let d = tempdir();
        let outside = tempdir();
        let secret = file(outside.path(), "secret.txt", b"secret");
        for (name, bytes) in [("b.md", &b"b"[..]), ("A.txt", b"a"), ("c.txt", b"c"), ("empty.txt", b""), ("d.pdf", b"x"), (".hidden.txt", b"x")] { file(d.path(), name, bytes); }
        link_file(&secret, d.path().join("link.txt")).unwrap();
        std::fs::hard_link(&secret, d.path().join("hard.txt")).unwrap();
        let sub = d.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        file(&sub, "deep.txt", b"x");
        let s = KnowledgeFiles::default();
        let list = s.list(0, d.path(), later()).unwrap().unwrap();
        assert_eq!((list.files.clone(), list.more), (vec!["A.txt".to_string(), "b.md".into(), "c.txt".into()], true)); // link, second name and empty file: not listed, and said
        assert!(s.read(&list.token).is_err()); // the list itself reads nothing
        // names that were not offered never become a grant, whatever they point at
        let got = s.tick(&list.token, &["c.txt", "A.txt", "link.txt", "empty.txt", "sub/deep.txt", "../secret.txt"]).unwrap();
        assert_eq!(got.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(), ["A.txt", "c.txt"]);
        assert_eq!(s.read(&got[1].token).unwrap(), "c");
        assert!(s.tick(&list.token, &["b.md"]).is_err()); // one answer per list
        assert!(s.list(0, &d.path().join("gone"), later()).is_err());
    }
    #[test] fn long_folders_are_cut_and_say_so() {
        let d = tempdir();
        for i in 0..4 { file(d.path(), &format!("f{i}.txt"), b"x"); }
        let look = |entries, listed| { let (files, more) = list_folder(d.path(), later(), entries, listed).unwrap(); (files.len(), more) };
        assert_eq!(look(4, 4), (4, false));
        assert_eq!(look(4, 3), (3, true));
        assert_eq!(look(3, 4), (3, true));
        file(d.path(), ".hidden.txt", b"x");
        file(d.path(), "x.pdf", b"x");
        assert_eq!(look(9, 9), (4, false));
        file(d.path(), "özet.md", b"x"); // a name the reader does not take
        assert_eq!(look(9, 9), (4, true));
    }
    #[test] fn a_ticked_file_must_still_be_the_listed_one_and_respects_the_cap() {
        let d = tempdir();
        for i in 0..6 { file(d.path(), &format!("f{i}.txt"), b"x"); }
        let s = KnowledgeFiles::default();
        let list = s.list(0, d.path(), later()).unwrap().unwrap();
        file(d.path(), "new.txt", b"another file");
        std::fs::rename(d.path().join("new.txt"), d.path().join("f0.txt")).unwrap();
        let got = s.tick(&list.token, &["f0.txt", "f1.txt"]).unwrap();
        assert_eq!(got.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(), ["f1.txt"]);
        let list = s.list(0, d.path(), later()).unwrap().unwrap();
        assert_eq!(s.tick(&list.token, &["f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt"]).unwrap().len(), 3); // one slot was taken
    }
    #[test] fn a_folder_list_ends_with_release_expiry_or_a_new_pick() {
        let d = tempdir();
        file(d.path(), "a.txt", b"x");
        let s = KnowledgeFiles::default();
        let ends: [&dyn Fn(&str); 3] = [&|t| s.release(t), &|_| { s.begin(&[]).unwrap(); },
            &|_| s.0.lock().unwrap().folder.as_mut().unwrap().since.wall -= TTL + Duration::from_secs(1)];
        for end in ends {
            let list = s.list(s.newest(), d.path(), later()).unwrap().unwrap();
            end(&list.token);
            assert!(s.tick(&list.token, &["a.txt"]).is_err());
        }
        // a newer pick between the tick and the file work wins
        let list = s.list(s.newest(), d.path(), later()).unwrap().unwrap();
        let (pick, files) = s.take_folder(&list.token, &["a.txt".into()]).unwrap();
        s.begin(&[]).unwrap();
        assert!(s.choose(pick, files).unwrap().is_empty());
    }
    #[test] fn a_stalled_file_ends_the_request_and_its_grant() { run(async {
        let d = tempdir();
        let s = KnowledgeFiles::default();
        let a = file(d.path(), "a.txt", b"one");
        let short = Duration::from_millis(50);
        let stall = || std::thread::sleep(Duration::from_millis(400));
        let t = one(&s, &a);
        assert_eq!(s.read_within(IO_LIMIT, t.clone(), read_picked).await.unwrap(), "one");
        let begun = Instant::now();
        assert!(s.read_within(short, t.clone(), move |p, id| { stall(); read_picked(p, id) }).await.is_err());
        assert!(begun.elapsed() < Duration::from_millis(350));
        assert!(s.read(&t).is_err());
        // a pick that comes back late fills no slot
        let pick = s.begin(&[]).unwrap();
        let (done, late) = std::sync::mpsc::channel();
        let paths = vec![a];
        assert!(s.work(pick, short, move |files| { stall(); let out = files.register(pick, paths, later()); done.send(out.as_ref().unwrap().len()).unwrap(); out }).await.is_err());
        assert_eq!(late.recv_timeout(Duration::from_secs(5)), Ok(0));
    }) }
    #[test] fn expired_grants_go_without_being_asked_for() { run(async {
        let d = tempdir();
        let s = KnowledgeFiles::default();
        let (a, b) = (file(d.path(), "a.txt", b"x"), file(d.path(), "b.txt", b"x"));
        let (old, young) = (one(&s, &a), one(&s, &b));
        expire(&s, &old);
        s.clone().sweep_after(Duration::from_millis(1)).await;
        assert_eq!(s.0.lock().unwrap().map.keys().cloned().collect::<Vec<_>>(), [young]);
    }) }
}
