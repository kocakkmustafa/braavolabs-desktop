//! BIL-09: the only way out of a site session's browser.
//!
//! `Fetch` interception sees one page. Popups and new tabs, service workers, frames of other
//! sites, WebSocket, WebTransport and WebRTC do not pass there. So the site session has a browser
//! of its own whose whole network goes through this proxy on loopback (`browser_args`): no name is
//! resolved by the browser, nothing goes out over UDP, and loopback is no exception.
//!
//! The proxy opens tunnels only, only to port 443 of a consented host. It resolves the name itself,
//! refuses private addresses, and connects to the very address it checked. It never sees what is
//! inside a tunnel. When the grant ends, for whatever reason, every open tunnel is closed.
//!
//! Limit: a consented site can pass data on by itself; no browser limit sees that.
use std::{collections::BTreeMap, net::{IpAddr, SocketAddr}, pin::pin, sync::{Arc, Mutex}, time::Duration};

use futures_util::future::select;
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::{TcpListener, TcpStream}, sync::watch};

use crate::{browser::{self, BrowserPolicy, SharedResolver}, site_session::SiteSessionGrant};

const HEAD_MAX: usize = 8 * 1024;
const HEAD_TIME: Duration = Duration::from_secs(10);
const CONNECT_TIME: Duration = Duration::from_secs(15);
/// How often an open tunnel looks at the clock. An end by the person or the server does not wait for it.
const TICK: Duration = Duration::from_millis(500);
/// Tunnels at once. A page that wants more waits for none: the next one is refused.
const MAX_TUNNELS: usize = 256;
/// Refused hosts kept for the person to see.
const MAX_REFUSED: usize = 64;

type Later<T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send>>;
/// Opens the connection to a checked address. Tests bring their own.
pub type Dial = Arc<dyn Fn(SocketAddr) -> Later<std::io::Result<TcpStream>> + Send + Sync>;

pub fn dial() -> Dial {
    Arc::new(|to| Box::pin(TcpStream::connect(to)))
}

struct Inner {
    grant: SiteSessionGrant,
    policy: BrowserPolicy,
    resolver: SharedResolver,
    dial: Dial,
    ended: watch::Sender<bool>,
    slots: tokio::sync::Semaphore,
    refused: Mutex<BTreeMap<String, u32>>,
}

/// Runs until it is dropped or ended.
pub struct Proxy {
    port: u16,
    inner: Arc<Inner>,
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.end();
    }
}

impl Proxy {
    pub async fn start(grant: SiteSessionGrant, policy: BrowserPolicy, resolver: SharedResolver, dial: Dial) -> Result<Proxy, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| format!("no local proxy: {e}"))?;
        let port = listener.local_addr().map_err(|e| format!("no local proxy: {e}"))?.port();
        let inner = Arc::new(Inner { grant, policy, resolver, dial, ended: watch::channel(false).0, slots: tokio::sync::Semaphore::new(MAX_TUNNELS), refused: Default::default() });
        let run = inner.clone();
        tokio::spawn(async move {
            let accept = async {
                loop {
                    let Ok((socket, _)) = listener.accept().await else {
                        // Out of file handles, for example: not the end, and no busy loop.
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    };
                    let one = run.clone();
                    tokio::spawn(async move { one.serve(socket).await });
                }
            };
            select(pin!(run.told()), pin!(accept)).await;
        });
        Ok(Proxy { port, inner })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Closes every tunnel and takes no new one.
    pub fn end(&self) {
        self.inner.grant.revoke();
        self.inner.ended.send_replace(true);
    }

    /// Hosts that something in this browser wanted to reach and did not, with how often.
    pub fn refused(&self) -> Vec<(String, u32)> {
        self.inner.refused.lock().unwrap_or_else(|e| e.into_inner()).iter().map(|(h, n)| (h.clone(), *n)).collect()
    }
}

impl Inner {
    fn note(&self, host: &str) {
        let host: String = host.chars().filter(|c| c.is_ascii_graphic()).take(253).collect();
        let mut all = self.refused.lock().unwrap_or_else(|e| e.into_inner());
        if all.len() < MAX_REFUSED || all.contains_key(&host) {
            let n = all.entry(host).or_default();
            *n = n.saturating_add(1);
        }
    }

    async fn serve(&self, mut socket: TcpStream) {
        select(pin!(select(pin!(self.told()), pin!(self.over()))), pin!(self.tunnel(&mut socket))).await;
        // Both ends are dropped here: a socket that is open when the grant ends is closed with it.
    }

