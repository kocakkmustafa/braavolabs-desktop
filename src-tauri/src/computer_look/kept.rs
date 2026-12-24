//! The pictures an agent saw, for the report of its run: the redacted bytes that were sent, only on this
//! computer. One folder per account, readable by this user alone, gone after [`DAYS`], when the owner
//! deletes them, and when this computer is forgotten.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::computer_executor::key::Owner;

const FOLDER: &str = "computer-looks";
pub const DAYS: u64 = 30;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub number: u32,
    /// When the step that looked began, as the server names it.
    pub attempt: String,
}

fn of_account(config: &Path, owner: &Owner) -> PathBuf {
    let who = serde_json::json!([owner.api, owner.tenant_id, owner.user_id]).to_string();
    config.join(FOLDER).join(crate::computer_dispatch::hex(&Sha256::digest(who.as_bytes())))
}

/// A run id becomes the name of a folder.
fn of_run(config: &Path, owner: &Owner, run_id: &str) -> Option<PathBuf> {
    crate::computer_executor::row_id(run_id).then(|| of_account(config, owner).join(run_id))
}

/// `<milliseconds of the attempt>-<number>`: only digits.
fn id_of(attempt: &str, number: u32) -> Option<String> {
    let at: String = attempt.chars().filter(char::is_ascii_digit).collect();
    ((14..=20).contains(&at.len()) && (1..=100).contains(&number)).then(|| format!("{at}-{number}"))
}

fn is_id(id: &str) -> bool {
    id.split_once('-').is_some_and(|(at, n)| (14..=20).contains(&at.len()) && (1..=3).contains(&n.len()) && format!("{at}{n}").bytes().all(|b| b.is_ascii_digit()))
}

fn private(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    Ok(())
}

pub fn save(config: &Path, owner: &Owner, run_id: &str, attempt: &str, number: u32, png: &[u8]) -> std::io::Result<()> {
    let bad = || std::io::Error::other("no such run");
    let (dir, id) = (of_run(config, owner, run_id).ok_or_else(bad)?, id_of(attempt, number).ok_or_else(bad)?);
    private(&config.join(FOLDER))?;
    private(&of_account(config, owner))?;
    private(&dir)?;
    // Made for this user alone (0600), whole or not at all, and never over another one.
    let mut file = tempfile::NamedTempFile::new_in(&dir)?;
    file.write_all(png)?;
    file.persist_noclobber(dir.join(format!("{id}.png")))?;
    Ok(())
}

pub fn list(config: &Path, owner: &Owner, run_id: &str) -> Vec<Entry> {
    let Some(dir) = of_run(config, owner, run_id) else { return vec![] };
    let mut all: Vec<Entry> = fs::read_dir(dir).into_iter().flatten().flatten().filter_map(|e| {
        let id = e.file_name().to_str()?.strip_suffix(".png").filter(|id| is_id(id))?.to_owned();
        let (attempt, number) = id.split_once('-').map(|(a, n)| (a.to_owned(), n.parse().ok()))?;
        Some(Entry { number: number?, attempt, id })
    }).collect();
    all.sort_by(|a, b| (&a.attempt, a.number).cmp(&(&b.attempt, b.number)));
    all
}

pub fn read(config: &Path, owner: &Owner, run_id: &str, id: &str) -> Option<Vec<u8>> {
    let file = of_run(config, owner, run_id).filter(|_| is_id(id))?.join(format!("{id}.png"));
    // Only what this app wrote itself: no link to another file.
    fs::symlink_metadata(&file).ok().filter(|m| m.is_file() && m.len() <= 512 * 1024)?;
    fs::read(file).ok()
}

fn gone(dir: &Path) -> bool {
    match fs::remove_dir_all(dir) {
        Ok(()) => true,
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// `false`: something is still there.
pub fn delete(config: &Path, owner: &Owner, run_id: &str) -> bool {
    of_run(config, owner, run_id).is_some_and(|dir| gone(&dir))
}

/// This computer is forgotten.
pub fn forget(config: &Path, owner: &Owner) -> bool {
    gone(&of_account(config, owner))
}

/// Everything older than [`DAYS`], of every account. A file from the future is of no known age and goes too.
pub fn sweep(config: &Path, now: SystemTime) {
    let inside = |dir: PathBuf| fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).collect::<Vec<_>>();
    for account in inside(config.join(FOLDER)) {
        for run in inside(account) {
            for file in inside(run.clone()) {
                let age = fs::symlink_metadata(&file).and_then(|m| m.modified()).ok().and_then(|t| now.checked_add(Duration::from_secs(86_400))?.duration_since(t).ok());
                if age.map_or(true, |age| age > Duration::from_secs((DAYS + 1) * 86_400)) {
                    let _ = fs::remove_file(file);
                }
            }
            let _ = fs::remove_dir(run); // only when it is empty
        }
    }
}
