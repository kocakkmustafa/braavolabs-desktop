//! BRA-532/BRA-533 (SOH-11 c, EK1-02 b): native file grant for the knowledge
//! picker. The webview may lack `showOpenFilePicker` (WKWebView, WebKitGTK), so
//! the user picks individual files in the Tauri dialog here. The webview only
//! ever receives an opaque token and a display name, never a path; reading is by
//! token, one bounded file at a time. Nothing is enumerated and no directory is
//! walked: only the files the user ticked in the OS dialog can ever be read.
use std::{collections::HashMap, io::Read, path::{Path, PathBuf}, sync::Mutex, time::{Duration, Instant}};
use serde::Serialize;
use tauri::{AppHandle, State};

pub const MAX_FILES: usize = 4;
pub const MAX_BYTES: u64 = 65_536;
/// Same life as a platform selection (30 minutes); stale tokens free their slot.
const TTL: Duration = Duration::from_secs(30 * 60);

struct Picked { path: PathBuf, name: String, at: Instant }
#[derive(Default)]
pub struct KnowledgeFiles(Mutex<(u64, HashMap<String, Picked>)>);

#[derive(Serialize, Debug, PartialEq)]
pub struct PickedFile { pub token: String, pub name: String }

/// Same name rule as the #185 reader (`^[\w -]{1,100}\.(txt|md)$`, ASCII `\w`).
fn name_ok(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    (ext.eq_ignore_ascii_case("txt") || ext.eq_ignore_ascii_case("md"))
        && (1..=100).contains(&stem.chars().count())
        && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == ' ')
}

#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}
#[cfg(not(unix))]
fn same_file(_: &std::fs::Metadata, _: &std::fs::Metadata) -> bool { true }

/// A regular file (never a symlink or directory) inside the size limit.
fn admit(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?.to_string();
    if !name_ok(&name) { return None; }
    let meta = std::fs::symlink_metadata(path).ok()?;
    (meta.is_file() && meta.len() > 0 && meta.len() <= MAX_BYTES).then_some(name)
}

/// Reads the picked file: regular, same inode as checked, 1..=64 KiB, strict
/// UTF-8, non-blank, no NUL. Any doubt is an error and the webview sends nothing.
fn read_bounded(path: &Path) -> Result<String, String> {
    let before = std::fs::symlink_metadata(path).map_err(|_| "file not available")?;
    if !before.is_file() { return Err("file not available".into()); }
    let file = std::fs::File::open(path).map_err(|_| "file not available")?;
    let meta = file.metadata().map_err(|_| "file not available")?;
    if !meta.is_file() || !same_file(&before, &meta) { return Err("file not available".into()); }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|_| "file not available")?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_BYTES { return Err("file not available".into()); }
    let text = String::from_utf8(bytes).map_err(|_| "file not available")?;
    if text.trim().is_empty() || text.contains('\0') { return Err("file not available".into()); }
    Ok(text)
}

impl KnowledgeFiles {
    fn prune(map: &mut HashMap<String, Picked>) { map.retain(|_, p| p.at.elapsed() < TTL); }
    /// Registers admitted paths up to the free slots; returns their tokens.
    fn register(&self, paths: Vec<PathBuf>) -> Result<Vec<PickedFile>, String> {
        let mut guard = self.0.lock().map_err(|_| "state poisoned")?;
        let (counter, map) = &mut *guard;
        Self::prune(map);
        let mut out = Vec::new();
        for path in paths {
            if map.len() >= MAX_FILES { break; }
            let Some(name) = admit(&path) else { continue };
            *counter += 1;
            let salt = { use std::hash::{BuildHasher, Hasher}; let mut h = std::collections::hash_map::RandomState::new().build_hasher(); h.write_u64(*counter); h.finish() };
            let token = format!("{salt:016x}{counter:08x}");
            map.insert(token.clone(), Picked { path, name: name.clone(), at: Instant::now() });
            out.push(PickedFile { token, name });
        }
        Ok(out)
    }
    fn read(&self, token: &str) -> Result<String, String> {
        let (path, name) = {
            let mut guard = self.0.lock().map_err(|_| "state poisoned")?;
            Self::prune(&mut guard.1);
            let p = guard.1.get(token).ok_or("file not available")?;
            (p.path.clone(), p.name.clone())
        };
        // The file must still be the one admitted (name rule and kind re-checked).
        if admit(&path).as_deref() != Some(name.as_str()) { return Err("file not available".into()); }
        read_bounded(&path)
    }
    fn release(&self, token: &str) { if let Ok(mut g) = self.0.lock() { g.1.remove(token); } }
}

