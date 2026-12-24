//! BIL-09 — per-site, explicit-consent browser session with egress limits.
//!
//! A grant binds one browser session to ONE exact HTTPS origin the user consented to,
//! plus a short, user-visible list of extra exact origins (CDNs the page needs). While a
//! grant is bound, every request the page makes (and the page address itself) must stay
//! inside that origin set before it may leave; anything else is refused. The grant
//! expires and can be revoked. A grant is data only: it is minted by the trusted host
//! after the user's consent, never from renderer input, and nothing here opens a session
//! or reads a profile: `site_read/session.rs` does, and only in a build with its switch on.
//!
//! The origin grammar matches the platform egress rule source (`lib/egress-rules.ts`):
//! canonical credential-free HTTPS, host only, default port, no path/query/fragment, no
//! wildcard, no IP literal.
//!
//! The bound page's `Fetch` path is one half. Popups, service workers, other frames, WebSocket,
//! WebRTC and WebTransport never reach it: `site_proxy.rs` holds the same grant for the whole
//! browser and closes what is open when the grant ends.
//!
//! Time is measured twice, by the wall clock and by a clock that nobody can set, and the earlier
//! end counts. A wall clock that is set back ends the grant. Limit: the second clock may stand
//! still while the computer sleeps, so a clock set back during that sleep by less than the time
//! slept is not noticed; the grant then lasts at most its own length of time awake.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Most extra origins one grant may carry (keeps the consent dialog readable).
pub const MAX_EXTRA_ORIGINS: usize = 8;
/// Longest lifetime of one grant.
pub const MAX_GRANT_MS: u64 = 60 * 60 * 1000;

/// A step back of the wall clock that is still a normal correction by the system.
const CLOCK_SLACK_MS: u64 = 5_000;

/// Canonical origin of an exact HTTPS site, or why the text is not one.
pub fn canonical_origin(text: &str) -> Result<String, String> {
    if text.is_empty() || text.len() > 253 || text.contains('*') || text.contains('\\') || text.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("not an exact origin".into());
    }
    let url = url::Url::parse(text).map_err(|_| "origin could not be parsed".to_string())?;
    if url.scheme() != "https" {
        return Err("only https origins can hold a site session".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("credentials are not allowed in an origin".into());
    }
    let authority = text.split_once("://").map(|(_, r)| r.split('/').next().unwrap_or("")).unwrap_or("");
    if url.port().is_some() || authority.contains(':') {
        return Err("explicit ports are not allowed".into());
    }
    let host = match url.host() {
        Some(url::Host::Domain(d)) => d.trim_end_matches('.').to_ascii_lowercase(),
        _ => return Err("an IP address cannot hold a site session".into()),
    };
    if host.is_empty() || !host.contains('.') {
        return Err("origin needs a public domain".into());
    }
    let origin = format!("https://{host}");
    // Exactly the origin: no path, query, fragment (a lone trailing slash is the same origin).
    if !(url.path() == "/" || url.path().is_empty()) || url.query().is_some() || url.fragment().is_some() || text.contains('?') || text.contains('#') || text.trim_end_matches('/').matches('/').count() != 2 {
        return Err("give the origin only, without path, query or fragment".into());
    }
    Ok(origin)
}

