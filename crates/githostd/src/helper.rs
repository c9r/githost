//! Credentials reach a session only through the runner, never through its environment.
//!
//! The session's settings name a nonce (`GITHOST_SESSION`) and two helpers: git's credential helper
//! (`githostd credential`) and the MCP server's `headersHelper` (`githostd token`). Both ask the
//! runner over a Unix socket only this user can open, presenting the nonce, and get the agent's
//! current session token. githost mints it for about an hour; the runner renews it. A nonce works
//! only on this machine, only while its session is the runner's, and is never a credential githost
//! accepts.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::time::Duration;

/// Where helpers reach the runner: a Unix socket path (the default: only this user can open it,
/// and the peer's uid is checked), or `tcp:127.0.0.1:<port>` where Unix sockets can't be bound
/// (some sandboxes refuse them). Over TCP the nonce alone identifies the session.
pub fn is_tcp(addr: &str) -> bool {
    addr.starts_with("tcp:")
}

type Lookup = dyn Fn(&str) -> Option<(String, String)> + Send + Sync;

/// Answer helpers at `addr` until the process ends; returns the address bound (a TCP port of 0
/// becomes the one chosen). `lookup(nonce)` gives `(login, token)`.
pub fn serve(
    addr: &str,
    lookup: impl Fn(&str) -> Option<(String, String)> + Send + Sync + 'static,
) -> std::io::Result<String> {
    let lookup: std::sync::Arc<Lookup> = std::sync::Arc::new(lookup);
    if let Some(a) = addr.strip_prefix("tcp:") {
        let l = std::net::TcpListener::bind(a)?;
        let bound = format!("tcp:{}", l.local_addr()?);
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let lookup = lookup.clone();
                std::thread::spawn(move || {
                    let _ = answer(&s, &s, &*lookup);
                });
            }
        });
        return Ok(bound);
    }
    let socket = Path::new(addr);
    if socket.as_os_str().len() > 100 {
        return Err(std::io::Error::other(format!(
            "socket path too long for a Unix socket ({} bytes): {}; set `helper` in config.json to a shorter path",
            socket.as_os_str().len(),
            socket.display()
        )));
    }
    let _ = std::fs::remove_file(socket);
    if let Some(d) = socket.parent() {
        std::fs::create_dir_all(d)?;
    }
    let l = UnixListener::bind(socket)?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600))?;
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let lookup = lookup.clone();
            std::thread::spawn(move || {
                if same_user(&s) {
                    let _ = answer(&s, &s, &*lookup);
                }
            });
        }
    });
    Ok(addr.to_string())
}

fn same_user(s: &UnixStream) -> bool {
    let fd = std::os::fd::AsRawFd::as_raw_fd(s);
    #[cfg(target_os = "macos")]
    {
        let (mut uid, mut gid): (libc::uid_t, libc::gid_t) = (0, 0);
        unsafe { libc::getpeereid(fd, &mut uid, &mut gid) == 0 && uid == libc::geteuid() }
    }
    #[cfg(target_os = "linux")]
    {
        let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let r = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                &mut cred as *mut _ as *mut libc::c_void,
                &mut len,
            )
        };
        r == 0 && cred.uid == unsafe { libc::geteuid() }
    }
}

fn answer(r: impl std::io::Read, mut w: impl Write, lookup: &Lookup) -> std::io::Result<()> {
    let mut line = String::new();
    BufReader::new(r.take(4096)).read_line(&mut line)?;
    let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap_or_default();
    let reply = match v["nonce"].as_str().and_then(lookup) {
        Some((login, token)) => serde_json::json!({ "login": login, "token": token }),
        None => serde_json::json!({ "error": "this session isn't running on this runner" }),
    };
    writeln!(w, "{reply}")
}

/// Ask the runner for the session's current credential.
pub fn ask(addr: &str, nonce: &str) -> Result<(String, String), String> {
    let req = format!("{}\n", serde_json::json!({ "nonce": nonce }));
    let mut line = String::new();
    let t = Some(Duration::from_secs(8));
    if let Some(a) = addr.strip_prefix("tcp:") {
        let s = connect_tcp(a)?;
        s.set_read_timeout(t).ok();
        (&s).write_all(req.as_bytes()).map_err(|e| e.to_string())?;
        BufReader::new(&s)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
    } else {
        let s = UnixStream::connect(addr)
            .map_err(|e| format!("githostd isn't answering at {addr}: {e}"))?;
        s.set_read_timeout(t).ok();
        (&s).write_all(req.as_bytes()).map_err(|e| e.to_string())?;
        BufReader::new(&s)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
    }
    let v: serde_json::Value = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
    match (v["login"].as_str(), v["token"].as_str()) {
        (Some(l), Some(t)) => Ok((l.to_string(), t.to_string())),
        _ => Err(v["error"].as_str().unwrap_or("no answer").to_string()),
    }
}

/// The runner's helpers on loopback TCP: directly, or, from inside a sandbox whose only way out is
/// its network proxy (Claude Code's on Linux, where the sandbox has a network of its own), through
/// that proxy with CONNECT. The proxy runs outside, so it reaches the runner's loopback, and lets
/// through only the hosts the session's settings allow.
fn connect_tcp(a: &str) -> Result<std::net::TcpStream, String> {
    let direct = std::net::TcpStream::connect(a);
    let e = match direct {
        Ok(s) => return Ok(s),
        Err(e) => e,
    };
    let proxy = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()));
    let Some(proxy) = proxy else {
        return Err(format!("githostd isn't answering at {a}: {e}"));
    };
    through_proxy(&proxy, a).map_err(|p| {
        format!("githostd isn't answering at {a}: {e}; nor through the sandbox's proxy: {p}")
    })
}

