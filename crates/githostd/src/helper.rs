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
        let s = std::net::TcpStream::connect(a)
            .map_err(|e| format!("githostd isn't answering at {a}: {e}"))?;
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