/// The origin a URL would reach, if it is an https URL without credentials.
fn request_origin(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.port().is_some() {
        return None;
    }
    match url.host() {
        Some(url::Host::Domain(d)) => Some(format!("https://{}", d.trim_end_matches('.').to_ascii_lowercase())),
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub struct SiteSessionGrant {
    origin: String,
    extra: BTreeSet<String>,
    expires_at_ms: u64,
    ends: Instant,
    /// The latest wall clock time any copy has seen.
    seen_ms: Arc<AtomicU64>,
    /// Shared with every clone, so revoking any copy ends them all.
    revoked: Arc<AtomicBool>,
}

impl SiteSessionGrant {
    /// Build a grant from the consented origin. `now_ms` and `ttl_ms` bound its life
    /// (`ttl_ms` is clamped to `MAX_GRANT_MS`; zero is refused).
    pub fn new(origin: &str, extra: &[&str], now_ms: u64, ttl_ms: u64) -> Result<Self, String> {
        let origin = canonical_origin(origin)?;
        if now_ms == u64::MAX {
            return Err("clock is not usable".into());
        }
        if ttl_ms == 0 {
            return Err("a grant needs a lifetime".into());
        }
        if extra.len() > MAX_EXTRA_ORIGINS {
            return Err("too many extra origins".into());
        }
        let mut set = BTreeSet::new();
        for e in extra {
            let o = canonical_origin(e)?;
            if o != origin {
                set.insert(o);
            }
        }
        Ok(SiteSessionGrant {
            origin,
            extra: set,
            expires_at_ms: now_ms.saturating_add(ttl_ms.min(MAX_GRANT_MS)),
            ends: Instant::now() + Duration::from_millis(ttl_ms.min(MAX_GRANT_MS)),
            seen_ms: Arc::new(AtomicU64::new(now_ms)),
            revoked: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn extra_origins(&self) -> Vec<String> {
        self.extra.iter().cloned().collect()
    }

    pub fn revoke(&self) {
        self.revoked.store(true, Ordering::SeqCst);
    }

    /// The wall clock time it ends at the latest.
    pub fn expires_at_ms(&self) -> u64 {
        self.expires_at_ms
    }

    /// An end is for good, whatever the clock says later.
    pub fn active(&self, now_ms: u64) -> bool {
        let seen = self.seen_ms.fetch_max(now_ms, Ordering::SeqCst);
        if now_ms >= self.expires_at_ms || Instant::now() >= self.ends || now_ms.saturating_add(CLOCK_SLACK_MS) < seen {
            self.revoke();
        }
        !self.revoked.load(Ordering::SeqCst)
    }

    /// Egress verdict for one request or page address: `None` = may leave, `Some(reason)` = refuse.
    /// `about:blank` (where a refused page is parked) is the only non-https address allowed.
    pub fn egress_block(&self, url: &str, now_ms: u64) -> Option<String> {
        if url == "about:blank" {
            return None;
        }
        if !self.active(now_ms) {
            return Some("site session ended".into());
        }
        let Some(o) = request_origin(url) else {
            return Some("address is outside the consented site session".into());
        };
        if o == self.origin || self.extra.contains(&o) {
            None
        } else {
            Some(format!("{o} is outside the consented site session ({})", self.origin))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant() -> SiteSessionGrant {
        SiteSessionGrant::new("https://app.example.com", &["https://cdn.example.net"], 1_000, 60_000).unwrap()
    }

    #[test]
    fn origin_grammar_is_strict() {
        assert_eq!(canonical_origin("https://App.Example.com/").unwrap(), "https://app.example.com");
        for bad in [
            "http://example.com", "https://example.com/path", "https://example.com?x=1", "https://example.com#a",
            "https://example.com:8443", "https://example.com:443", "https://exa\tmple.com", "https://user@example.com", "https://*.example.com", "https://127.0.0.1",
            "https://[::1]", "https://localhost", "example.com", "", "https://example.com\\@evil.com",
        ] {
            assert!(canonical_origin(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn only_the_consented_origins_may_leave() {
        let g = grant();
        assert_eq!(g.egress_block("https://app.example.com/a?b=1", 2_000), None);
        assert_eq!(g.egress_block("https://cdn.example.net/x.js", 2_000), None);
        assert_eq!(g.egress_block("about:blank", 2_000), None);
        for bad in [
            "https://example.com/", "https://evil.app.example.com/", "https://app.example.com.evil.com/",
            "http://app.example.com/", "https://app.example.com:8443/", "wss://app.example.com/",
            "https://user@app.example.com/", "https://127.0.0.1/", "data:text/html,x", "garbage",
        ] {
            assert!(g.egress_block(bad, 2_000).is_some(), "{bad} must be refused");
        }
    }

    #[test]
    fn expiry_and_revocation_fail_closed() {
        let g = grant();
        assert!(g.active(60_999));
        assert!(g.egress_block("https://app.example.com/", 61_000).is_some());
        g.revoke();
        assert!(g.egress_block("https://app.example.com/", 2_000).is_some());
        // Parking on about:blank stays possible after the session ended.
        assert_eq!(g.egress_block("about:blank", 2_000), None);
    }

    #[test]
    fn a_clock_that_is_set_back_or_stands_still_does_not_extend_it() {
        let site = "https://app.example.com/";
        let g = grant();
        let copy = g.clone();
        assert!(g.active(30_000) && g.active(30_000 - CLOCK_SLACK_MS), "a small correction");
        assert!(copy.egress_block(site, 20_000).is_some(), "the copy knows what the first one saw");
        assert!(!g.active(30_000), "and the end is for good");
        let g = grant();
        assert!(!g.active(61_000) && !g.active(60_000));
        // The wall clock stands still; the other one does not.
        let g = SiteSessionGrant::new("https://app.example.com", &[], 1_000, 30).unwrap();
        std::thread::sleep(Duration::from_millis(40));
        assert!(!g.active(1_000));
    }

    #[test]
    fn revoking_any_clone_ends_every_copy_and_a_broken_clock_is_refused() {
        let g = grant();
        let copy = g.clone();
        g.revoke();
        assert!(copy.egress_block("https://app.example.com/", 2_000).is_some());
        assert!(SiteSessionGrant::new("https://a.example.com", &[], u64::MAX, 1).is_err());
    }

    #[test]
    fn grant_limits_are_enforced() {
        assert!(SiteSessionGrant::new("https://a.example.com", &[], 0, 0).is_err());
        let many = vec!["https://c.example.net"; MAX_EXTRA_ORIGINS + 1];
        assert!(SiteSessionGrant::new("https://a.example.com", &many, 0, 1).is_err());
        assert!(SiteSessionGrant::new("https://a.example.com", &["https://b.example.com/x"], 0, 1).is_err());
        let g = SiteSessionGrant::new("https://a.example.com", &["https://a.example.com"], 0, u64::MAX).unwrap();
        assert!(g.extra_origins().is_empty());
        assert!(g.active(MAX_GRANT_MS - 1));
        assert!(!g.active(MAX_GRANT_MS));
    }
}
