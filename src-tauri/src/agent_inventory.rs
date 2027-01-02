// Directory metadata only. Never parse a definition, invoke a CLI or return a path.
use std::{collections::BTreeSet, fs, path::Path};

#[derive(serde::Serialize, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct Entry {
    command: &'static str,
    name: String,
}

#[derive(Default, serde::Serialize)]
pub struct Inventory {
    agents: BTreeSet<Entry>,
    partial: bool,
    /// Whether a tool can be opened from the list. Only the macOS sandbox leaves the tool the person's home folder, and
    /// with it their agents; what it may open of a saved sign-in is not promised here.
    startable: bool,
}

fn directory(path: &Path) -> std::io::Result<bool> {
    let m = path.symlink_metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return Ok(false);
        }
    }
    Ok(m.is_dir() && !m.is_symlink())
}

fn scan(home: &Path) -> Inventory {
    let mut result = Inventory {
        startable: cfg!(target_os = "macos"),
        ..Inventory::default()
    };
    for (folder, command, extension) in [
        (".claude", "claude", "md"),
        (".codex", "codex", "toml"),
        (".gemini", "gemini", "md"),
    ] {
        let parent = home.join(folder);
        let root = parent.join("agents");
        let available =
            directory(&parent).and_then(|ok| if ok { directory(&root) } else { Ok(false) });
        match available {
            Ok(true) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            _ => {
                result.partial = true;
                continue;
            }
        }
        let Ok(entries) = fs::read_dir(&root) else {
            result.partial = true;
            continue;
        };
        for (i, item) in entries.enumerate() {
            if i >= 256 {
                result.partial = true;
                break;
            }
            let Ok(item) = item else {
                result.partial = true;
                continue;
            };
            let path = item.path();
            if path.extension().and_then(|s| s.to_str()) != Some(extension) {
                continue;
            }
            let Some(name) = path.file_stem().and_then(|s| s.to_str()) else {
                result.partial = true;
                continue;
            };
            if !item.file_type().is_ok_and(|t| t.is_file())
                || name.is_empty()
                || name.len() > 64
                || !name
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
                || name.starts_with('-')
                || super::redact(name) != name
                || super::publish::is_secret_path(name)
            {
                result.partial = true;
                continue;
            }
            result.agents.insert(Entry {
                command,
                name: name.to_string(),
            });
        }
    }
    result
}

#[tauri::command]
pub async fn local_agent_inventory(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<Inventory, String> {
    use tauri::Manager;
    if window.label() != super::MAIN_WINDOW_LABEL {
        return Err("Unavailable".into());
    }
    let home = app.path().home_dir().map_err(|_| "Unavailable")?;
    tauri::async_runtime::spawn_blocking(move || scan(&home))
        .await
        .map_err(|_| "Unavailable".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn agent_inventory_only_fixed_commands_and_safe_stems() {
        let d = tempfile::tempdir().unwrap();
        assert!(scan(d.path()).agents.is_empty());
        for (folder, file) in [
            (".claude", "writer.md"),
            (".codex", "writer.toml"),
            (".gemini", "yazar.md"),
        ] {
            let root = d.path().join(folder).join("agents");
            fs::create_dir_all(&root).unwrap();
            for f in [
                file,
                "sk-123456789.md",
                "private=value.md",
                "auth.json",
                "--env.toml",
            ] {
                fs::write(root.join(f), "NEVER_EXPOSE_THIS_VALUE").unwrap();
            }
            fs::create_dir(root.join("directory.md")).unwrap();
        }
        let result = scan(d.path());
        assert!(result.partial);
        assert_eq!(result.startable, cfg!(target_os = "macos"));
        assert_eq!(
            serde_json::to_value(result.agents).unwrap(),
            serde_json::json!([
                {"command":"claude","name":"writer"},{"command":"codex","name":"writer"},{"command":"gemini","name":"yazar"}
            ])
        );
    }
    #[test]
    #[cfg(unix)]
    fn agent_inventory_skips_links() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join(".claude/agents");
        fs::create_dir_all(&root).unwrap();
        fs::write(d.path().join("outside.md"), "private").unwrap();
        std::os::unix::fs::symlink(d.path(), d.path().join(".gemini")).unwrap();
        std::os::unix::fs::symlink(d.path(), d.path().join("agents")).unwrap();
        std::os::unix::fs::symlink(d.path().join("outside.md"), root.join("linked.md")).unwrap();
        assert!(scan(d.path()).agents.is_empty());
    }
}
