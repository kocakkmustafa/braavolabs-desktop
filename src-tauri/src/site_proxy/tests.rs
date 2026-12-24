//! Real sockets on loopback. The resolver answers a public address and `dial` leads to a local
//! server, so nothing leaves this computer.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

const SITE: &str = "app.example.com";

struct Rig {
    proxy: Proxy,
    grant: SiteSessionGrant,
    dialed: Arc<Mutex<Vec<SocketAddr>>>,
    lookups: Arc<AtomicUsize>,
}

/// A server that greets and then echoes.
async fn upstream() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            tokio::spawn(async move {
                let _ = s.write_all(b"hello ").await;
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    at
}

async fn rig(ttl_ms: u64, address: &'static str) -> Rig {
    let to = upstream().await;
    let grant = SiteSessionGrant::new(&format!("https://{SITE}"), &["https://cdn.example.net"], browser::now_ms(), ttl_ms).unwrap();
    let (dialed, lookups): (Arc<Mutex<Vec<SocketAddr>>>, Arc<AtomicUsize>) = Default::default();
    let (log, count) = (dialed.clone(), lookups.clone());
    let resolver: SharedResolver = Arc::new(move |_| {
        // A second answer would be another address: only the checked one may be dialed.
        let n = count.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { Ok(vec![if n == 0 { address.parse().unwrap() } else { "10.0.0.9".parse().unwrap() }]) })
    });
    let dial: Dial = Arc::new(move |asked| {
        log.lock().unwrap().push(asked);
        Box::pin(TcpStream::connect(to))
    });
    let proxy = Proxy::start(grant.clone(), BrowserPolicy::default(), resolver, dial).await.unwrap();
    Rig { proxy, grant, dialed, lookups }
}

/// Sends a request head and reads the answer's head.
async fn ask(port: u16, text: &str) -> (TcpStream, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(text.as_bytes()).await.unwrap();
    let mut got = Vec::new();
    while !got.ends_with(b"\r\n\r\n") {
        let mut b = [0u8; 1];
        if s.read(&mut b).await.unwrap_or(0) == 0 {
            break;
        }
        got.push(b[0]);
    }
    (s, String::from_utf8(got).unwrap())
}

fn connect(to: &str) -> String {
    format!("CONNECT {to} HTTP/1.1\r\nHost: {to}\r\n\r\n")
}

async fn closed(s: &mut TcpStream) -> bool {
    let mut rest = Vec::new();
    // A reset is a closed socket too.
    tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut rest)).await.is_ok()
}

fn run<F: std::future::Future<Output = ()>>(f: F) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async { tokio::time::timeout(Duration::from_secs(30), f).await.expect("test timed out") });
}

#[test]
fn a_consented_host_gets_a_tunnel_to_the_very_address_that_was_checked() {
    run(async {
        let r = rig(60_000, "93.184.216.34").await;
        let (mut s, head) = ask(r.proxy.port(), &format!("{}early", connect("App.Example.com:443"))).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        s.write_all(b"-late").await.unwrap();
        let mut got = [0u8; 16];
        s.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"hello early-late");
        assert_eq!(*r.dialed.lock().unwrap(), ["93.184.216.34:443".parse().unwrap()]);
        assert_eq!(r.lookups.load(Ordering::SeqCst), 1);
        assert!(r.proxy.refused().is_empty());
    });
}

#[test]
fn everything_else_is_refused_before_a_name_is_looked_up() {
    run(async {
        let r = rig(60_000, "93.184.216.34").await;
        for text in [
            connect("evil.example.org:443"), connect("example.com:443"), connect("x.app.example.com:443"), connect("app.example.com:8443"), connect("app.example.com:80"),
            connect("app.example.com.:443"), connect("127.0.0.1:443"), connect("[::1]:443"), connect("app.example.com@evil.example.org:443"), connect(""), connect("evil.example.org/:443"),
            // Plain HTTP, also to the consented host, and nonsense.
            format!("GET http://{SITE}/ HTTP/1.1\r\n\r\n"), "GET / HTTP/1.1\r\n\r\n".into(), "\r\n\r\n".into(),
        ] {
            let (mut s, head) = ask(r.proxy.port(), &text).await;
            let trailing_dot = text.starts_with("CONNECT app.example.com.:");
            assert!(head.starts_with("HTTP/1.1 403") || trailing_dot, "{text:?} {head}");
            assert!(closed(&mut s).await || trailing_dot);
        }
        let refused = r.proxy.refused();
        assert!(refused.contains(&("evil.example.org".into(), 1)) && refused.contains(&(SITE.into(), 1)), "{refused:?}");
        // Only the same host with its final dot is the consented one.
        assert!(r.lookups.load(Ordering::SeqCst) <= 1);
    });
}

#[test]
fn a_consented_name_that_leads_into_the_local_network_is_refused() {
    for address in ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1"] {
        run(async {
            let r = rig(60_000, address).await;
            let (_, head) = ask(r.proxy.port(), &connect("app.example.com:443")).await;
            assert!(head.starts_with("HTTP/1.1 403"), "{address} {head}");
            assert!(r.dialed.lock().unwrap().is_empty());
        });
    }
}

#[test]
fn open_tunnels_close_when_the_grant_is_revoked_ended_dropped_or_over() {
    for how in ["revoke", "end", "drop", "time"] {
        run(async {
            let r = rig(if how == "time" { 1_500 } else { 60_000 }, "93.184.216.34").await;
            let port = r.proxy.port();
            let (mut s, head) = ask(port, &connect("app.example.com:443")).await;
            assert!(head.starts_with("HTTP/1.1 200"));
            let mut hello = [0u8; 6];
            s.read_exact(&mut hello).await.unwrap();
            let kept = match how {
                "revoke" => { r.grant.revoke(); Some(r) }
                "end" => { r.proxy.end(); Some(r) }
                "drop" => { drop(r); None }
                _ => Some(r),
            };
            assert!(closed(&mut s).await, "{how}");
            // And no new one.
            if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)).await {
                let _ = s.write_all(connect("app.example.com:443").as_bytes()).await;
                let mut got = Vec::new();
                let _ = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut got)).await.unwrap();
                assert!(!got.starts_with(b"HTTP/1.1 200"), "{how}");
            }
            drop(kept);
        });
    }
}

#[test]
fn the_list_of_refusals_is_bounded() {
    run(async {
        let r = rig(60_000, "93.184.216.34").await;
        for n in 0..MAX_REFUSED + 5 {
            ask(r.proxy.port(), &connect(&format!("h{n}.example.org:443"))).await;
        }
        ask(r.proxy.port(), &connect("h1.example.org:443")).await;
        let refused = r.proxy.refused();
        assert_eq!(refused.len(), MAX_REFUSED);
        assert!(refused.contains(&("h1.example.org".into(), 2)));
    });
}
