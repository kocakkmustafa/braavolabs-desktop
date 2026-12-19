//! BRA-UI-11: open a release page in the system browser (manual install; there is no updater).
//!
//! The only caller is the "Download" button of the new-version banner. The URL must be a plain
//! https link under the project's own GitHub account; nothing else is ever opened. The process is
//! started with a fixed argv (no shell), so the URL is one argument and cannot be read as a command.

use std::process::Command;

/// Every opened link must start with this prefix (the project's GitHub account).
pub const ALLOWED_PREFIX: &str = "https://github.com/kocakkmustafa/";

/// True for a short, plain https URL under [`ALLOWED_PREFIX`]: printable ASCII only, no spaces,
/// quotes, backslashes, angle brackets, userinfo and no `..` path step.
pub fn release_url_ok(url: &str) -> bool {
    if url.len() <= ALLOWED_PREFIX.len() || url.len() > 300 || !url.starts_with(ALLOWED_PREFIX) {
        return false;
    }
    let rest = &url[ALLOWED_PREFIX.len()..];
    if rest.contains("..") || rest.contains('@') {
        return false;
    }
    url.bytes().all(|b| b.is_ascii_graphic() && !matches!(b, b'"' | b'\\' | b'<' | b'>' | b'`' | b'^' | b'{' | b'}' | b'|'))
}

/// Open `url` in the default browser. Refuses anything [`release_url_ok`] refuses.
pub fn open_in_browser(url: &str) -> Result<(), String> {
    if !release_url_ok(url) {
        return Err("this link cannot be opened".into());
    }
    launch(url)
}

fn slack_url(ticket: &str) -> Result<String, String> {
    if ticket.len() != 64 || !ticket.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
        return Err("Invalid Slack ticket".into());
    }
    Ok(format!("https://braavolabs.com/api/v1/slack/launch?ticket={ticket}"))
}

// The browser returns a short-lived random proof, never a grant or code.
// A forwarded launch ticket cannot prove consent on the originating desktop.
async fn browser_proof(listener: tokio::net::TcpListener) -> Result<String, String> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::time::{timeout, Duration};
    let failed = || "Slack consent interrupted".to_string();
    timeout(Duration::from_secs(300), async {
        loop {
            let (mut socket, _) = listener.accept().await.map_err(|_| failed())?;
            let mut line = String::new();
            let reader = BufReader::with_capacity(256, &mut socket);
            use tokio::io::AsyncReadExt;
            if !matches!(timeout(Duration::from_secs(2), reader.take(256).read_line(&mut line)).await, Ok(Ok(_))) {
                continue;
            }
            let Some(value) = line.strip_prefix("GET /slack/").and_then(|s| s.strip_suffix(" HTTP/1.1\r\n")) else { continue };
            if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
                continue;
            }
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nContent-Type: text/plain\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\nReturn to Braavolabs to check your Slack connection.").await;
            return Ok(value.to_owned());
        }
    }).await.map_err(|_| failed())?
}

#[tauri::command]
pub async fn open_slack_consent(ticket: String) -> Result<String, String> {
    let url = slack_url(&ticket)?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.map_err(|_| "Slack unavailable")?;
    let port = listener.local_addr().map_err(|_| "Slack unavailable")?.port();
    launch(&format!("{url}&port={port}"))?;
    browser_proof(listener).await
}

#[test]
fn slack_proof_returns_only_the_nonce() {
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
    use tokio::io::AsyncWriteExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut client = tokio::net::TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
    let proof = "c".repeat(64);
    client.write_all(format!("GET /slack/{proof} HTTP/1.1\r\n\r\n").as_bytes()).await.unwrap();
    assert_eq!(browser_proof(listener).await.unwrap(), proof);
    });
}

#[test]
fn slack_destination_is_fixed() {
    let ticket = "a".repeat(64);
    assert_eq!(slack_url(&ticket).unwrap(), format!("https://braavolabs.com/api/v1/slack/launch?ticket={ticket}"));
    assert!(slack_url(&format!("{}&", &ticket[..63])).is_err());
    assert!(slack_url("https://example.org").is_err());
}

fn launch(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("/usr/bin/open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(url);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_https_links_under_the_project_account() {
        assert!(release_url_ok("https://github.com/kocakkmustafa/braavolabs-desktop/releases/tag/v1.2.0"));
        assert!(release_url_ok("https://github.com/kocakkmustafa/braavolabs-desktop/releases"));
        for bad in [
            "",
            "https://github.com/kocakkmustafa/",
            "http://github.com/kocakkmustafa/braavolabs-desktop",
            "https://github.com/other/braavolabs-desktop",
            "https://github.com.evil.example/kocakkmustafa/x",
            "https://github.com/kocakkmustafa/../evil/x",
            "https://github.com/kocakkmustafa/x y",
            "https://github.com/kocakkmustafa/x\\y",
            "https://github.com/kocakkmustafa/x\"y",
            "https://github.com/kocakkmustafa/x\ny",
            "https://github.com/kocakkmustafa/x@evil.example",
            "HTTPS://github.com/kocakkmustafa/x",
            "https://GITHUB.COM/kocakkmustafa/x",
            "https://github.com/KocakKMustafa/x",
            "https://github.com@evil.example/kocakkmustafa/x",
            "https://github.com:443@evil.example/kocakkmustafa/x",
            "https://github.com.evil.example/kocakkmustafa/x",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "-https://github.com/kocakkmustafa/x",
        ] {
            assert!(!release_url_ok(bad), "{bad:?}");
        }
        assert!(!release_url_ok(&format!("{ALLOWED_PREFIX}{}", "a".repeat(300))));
    }

    #[test]
    fn open_refuses_a_disallowed_link_before_starting_anything() {
        assert!(open_in_browser("https://example.com/").is_err());
        assert!(open_in_browser("https://github.com/kocakkmustafa/x y").is_err());
    }
}