    /// Resolves when the proxy was ended.
    async fn told(&self) {
        let _ = self.ended.subscribe().wait_for(|end| *end).await;
    }

    /// Resolves when the grant is over by its own clocks.
    async fn over(&self) {
        while self.grant.active(browser::now_ms()) {
            tokio::time::sleep(TICK).await;
        }
    }

    async fn tunnel(&self, socket: &mut TcpStream) {
        let Ok(Some((head, rest))) = tokio::time::timeout(HEAD_TIME, head(socket)).await else { return };
        let Ok(_slot) = self.slots.try_acquire() else { return refuse(socket).await };
        let to = match target(&head) {
            Ok(host) => match self.address(&host).await {
                Some(to) => to,
                None => {
                    self.note(&host);
                    return refuse(socket).await;
                }
            },
            Err(asked) => {
                self.note(&asked);
                return refuse(socket).await;
            }
        };
        let Ok(Ok(mut out)) = tokio::time::timeout(CONNECT_TIME, (self.dial)(to)).await else {
            let _ = socket.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            return;
        };
        if socket.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.is_err() || out.write_all(&rest).await.is_err() {
            return;
        }
        let _ = tokio::io::copy_bidirectional(socket, &mut out).await;
    }

    /// The checked address of a consented host. The name is looked up once: what was checked is what
    /// is connected to.
    async fn address(&self, host: &str) -> Option<SocketAddr> {
        let url = format!("https://{host}/");
        if self.grant.egress_block(&url, browser::now_ms()).is_some() {
            return None;
        }
        let found: Mutex<Vec<IpAddr>> = Mutex::new(Vec::new());
        let look = |name: String| {
            let found = &found;
            let asked = (self.resolver)(name);
            async move {
                let all = asked.await?;
                *found.lock().map_err(|_| "poisoned")? = all.clone();
                Ok(all)
            }
        };
        if browser::policy_block_reason_resolved(&url, &self.policy, &look).await.is_some() {
            return None;
        }
        let all = found.into_inner().ok()?;
        // IPv4 first: a computer without IPv6 still gets AAAA answers.
        all.iter().find(|ip| ip.is_ipv4()).or(all.first()).map(|ip| SocketAddr::new(*ip, 443))
    }
}

async fn refuse(socket: &mut TcpStream) {
    let _ = socket.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
}

/// The request head and what came after it. `None`: closed, or too long.
async fn head(socket: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut all = Vec::new();
    let mut part = [0u8; 1024];
    loop {
        let n = socket.read(&mut part).await.ok().filter(|n| *n > 0)?;
        all.extend_from_slice(&part[..n]);
        if let Some(at) = all.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = all.split_off(at + 4);
            return Some((String::from_utf8(all).ok()?, rest));
        }
        if all.len() > HEAD_MAX {
            return None;
        }
    }
}

/// The host of a `CONNECT host:443`. `Err`: what was asked for instead, for the list of refusals.
fn target(head: &str) -> Result<String, String> {
    let mut words = head.lines().next().unwrap_or("").split(' ');
    let (method, to) = (words.next().unwrap_or(""), words.next().unwrap_or(""));
    if method != "CONNECT" {
        // Plain HTTP goes out unencrypted: never, also not to a consented host.
        let host = url::Url::parse(to).ok().and_then(|u| u.host_str().map(str::to_owned));
        return Err(host.unwrap_or_else(|| "?".into()));
    }
    match to.rsplit_once(':') {
        Some((host, "443")) if !host.is_empty() && host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')) => Ok(host.to_ascii_lowercase()),
        _ => Err(to.to_owned()),
    }
}

/// Arguments of the site session's own browser, on top of [`browser::launch_args`].
pub fn browser_args(port: u16) -> Vec<String> {
    vec![
        format!("--proxy-server=http://127.0.0.1:{port}"),
        // By default loopback goes around a proxy.
        "--proxy-bypass-list=<-loopback>".into(),
        // The proxy resolves. A lookup by the browser itself would leave this computer unseen.
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1".into(),
        "--disable-quic".into(),
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp".into(),
        "--webrtc-ip-handling-policy=disable_non_proxied_udp".into(),
        "--disable-background-networking".into(),
        "--disable-component-update".into(),
        "--disable-domain-reliability".into(),
        "--disable-extensions".into(),
        "--disable-sync".into(),
    ]
}

#[cfg(test)]
mod tests;
