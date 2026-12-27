// Only line ranges and an opaque snapshot leave the host. Never accept a
// webview patch. The native prompt and index update independently reconstruct it.
use super::{publish, ActionDetail};
use sha2::{Digest, Sha256};
use std::{io::Write, path::Path};

const INVALID: &str = "HUNK_UNAVAILABLE";
const STALE: &str = "HUNK_CHANGED";

#[derive(serde::Serialize)]
pub struct Inventory {
    snapshot: String,
    ranges: Vec<String>,
}

fn git(root: &str, args: &[&str]) -> Result<String, String> {
    let out = publish::run_git(root, args).map_err(|_| INVALID)?;
    if !out.ok || out.stdout.contains('\u{fffd}') {
        return Err(INVALID.into());
    }
    Ok(out.stdout)
}

struct Review {
    root: String,
    header: String,
    hunks: Vec<String>,
    inventory: Inventory,
}

fn read(cwd: &str, file: &str) -> Result<Review, String> {
    super::check_git_cwd(cwd)?;
    publish::validate_publish_files(&[file.to_string()]).map_err(|_| INVALID)?;
    if !file
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
        || file
            .split('/')
            .any(|p| p.is_empty() || p == "." || p.eq_ignore_ascii_case(".git"))
        || !publish::exec_config_clean(cwd)
    {
        return Err(INVALID.into());
    }
    let raw = git(cwd, &["rev-parse", "--show-toplevel"])?;
    let root = raw.strip_suffix('\n').ok_or(INVALID)?.to_string();
    let canonical = Path::new(&root).canonicalize().map_err(|_| INVALID)?;
    if root.trim() != root
        || !Path::new(cwd)
            .canonicalize()
            .map_err(|_| INVALID)?
            .starts_with(&canonical)
        || !publish::exec_config_clean(&root)
    {
        return Err(INVALID.into());
    }
    let index_path = canonical.join(".git/index");
    if index_path.canonicalize().map_err(|_| INVALID)? != index_path
        || git(&root, &["rev-parse", "--git-path", "index"])?.trim() != ".git/index"
    {
        return Err(INVALID.into());
    }
    super::check_git_cwd(&root)?;
    let path = Path::new(&root).join(file);
    let meta = path.symlink_metadata().map_err(|_| INVALID)?;
    if !meta.is_file()
        || meta.len() > 524288
        || path.canonicalize().map_err(|_| INVALID)? != canonical.join(file)
    {
        return Err(INVALID.into());
    }
    let head = git(&root, &["rev-parse", "HEAD"])?;
    let index = git(
        &root,
        &["--literal-pathspecs", "ls-files", "--stage", "--", file],
    )?;
    if index.lines().count() != 1
        || !index.starts_with("100")
        || !index.ends_with(&format!(" 0\t{file}\n"))
    {
        return Err(INVALID.into());
    }
    let diff = git(
        &root,
        &[
            "--literal-pathspecs",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--full-index",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--unified=3",
            "--",
            file,
        ],
    )?;
    let mut lines = diff.split_inclusive('\n');
    let header: String = lines.by_ref().take(4).collect();
    if !header.starts_with(&format!("diff --git a/{file} b/{file}\nindex "))
        || !header.ends_with(&format!("\n--- a/{file}\n+++ b/{file}\n"))
        || diff.len() > 1048576
    {
        return Err(INVALID.into());
    }
    let mut hunks: Vec<String> = vec![];
    let mut ranges = vec![];
    for line in lines {
        if let Some(rest) = line.strip_prefix("@@ -") {
            let (range, _) = rest.split_once(" @@").ok_or(INVALID)?;
            if !range
                .bytes()
                .all(|b| b.is_ascii_digit() || b", +".contains(&b))
                || ranges.len() >= 100
            {
                return Err(INVALID.into());
            }
            ranges.push(format!("-{range}"));
            hunks.push(format!("@@ -{range} @@\n"));
        } else {
            hunks.last_mut().ok_or(INVALID)?.push_str(line);
        }
    }
    if hunks.is_empty() {
        return Err(INVALID.into());
    }
    let bytes = std::fs::read(path).map_err(|_| INVALID)?;
    let mut hash = Sha256::new();
    for part in [
        root.as_bytes(),
        head.as_bytes(),
        index.as_bytes(),
        diff.as_bytes(),
        &bytes,
    ] {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part);
    }
    let inventory = Inventory {
        snapshot: format!("{:x}", hash.finalize()),
        ranges,
    };
    Ok(Review {
        root,
        header,
        hunks,
        inventory,
    })
}