/// Opens the OS dialog (non-blocking show + oneshot, as native_confirm) for
/// individual `.txt` / `.md` files. Cancel yields an empty list.
#[tauri::command]
pub async fn knowledge_pick_files(
    app: AppHandle, window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>,
) -> Result<Vec<PickedFile>, String> {
    use tauri_plugin_dialog::DialogExt;
    if window.label() != crate::MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().set_parent(&window)
        .add_filter("Text and Markdown", &["txt", "md"])
        .pick_files(move |files| { let _ = tx.send(files); });
    let picked = rx.await.ok().flatten().unwrap_or_default();
    let paths = picked.into_iter().filter_map(|f| f.into_path().ok()).collect();
    state.register(paths)
}

#[tauri::command]
pub fn knowledge_read_file(window: tauri::WebviewWindow, state: State<'_, KnowledgeFiles>, token: String) -> Result<String, String> {
    if window.label() != crate::MAIN_WINDOW_LABEL { return Err("Main window required".into()); }
    state.read(&token)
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
    use std::io::Write;
    fn file(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let p = dir.join(name); std::fs::File::create(&p).unwrap().write_all(bytes).unwrap(); p
    }
    #[test] fn name_rule_matches_the_reader() {
        for ok in ["a.txt", "Notes 1.md", "x_y-z.MD"] { assert!(name_ok(ok), "{ok}"); }
        for bad in [".txt", "a.pdf", "a", "ü.txt", "a/b.txt", "a.txt.exe", &format!("{}.md", "x".repeat(101))] { assert!(!name_ok(bad), "{bad}"); }
    }
    #[test] fn only_picked_regular_text_files_are_admitted_and_read() {
        let d = tempfile::tempdir().unwrap();
        let ok = file(d.path(), "a.txt", b"hello\nworld\n");
        let big = file(d.path(), "big.md", &vec![b'x'; 65_537]);
        let empty = file(d.path(), "e.txt", b"");
        let blank = file(d.path(), "b.txt", b" \n ");
        let nul = file(d.path(), "n.txt", b"a\0b");
        let bad8 = file(d.path(), "u.txt", &[0xff, 0xfe]);
        let pdf = file(d.path(), "p.pdf", b"x");
        let s = KnowledgeFiles::default();
        let got = s.register(vec![d.path().to_path_buf(), big.clone(), empty, pdf, ok.clone(), blank.clone(), nul.clone(), bad8.clone()]).unwrap();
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
        let got = s.register(paths.clone()).unwrap();
        assert_eq!(got.len(), MAX_FILES);
        assert!(s.register(vec![paths[5].clone()]).unwrap().is_empty()); // full
        s.release(&got[0].token);
        assert!(s.read(&got[0].token).is_err());
        assert_eq!(s.register(vec![paths[5].clone()]).unwrap().len(), 1); // slot freed
        // grown past the limit after the pick: refused at read time
        std::fs::write(&paths[1], vec![b'x'; 65_537]).unwrap();
        assert!(s.read(&got[1].token).is_err());
        // deleted after the pick
        std::fs::remove_file(&paths[2]).unwrap();
        assert!(s.read(&got[2].token).is_err());
    }
    #[cfg(unix)]
    #[test] fn symlinks_are_refused_at_pick_and_after_a_swap() {
        let d = tempfile::tempdir().unwrap();
        let real = file(d.path(), "real.txt", b"secret");
        let link = d.path().join("link.txt"); std::os::unix::fs::symlink(&real, &link).unwrap();
        let s = KnowledgeFiles::default();
        assert!(s.register(vec![link.clone()]).unwrap().is_empty());
        let a = file(d.path(), "a.txt", b"one");
        let got = s.register(vec![a.clone()]).unwrap();
        std::fs::remove_file(&a).unwrap(); std::os::unix::fs::symlink(&real, &a).unwrap();
        assert!(s.read(&got[0].token).is_err());
    }
    #[test] fn expired_tokens_free_their_slot() {
        let d = tempfile::tempdir().unwrap();
        let s = KnowledgeFiles::default();
        let got = s.register(vec![file(d.path(), "a.txt", b"x")]).unwrap();
        s.0.lock().unwrap().1.get_mut(&got[0].token).unwrap().at = Instant::now().checked_sub(TTL + Duration::from_secs(1)).unwrap();
        assert!(s.read(&got[0].token).is_err());
    }
}