/// A tunnel to `a` through the HTTP proxy at `proxy` (`http://[user:pass@]host:port`).
fn through_proxy(proxy: &str, a: &str) -> Result<std::net::TcpStream, String> {
    let rest = proxy
        .strip_prefix("http://")
        .ok_or("not an http:// proxy")?
        .trim_end_matches('/');
    let (auth, at) = match rest.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, rest),
    };
    let s = std::net::TcpStream::connect(at).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(8))).ok();
    let mut req = format!("CONNECT {a} HTTP/1.1\r\nHost: {a}\r\n");
    if let Some(u) = auth {
        req.push_str(&format!(
            "Proxy-Authorization: Basic {}\r\n",
            base64(&percent_decode(u))
        ));
    }
    req.push_str("\r\n");
    (&s).write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    // The answer's head, byte by byte, so nothing after it is read from the tunnel.
    let mut head = Vec::new();
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 {
            return Err("the proxy's answer is too long".into());
        }
        match std::io::Read::read(&mut &s, &mut b) {
            Ok(1) => head.push(b[0]),
            Ok(_) => return Err("the proxy closed the connection".into()),
            Err(e) => return Err(e.to_string()),
        }
    }
    let status = String::from_utf8_lossy(&head);
    let first = status.lines().next().unwrap_or("");
    if first.split_whitespace().nth(1) != Some("200") {
        return Err(first.to_string());
    }
    Ok(s)
}

/// Standard base64, with padding.
fn base64(b: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        for (i, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            if i <= c.len() {
                out.push(A[(n >> shift & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// `%XX` in a URL's user part, as the proxy's credentials are written there.
fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16)
        {
            out.push(v);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    out
}

/// `githostd credential <get|store|erase>`: git's credential helper protocol on stdin/stdout.
pub fn credential(op: &str, socket: &str, nonce: &str) -> i32 {
    // Read git's request through to the blank line (it must be consumed even when not answered).
    let mut req = String::new();
    for l in std::io::stdin().lock().lines().map_while(Result::ok) {
        if l.is_empty() {
            break;
        }
        req.push_str(&l);
        req.push('\n');
    }
    if op != "get" {
        return 0;
    }
    match ask(socket, nonce) {
        Ok((login, token)) => {
            print!("username={login}\npassword={token}\n");
            0
        }
        Err(e) => {
            eprintln!("githostd credential: {e}");
            1
        }
    }
}

/// `githostd token`: Claude Code's MCP `headersHelper` (prints a JSON object of headers).
pub fn token(socket: &str, nonce: &str) -> i32 {
    match ask(socket, nonce) {
        Ok((_, token)) => {
            println!(
                "{}",
                serde_json::json!({ "Authorization": format!("Bearer {token}") })
            );
            0
        }
        Err(e) => {
            eprintln!("githostd token: {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_proxy_user_part_is_sent_as_its_basic_credentials() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"user:pa ss"), "dXNlcjpwYSBzcw==");
        assert_eq!(percent_decode("a%3Ab%20c%2"), b"a:b c%2");
    }

    #[test]
    fn the_helper_is_reached_through_an_http_proxy_when_not_directly() {
        // A proxy that tunnels to the helper, as the sandbox's does.
        let helper = serve("tcp:127.0.0.1:0", |n| {
            (n == "mine").then(|| ("o/a".to_string(), "t".to_string()))
        })
        .unwrap();
        let target = helper.strip_prefix("tcp:").unwrap().to_string();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy = format!("http://u:p@{}", l.local_addr().unwrap());
        let want = target.clone();
        std::thread::spawn(move || {
            let (c, _) = l.accept().unwrap();
            let mut r = BufReader::new(c.try_clone().unwrap());
            let mut first = String::new();
            r.read_line(&mut first).unwrap();
            assert_eq!(first.trim(), format!("CONNECT {want} HTTP/1.1"));
            let mut auth = false;
            loop {
                let mut l = String::new();
                r.read_line(&mut l).unwrap();
                auth |= l.trim() == format!("Proxy-Authorization: Basic {}", base64(b"u:p"));
                if l.trim().is_empty() {
                    break;
                }
            }
            assert!(auth);
            (&c).write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .unwrap();
            let up = std::net::TcpStream::connect(&want).unwrap();
            let (mut a, mut b) = (c.try_clone().unwrap(), up.try_clone().unwrap());
            std::thread::spawn(move || std::io::copy(&mut b, &mut a));
            let mut r = r;
            let mut up = up;
            let _ = std::io::copy(&mut r, &mut up);
        });
        let s = through_proxy(&proxy, &target).unwrap();
        (&s).write_all(b"{\"nonce\":\"mine\"}\n").unwrap();
        let mut line = String::new();
        BufReader::new(&s).read_line(&mut line).unwrap();
        assert!(line.contains("\"token\":\"t\""), "{line}");
        let s = through_proxy(&proxy, &target);
        assert!(s.is_err(), "the proxy took one tunnel only");
    }
}