fn selected(detail: &ActionDetail) -> Result<(Review, usize), String> {
    let r = read(
        detail.cwd.as_deref().ok_or(INVALID)?,
        detail.path.as_deref().ok_or(INVALID)?,
    )?;
    let n = detail
        .title
        .as_deref()
        .ok_or(INVALID)?
        .parse::<usize>()
        .map_err(|_| INVALID)?;
    if detail.body.as_ref() != Some(&r.inventory.snapshot) || n >= r.hunks.len() {
        return Err(STALE.into());
    }
    Ok((r, n))
}

pub(super) fn dialog(detail: &ActionDetail) -> Result<String, String> {
    let (r, n) = selected(detail)?;
    let body = format!(
        "Stage this hunk only (Git index). No commit or push.\nRepository: {}\nFile: {}\n{}",
        r.root,
        detail.path.as_deref().ok_or(INVALID)?,
        r.hunks[n]
    );
    if body.chars().count() > super::DIALOG_MAX_CHARS
        || super::redact(&body) != body
        || r.root.chars().any(char::is_control)
        || body.chars().any(|c| {
            (c.is_control() && c != '\n' && c != '\t')
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
    {
        return Err(INVALID.into());
    }
    Ok(body)
}

#[tauri::command]
pub async fn git_hunks(
    window: tauri::WebviewWindow,
    cwd: String,
    file: String,
) -> Result<Inventory, String> {
    if window.label() != super::MAIN_WINDOW_LABEL {
        return Err(INVALID.into());
    }
    tauri::async_runtime::spawn_blocking(move || read(&cwd, &file).map(|r| r.inventory))
        .await
        .map_err(|_| INVALID)?
}

fn stage(
    detail: &ActionDetail,
    install: impl FnOnce(tempfile::TempPath, &Path) -> Result<(), String>,
) -> Result<(), String> {
    let (r, n) = selected(detail)?;
    let index = Path::new(&r.root).join(".git/index");
    let lock = index.with_extension("lock");
    let mut handle = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&lock)
        .map_err(|_| STALE)?;
    let lock = tempfile::TempPath::try_from_path(lock).map_err(|_| INVALID)?;
    // Build an alternate index under Git's exclusive index.lock. Keep the
    // original untouched until the final session and content checks.
    let scratch = tempfile::tempdir().map_err(|_| INVALID)?;
    let alternate = scratch.path().join("index");
    let original = std::fs::read(&index).map_err(|_| INVALID)?;
    std::fs::write(&alternate, &original).map_err(|_| INVALID)?;
    selected(detail)?;
    let mut patch = tempfile::NamedTempFile::new().map_err(|_| INVALID)?;
    let (old, new) = r.inventory.ranges[n].split_once(" +").ok_or(INVALID)?;
    let line = old
        .trim_start_matches('-')
        .split(',')
        .next()
        .ok_or(INVALID)?;
    let length = new
        .split_once(',')
        .map(|(_, count)| format!(",{count}"))
        .unwrap_or_default();
    let (_, body) = r.hunks[n].split_once('\n').ok_or(INVALID)?;
    // Earlier, unselected insertions must not offset a repeated context.
    write!(patch, "{}@@ {old} +{line}{length} @@\n{body}", r.header).map_err(|_| INVALID)?;
    let out = publish::run_git_with(
        &r.root,
        &[
            "apply",
            "--cached",
            "--whitespace=nowarn",
            "--",
            patch.path().to_str().ok_or(INVALID)?,
        ],
        &[("GIT_INDEX_FILE", alternate.to_str().ok_or(INVALID)?)],
        None,
    )
    .map_err(|_| INVALID)?;
    if !out.ok {
        return Err(STALE.into());
    }
    let prepared = std::fs::read(alternate).map_err(|_| INVALID)?;
    handle.write_all(&prepared).map_err(|_| INVALID)?;
    handle.sync_all().map_err(|_| INVALID)?;
    drop(handle);
    selected(detail)?;
    if std::fs::read(&index).map_err(|_| INVALID)? != original
        || !lock.symlink_metadata().map_err(|_| INVALID)?.is_file()
        || std::fs::read(&lock).map_err(|_| INVALID)? != prepared
    {
        return Err(STALE.into());
    }
    install(lock, &index)
}

fn replace(lock: tempfile::TempPath, index: &Path) -> Result<(), String> {
    lock.persist(index).map_err(|_| STALE.into())
}

#[tauri::command]
pub async fn git_stage_hunk(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    token: String,
    detail: ActionDetail,
) -> Result<(), String> {
    if window.label() != super::MAIN_WINDOW_LABEL {
        return Err(INVALID.into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let gov = app.state::<super::Governance>();
        let stamp = gov
            .0
            .lock()
            .map_err(|_| INVALID)?
            .tokens
            .get(&token)
            .ok_or(STALE)?
            .stamp;
        super::spend_publish_token(
            &app,
            &token,
            "git.stage",
            &detail,
            0,
            "stage one reviewed hunk",
            super::publish::PubErr::Unknown,
        )
        .map_err(|_| "invalid or already-spent token".to_string())?;
        stage(&detail, |lock, index| {
            let gate = gov.0.try_lock().map_err(|_| INVALID)?;
            if !gate.scope.current(stamp, false) {
                return Err(STALE.into());
            }
            replace(lock, index)
        })
    })
    .await
    .map_err(|_| INVALID)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hunks_preserve_other_edits_and_reject_stale_content() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().to_str().unwrap();
        let path = d.path().join("a.txt");
        let base =
            (1..=30).map(|i| format!("line {i}\n")).collect::<String>() + &"repeat\n".repeat(20);
        git(dir, &["init", "-q"]).unwrap();
        std::fs::write(&path, &base).unwrap();
        git(dir, &["add", "a.txt"]).unwrap();
        git(
            dir,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-qm",
                "base",
            ],
        )
        .unwrap();
        let first = base.replace("line 2\n", "first\nextra\n");
        let both = first.replace("line 28\n", "last\n");
        std::fs::write(&path, &both).unwrap();
        let r = read(dir, "a.txt").unwrap();
        assert_eq!(r.hunks.len(), 2);
        let detail = ActionDetail {
            cwd: Some(dir.into()),
            path: Some("a.txt".into()),
            title: Some("1".into()),
            body: Some(r.inventory.snapshot),
            ..Default::default()
        };
        let prompt = dialog(&detail).unwrap();
        assert!(prompt.contains("+last") && !prompt.contains("+first"));
        std::fs::write(&path, both.replace("first", "other")).unwrap();
        assert!(stage(&detail, replace).is_err());
        assert_eq!(git(dir, &["show", ":a.txt"]).unwrap(), base);
        std::fs::write(&path, &both).unwrap();
        assert!(stage(&detail, |_, _| Err(STALE.into())).is_err());
        assert_eq!(git(dir, &["show", ":a.txt"]).unwrap(), base);
        stage(&detail, replace).unwrap();
        assert!(matches!(
            publish::commit_on_new_branch(dir, "test-branch", "test", "", &["a.txt".into()], &"0".repeat(64)),
            Err(publish::PubErr::ChangesChanged)
        ));
        assert_eq!(
            git(dir, &["show", ":a.txt"]).unwrap(),
            base.replace("line 28\n", "last\n")
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), both);
        assert!(stage(&detail, replace).is_err());
        let repeated = both.replacen("repeat\n", &("repeat\n".repeat(8) + "chosen\n"), 1);
        std::fs::write(&path, &repeated).unwrap();
        let again = read(dir, "a.txt").unwrap();
        assert_eq!(again.hunks.len(), 2);
        let next = ActionDetail {
            body: Some(again.inventory.snapshot),
            ..detail
        };
        stage(&next, replace).unwrap();
        assert_eq!(
            git(dir, &["show", ":a.txt"]).unwrap(),
            repeated.replace("first\nextra\n", "line 2\n")
        );
        assert!(read(dir, "../a.txt").is_err());
        assert!(read(dir, ".env").is_err());
    }
}
