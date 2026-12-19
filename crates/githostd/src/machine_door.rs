//! The machine door: how a person opens an agent's machine from githost's pages (program#394,
//! "Open its machine"): its files, and a shell in it.
//!
//! githost's ContainerDomain reaches it on the container's port `PORT` and nothing else does from
//! outside. Inside the container, the agent itself and the pages its browser opens can reach
//! loopback too, so the door asks for two things no page can give it:
//! - `x-githost-door: <key>`, the key githost set for this container's start in `GITHOSTD_DOOR_KEY`
//!   (a page can't set a custom header on a cross-origin request, a WebSocket's included). With
//!   no key set the door doesn't open.
//! - no `Origin` header at all: a browser sends one on every cross-origin request and every
//!   WebSocket; the DO sends none.
//!
//! The agent itself reaching the door gets nothing it hasn't: the same files and a shell as the
//! same user.
//!
//! Routes (plain HTTP/1.1, one request a connection):
//! - `GET /health`: 200.
//! - `GET /ls?path=`: the folder's entries as JSON, at most `MAX_ENTRIES`.
//! - `GET /file?path=&offset=&length=`: a file's bytes, at most `MAX_READ`; a negative offset
//!   counts from the end. `x-size` and `x-mtime` say the whole file's; `Content-Digest` (RFC 9530,
//!   `sha-256=:<base64>:`) is the bytes answered's, so the reader can check what reached it.
//! - `PUT /file?path=`: write the body there (`Content-Length` or chunked, at most `MAX_WRITE`), making the
//!   folders above it. With `If-None-Match: *`, 412 if something is there. With `Content-Digest`,
//!   bytes that don't match its sha-256 are never kept: 422 `damaged`, to be sent again.
//! - `GET /tar?path=`: the folder as a .tar.gz, streamed, with no digest: gzip's CRC-32 is its only
//!   check.
//! - `GET /lately?within=`: files changed in the last `within` seconds, newest first, as
//!   `{entries: [{path, type, size, mtime}], truncated}` with `path` relative to the folder.
//!
//! Every `mtime` (in `/ls`, `/lately` and `x-mtime`) is milliseconds since the epoch.
//! - `GET /shell?cols=&rows=`: a WebSocket to a login shell on a pty, in the agent's folder, with
//!   its session's environment. Binary frames are the pty's bytes both ways; a text frame
//!   `{"resize":[cols,rows]}` resizes it. Closing the socket hangs the shell up.
//!
//! Every path is relative to the agent's folder, and stays in it: no absolute path, no `..`, and
//! nothing that resolves (through a link) outside it. A shell can read more; the file views can't.
//! Nothing here prints a path or a file's contents: githostd's stdout counts as published.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The door's port in a container.
pub const PORT: u16 = 7703;
/// The environment variable that holds the door's key.
pub const KEY_ENV: &str = "GITHOSTD_DOOR_KEY";
/// The door's key, read once at startup (`take_key`).
static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Read the door's key from the environment and take it out, so no process githostd starts (a
/// shell, Claude Code, its hooks, git) inherits it. Called first thing in `main`, before any thread
/// exists, which is what makes removing a variable sound.
pub fn take_key() {
    let key = std::env::var(KEY_ENV).unwrap_or_default();
    // SAFETY: called at the top of `main`, while githostd is still one thread.
    unsafe { std::env::remove_var(KEY_ENV) };
    let _ = KEY.set(key);
}

/// The key `take_key` read: empty when none was set.
pub fn key() -> &'static str {
    KEY.get().map_or("", String::as_str)
}

/// Connections the door answers at once (shells included).
const MAX_OPEN: usize = 32;
/// Entries `/ls` lists.
const MAX_ENTRIES: usize = 2000;
/// Bytes `/file` reads at once.
const MAX_READ: u64 = 1 << 20;
/// Bytes `PUT /file` takes (Workers' request cap).
const MAX_WRITE: u64 = 100 << 20;
/// Files and folders `/lately` looks at.
const MAX_WALK: usize = 20_000;
/// Files `/lately` answers with.
const MAX_LATELY: usize = 50;
/// A WebSocket frame's payload, at most.
const MAX_FRAME: u64 = 1 << 20;
/// Folders `/lately` and `/tar` pass over.
const SKIP: &[&str] = &[".git", "node_modules", "target"];

/// Where the door finds the agent's folder, and the environment a shell gets.
pub struct Door {
    key: String,
    folder: Box<dyn Fn() -> Result<PathBuf, String> + Send + Sync>,
    env: Box<dyn Fn() -> Vec<(String, String)> + Send + Sync>,
    last: Mutex<Instant>,
    shells: AtomicUsize,
    open: AtomicUsize,
}

impl Door {
    /// A door with `key`, None when the key is empty (the door then doesn't open).
    pub fn new(
        key: &str,
        folder: impl Fn() -> Result<PathBuf, String> + Send + Sync + 'static,
        env: impl Fn() -> Vec<(String, String)> + Send + Sync + 'static,
    ) -> Option<Arc<Door>> {
        if key.is_empty() {
            return None;
        }
        Some(Arc::new(Door {
            key: key.to_string(),
            folder: Box::new(folder),
            env: Box::new(env),
            last: Mutex::new(Instant::now()),
            shells: AtomicUsize::new(0),
            open: AtomicUsize::new(0),
        }))
    }

    /// When anyone last used the door: a request, or a frame on an open shell.
    pub fn last_activity(&self) -> Instant {
        *self.last.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// How many shells are open.
    pub fn shells(&self) -> usize {
        self.shells.load(Ordering::SeqCst)
    }

    pub(crate) fn touch(&self) {
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }

    /// The environment a shell from the door gets.
    pub(crate) fn env(&self) -> Vec<(String, String)> {
        let mut env = (self.env)();
        env.retain(|(k, _)| k != KEY_ENV);
        env
    }

    /// Count something open on the door as a shell is counted, until the guard is dropped.
    pub(crate) fn hold(self: &Arc<Self>) -> Held {
        self.shells.fetch_add(1, Ordering::SeqCst);
        self.touch();
        Held(self.clone())
    }
}

/// Something open on the door (a tunnel): it keeps the machine up as an open shell does.
pub(crate) struct Held(Arc<Door>);

impl Drop for Held {
    fn drop(&mut self) {
        self.0.shells.fetch_sub(1, Ordering::SeqCst);
        self.0.touch();
    }
}

/// Serve the door on 127.0.0.1:`port` until the process ends; the port bound (0 picks one).
pub fn serve(door: Arc<Door>, port: u16) -> std::io::Result<u16> {
    let l = TcpListener::bind(("127.0.0.1", port))?;
    let bound = l.local_addr()?.port();
    std::thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            if door.open.fetch_add(1, Ordering::SeqCst) >= MAX_OPEN {
                door.open.fetch_sub(1, Ordering::SeqCst);
                let _ = s.write_all(&plain(503, "too many connections at once; try again"));
                continue;
            }
            let door = door.clone();
            std::thread::spawn(move || {
                let after = s.try_clone();
                let _ = one(&door, s);
                if let Ok(s) = after {
                    linger(s);
                }
                door.open.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    Ok(bound)
}

/// Close an answered connection without losing the answer: say we're done writing, then read
/// and drop what the client still sends until it closes. Closed outright with bytes unread (a
/// refused PUT's body, which arrived after its head was read), the socket is reset, not closed,
/// and the client can lose the answer before reading it (ECONNRESET, seen in this module's tests).
/// Bounded in time and bytes: a client that goes on sending is cut off as before.
fn linger(mut s: TcpStream) {
    const LINGER: Duration = Duration::from_secs(2);
    const LINGER_BYTES: usize = 1 << 20;
    if s.shutdown(std::net::Shutdown::Write).is_err() || s.set_read_timeout(Some(LINGER)).is_err() {
        return;
    }
    let (start, mut seen, mut buf) = (Instant::now(), 0, [0u8; 8 << 10]);
    while seen < LINGER_BYTES && start.elapsed() < LINGER {
        match s.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => seen += n,
        }
    }
}

/// One request's head.
struct Head {
    method: String,
    path: String,
    query: Vec<(String, String)>,
    headers: Vec<(String, String)>,
}

impl Head {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    fn param(&self, name: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

fn read_head(r: &mut impl BufRead) -> std::io::Result<Option<Head>> {
    let mut lines = Vec::new();
    let mut total = 0;
    loop {
        let mut l = String::new();
        let n = r.read_line(&mut l)?;
        if n == 0 {
            return Ok(None);
        }
        total += n;
        if total > 16 << 10 {
            return Ok(None);
        }
        let l = l.trim_end_matches(['\r', '\n']).to_string();
        if l.is_empty() {
            break;
        }
        lines.push(l);
    }
    let Some(first) = lines.first() else {
        return Ok(None);
    };
    let mut parts = first.split(' ');
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("");
    let (path, q) = target.split_once('?').unwrap_or((target, ""));
    let query = q
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (
                crate::web_door::decode(k).unwrap_or_default(),
                crate::web_door::decode(v).unwrap_or_default(),
            )
        })
        .collect();
    let headers = lines[1..]
        .iter()
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect();
    Ok(Some(Head {
        method,
        path: path.to_string(),
        query,
        headers,
    }))
}

/// Equal, in time that doesn't depend on where they differ.
fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Whether the door lets this request in: Err is the answer to give instead.
fn guard(door: &Door, h: &Head) -> Result<(), Vec<u8>> {
    if h.header("origin").is_some() {
        return Err(plain(
            403,
            "a page can't open this machine; githost's own door does",
        ));
    }
    match h.header("x-githost-door") {
        Some(k) if same(k, &door.key) => Ok(()),
        _ => Err(plain(403, "this door opens only for githost")),
    }
}

fn one(door: &Arc<Door>, s: TcpStream) -> std::io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(30)))?;
    let mut w = s.try_clone()?;
    let mut r = BufReader::new(s);
    let Some(h) = read_head(&mut r)? else {
        return Ok(());
    };
    if let Err(answer) = guard(door, &h) {
        return w.write_all(&answer);
    }
    door.touch();
    if h.path == "/health" {
        return w.write_all(&plain(200, "ok"));
    }
    if (h.method.as_str(), h.path.as_str()) == ("GET", "/tunnel") {
        return tunnel(door, &h, r, w);
    }
    let folder = match (door.folder)() {
        Ok(f) => f,
        Err(e) => return w.write_all(&plain(503, &e)),
    };
    let rel = h.param("path").unwrap_or("");
    match (h.method.as_str(), h.path.as_str()) {
        ("GET", "/ls") => w.write_all(&answer(ls(&folder, rel))),
        ("GET", "/file") => match read_file(&folder, rel, h.param("offset"), h.param("length")) {
            Ok((bytes, size, mtime)) => {
                let mut out = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nContent-Digest: {}\r\nx-size: {size}\r\nx-mtime: {mtime}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                    bytes.len(),
                    content_digest(&bytes)
                )
                .into_bytes();
                out.extend_from_slice(&bytes);
                w.write_all(&out)
            }
            Err((status, why)) => w.write_all(&plain(status, &why)),
        },
        ("PUT", "/file") => {
            let r = write_file(&folder, rel, &h, &mut r);
            w.write_all(&match r {
                Ok(()) => plain(201, "written"),
                Err((status, why)) => plain(status, &why),
            })
        }
        ("GET", "/tar") => match inside(&folder, rel) {
            Ok(p) if p.is_dir() => tar(&p, &mut w),
            Ok(_) => w.write_all(&plain(400, "that isn't a folder")),
            Err((status, why)) => w.write_all(&plain(status, &why)),
        },
        ("GET", "/lately") => {
            let within = h
                .param("within")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(3600);
            w.write_all(&json_answer(&lately(&folder, within)))
        }
        ("GET", "/shell") => {
            let cols = h.param("cols").and_then(|v| v.parse().ok()).unwrap_or(80);
            let rows = h.param("rows").and_then(|v| v.parse().ok()).unwrap_or(24);
            shell(door, &h, &folder, cols, rows, r, w)
        }
        _ => w.write_all(&plain(404, "no such route on the machine door")),
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        412 => "Precondition Failed",
        413 => "Content Too Large",
        426 => "Upgrade Required",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

/// A refusal's `type`, by its status: what the machines page says why from.
fn refusal_type(status: u16) -> &'static str {
    match status {
        400 => "invalid",
        403 => "forbidden",
        404 => "not-found",
        405 => "method",
        411 => "length-required",
        412 => "exists",
        413 => "too-large",
        422 => "damaged",
        426 => "upgrade",
        503 => "unavailable",
        _ => "internal",
    }
}

/// An answer: a success's word as plain text, a refusal as githost's own `{message, type}`.
fn plain(status: u16, text: &str) -> Vec<u8> {
    let (kind, body) = if status >= 400 {
        (
            "application/json",
            serde_json::json!({ "message": text, "type": refusal_type(status) }).to_string(),
        )
    } else {
        ("text/plain; charset=utf-8", format!("{text}\n"))
    };
    format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {kind}\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        reason(status),
        body.len()
    )
    .into_bytes()
}

fn json_answer(v: &serde_json::Value) -> Vec<u8> {
    let body = v.to_string();
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn answer(r: Result<serde_json::Value, (u16, String)>) -> Vec<u8> {
    match r {
        Ok(v) => json_answer(&v),
        Err((status, why)) => plain(status, &why),
    }
}

type Refused = (u16, String);

/// `rel`'s place in `folder` as it would be, without touching the disk: plain names only.
fn joined(folder: &Path, rel: &str) -> Result<PathBuf, Refused> {
    let p = Path::new(rel);
    let mut out = folder.to_path_buf();
    for c in p.components() {
        match c {
            Component::Normal(n) => out.push(n),
            Component::CurDir => {}
            _ => {
                return Err((
                    400,
                    "a path here is inside the agent's folder: no `/` at its start, no `..`".into(),
                ));
            }
        }
    }
    Ok(out)
}

/// `rel` in `folder`, existing, with every link resolved and still inside the folder.
fn inside(folder: &Path, rel: &str) -> Result<PathBuf, Refused> {
    let root = folder
        .canonicalize()
        .map_err(|e| (503, format!("the agent's folder: {e}")))?;
    let p = joined(&root, rel)?;
    let real = p
        .canonicalize()
        .map_err(|_| (404, "nothing there".to_string()))?;
    if !real.starts_with(&root) {
        return Err((403, "that leads outside the agent's folder".into()));
    }
    Ok(real)
}

/// Milliseconds since the epoch, as every `mtime` here is.
fn millis(t: std::io::Result<SystemTime>) -> u64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

fn ls(folder: &Path, rel: &str) -> Result<serde_json::Value, Refused> {
    let dir = inside(folder, rel)?;
    if !dir.is_dir() {
        return Err((400, "that isn't a folder".into()));
    }
    let rd = std::fs::read_dir(&dir).map_err(|e| (500, e.to_string()))?;
    let mut entries = Vec::new();
    let mut truncated = false;
    for e in rd.flatten() {
        if entries.len() >= MAX_ENTRIES {
            truncated = true;
            break;
        }
        let Ok(m) = e.path().symlink_metadata() else {
            continue;
        };
        let kind = if m.file_type().is_symlink() {
            "link"
        } else if m.is_dir() {
            "dir"
        } else {
            "file"
        };
        let mut v = serde_json::json!({
            "name": e.file_name().to_string_lossy(),
            "type": kind,
            "size": m.len(),
            "mtime": millis(m.modified()),
        });
        if kind == "dir"
            && let Some(b) = branch(&e.path())
        {
            v["branch"] = b.into();
        }
        entries.push(v);
    }
    entries.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(serde_json::json!({ "entries": entries, "truncated": truncated }))
}

/// The branch a work tree has checked out, from its HEAD alone.
fn branch(dir: &Path) -> Option<String> {
    let head = std::fs::read_to_string(dir.join(".git").join("HEAD")).ok()?;
    head.trim()
        .strip_prefix("ref: refs/heads/")
        .map(str::to_string)
}

fn read_file(
    folder: &Path,
    rel: &str,
    offset: Option<&str>,
    length: Option<&str>,
) -> Result<(Vec<u8>, u64, u64), Refused> {
    let p = inside(folder, rel)?;
    let m = std::fs::metadata(&p).map_err(|e| (500, e.to_string()))?;
    if !m.is_file() {
        return Err((400, "that isn't a file".into()));
    }
    let size = m.len();
    let offset: i64 = match offset {
        None | Some("") => 0,
        Some(v) => v
            .parse()
            .map_err(|_| (400, "`offset` is a whole number".to_string()))?,
    };
    let length: u64 = match length {
        None | Some("") => MAX_READ,
        Some(v) => v
            .parse()
            .map_err(|_| (400, "`length` is a whole number".to_string()))?,
    };
    let start = if offset < 0 {
        size.saturating_sub(offset.unsigned_abs())
    } else {
        (offset as u64).min(size)
    };
    let len = length.min(MAX_READ).min(size - start);
    let mut f = std::fs::File::open(&p).map_err(|e| (500, e.to_string()))?;
    std::io::Seek::seek(&mut f, std::io::SeekFrom::Start(start))
        .map_err(|e| (500, e.to_string()))?;
    let mut bytes = Vec::with_capacity(len as usize);
    f.take(len)
        .read_to_end(&mut bytes)
        .map_err(|e| (500, e.to_string()))?;
    Ok((bytes, size, millis(m.modified())))
}

/// Make the folders down to `rel`'s parent, each checked inside `folder` as it's reached; the
/// path to write, with its parent real and inside.
fn place_for(folder: &Path, rel: &str) -> Result<PathBuf, Refused> {
    let root = folder
        .canonicalize()
        .map_err(|e| (503, format!("the agent's folder: {e}")))?;
    let p = joined(&root, rel)?;
    if p == root {
        return Err((400, "name a file in the agent's folder".into()));
    }
    let name = p.file_name().ok_or((400, "name a file".to_string()))?;
    let parent = p.parent().unwrap_or(&root);
    let mut at = root.clone();
    for c in parent
        .strip_prefix(&root)
        .unwrap_or(Path::new(""))
        .components()
    {
        at.push(c);
        if !at.exists() {
            std::fs::create_dir(&at).map_err(|e| (500, e.to_string()))?;
        }
        let real = at.canonicalize().map_err(|e| (500, e.to_string()))?;
        if !real.starts_with(&root) || !real.is_dir() {
            return Err((403, "that leads outside the agent's folder".into()));
        }
        at = real;
    }
    let target = at.join(name);
    if let Ok(real) = target.canonicalize()
        && !real.starts_with(&root)
    {
        return Err((403, "that leads outside the agent's folder".into()));
    }
    Ok(target)
}

fn write_file(folder: &Path, rel: &str, h: &Head, body: &mut impl Read) -> Result<(), Refused> {
    // A fixed length, or chunked: workerd may send a streamed body either way, so both are taken,
    // each to at most MAX_WRITE.
    let chunked = h
        .header("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
    let len: Option<u64> = if chunked {
        None
    } else {
        Some(
            h.header("content-length")
                .and_then(|v| v.parse().ok())
                .ok_or((
                    411,
                    "a write says its Content-Length, or is chunked".to_string(),
                ))?,
        )
    };
    if len.is_some_and(|l| l > MAX_WRITE) {
        return Err((
            413,
            format!("a file written here is at most {MAX_WRITE} bytes"),
        ));
    }
    let sent_sha256 = match h.header("content-digest") {
        None => None,
        Some(v) => Some(sha256_of_digest(v).ok_or((
            400,
            "Content-Digest names no sha-256 (RFC 9530: sha-256=:<base64>:)".to_string(),
        ))?),
    };
    let target = place_for(folder, rel)?;
    let none_match = h.header("if-none-match") == Some("*");
    if none_match && target.symlink_metadata().is_ok() {
        return Err((412, "something is there already".into()));
    }
    if target.is_dir() {
        return Err((400, "a folder is there".into()));
    }
    let parent = target.parent().unwrap_or(folder);
    let tmp = parent.join(format!(
        ".githost-door-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos())
    ));
    let mut hashed = Hashed::new(std::fs::File::create(&tmp).map_err(|e| (500, e.to_string()))?);
    let written = (|| -> std::io::Result<u64> {
        let n = match len {
            Some(len) => std::io::copy(&mut body.take(len), &mut hashed)?,
            None => std::io::copy(&mut Chunked::new(body).take(MAX_WRITE + 1), &mut hashed)?,
        };
        hashed.inner.sync_all()?;
        Ok(n)
    })();
    match written {
        Ok(n) if len.is_none() && n > MAX_WRITE => {
            let _ = std::fs::remove_file(&tmp);
            return Err((
                413,
                format!("a file written here is at most {MAX_WRITE} bytes"),
            ));
        }
        Ok(n) if len.is_none_or(|l| n == l) => {}
        Ok(_) => {
            let _ = std::fs::remove_file(&tmp);
            return Err((400, "the body ended before its Content-Length".into()));
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            // A malformed or cut-short body is the asker's; anything else is the machine's.
            let status = match e.kind() {
                std::io::ErrorKind::InvalidData | std::io::ErrorKind::UnexpectedEof => 400,
                _ => 500,
            };
            return Err((status, format!("the body: {e}")));
        }
    }
    // The sender's hash of what it sent, when it gave one: bytes damaged on the way are never kept,
    // and the sender is told so it sends them again (as the home folder's save is).
    if let Some(said) = sent_sha256
        && hashed.digest() != said
    {
        let _ = std::fs::remove_file(&tmp);
        return Err((
            422,
            "not kept: the bytes that arrived aren't the ones Content-Digest names; send them again"
                .into(),
        ));
    }
    // Asked again at the last moment, for a write that raced another.
    if none_match && target.symlink_metadata().is_ok() {
        let _ = std::fs::remove_file(&tmp);
        return Err((412, "something is there already".into()));
    }
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        (500, e.to_string())
    })
}

/// `b`'s RFC 9530 `Content-Digest`: `sha-256=:<base64>:`. Sent with a read; a write's sender may
/// send one, and what arrived is checked against it.
pub fn content_digest(b: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("sha-256=:{}:", base64(&Sha256::digest(b)))
}

/// The sha-256 a `Content-Digest` names, as base64 (the dictionary's other algorithms ignored), or
/// None when it names none.
pub fn sha256_of_digest(header: &str) -> Option<String> {
    header.split(',').find_map(|m| {
        let (k, v) = m.trim().split_once('=')?;
        let b64 = v.trim().strip_prefix(':')?.strip_suffix(':')?;
        (k.trim() == "sha-256"
            && b64.len() == 44
            && b64
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')))
        .then(|| b64.to_string())
    })
}

/// A writer that hashes what passes through it.
struct Hashed<W: Write> {
    inner: W,
    hash: sha2::Sha256,
}

impl<W: Write> Hashed<W> {
    fn new(inner: W) -> Self {
        use sha2::Digest;
        Hashed {
            inner,
            hash: sha2::Sha256::new(),
        }
    }

    /// The SHA-256 of what was written, as base64.
    fn digest(&self) -> String {
        use sha2::Digest;
        base64(&self.hash.clone().finalize())
    }
}

impl<W: Write> Write for Hashed<W> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        use sha2::Digest;
        let n = self.inner.write(b)?;
        self.hash.update(&b[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// A chunked body (RFC 9112 7.1), read as its bytes: chunk sizes and extensions dropped, the
/// trailer read and ignored. A malformed one is an error, never more bytes.
struct Chunked<'a, R: Read> {
    inner: &'a mut R,
    left: u64,
    done: bool,
}

impl<'a, R: Read> Chunked<'a, R> {
    fn new(inner: &'a mut R) -> Self {
        Self {
            inner,
            left: 0,
            done: false,
        }
    }

    /// One line, without its CRLF, at most 4 KiB.
    fn line(&mut self) -> std::io::Result<String> {
        let mut out = Vec::new();
        let mut b = [0u8; 1];
        loop {
            if self.inner.read(&mut b)? == 0 {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
            if b[0] == b'\n' {
                if out.last() == Some(&b'\r') {
                    out.pop();
                }
                return String::from_utf8(out).map_err(|_| bad("a chunk line isn't text"));
            }
            out.push(b[0]);
            if out.len() > 4096 {
                return Err(bad("a chunk line is too long"));
            }
        }
    }
}

fn bad(why: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, why.to_string())
}

impl<R: Read> Read for Chunked<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.done || buf.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            let line = self.line()?;
            let size = line.split(';').next().unwrap_or("").trim();
            self.left = u64::from_str_radix(size, 16).map_err(|_| bad("a chunk size isn't hex"))?;
            if self.left == 0 {
                // The trailer, to its empty line.
                while !self.line()?.is_empty() {}
                self.done = true;
                return Ok(0);
            }
        }
        let want = buf
            .len()
            .min(usize::try_from(self.left).unwrap_or(usize::MAX));
        let n = self.inner.read(&mut buf[..want])?;
        if n == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        self.left -= n as u64;
        if self.left == 0 && !self.line()?.is_empty() {
            return Err(bad("a chunk doesn't end in CRLF"));
        }
        Ok(n)
    }
}

fn tar(dir: &Path, w: &mut TcpStream) -> std::io::Result<()> {
    let name = dir
        .file_name()
        .map_or("folder".into(), |n| n.to_string_lossy().to_string())
        .replace(['"', '\r', '\n'], "_");
    w.write_all(format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/gzip\r\nContent-Disposition: attachment; filename=\"{name}.tar.gz\"\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    ).as_bytes())?;
    let gz = flate2::write::GzEncoder::new(w, flate2::Compression::fast());
    let mut b = tar::Builder::new(gz);
    b.follow_symlinks(false);
    b.append_dir_all(&name, dir)?;
    b.into_inner()?.finish()?;
    Ok(())
}

fn lately(folder: &Path, within: u64) -> serde_json::Value {
    let Ok(root) = folder.canonicalize() else {
        return serde_json::json!({ "entries": [], "truncated": false });
    };
    let since = millis(Ok(SystemTime::now())).saturating_sub(within.saturating_mul(1000));
    let mut found: Vec<(u64, String, u64)> = Vec::new();
    let mut stack = vec![root.clone()];
    let mut seen = 0;
    let mut truncated = false;
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in rd.flatten() {
            seen += 1;
            if seen > MAX_WALK {
                truncated = true;
                break;
            }
            let Ok(m) = e.path().symlink_metadata() else {
                continue;
            };
            if m.is_dir() {
                if !SKIP.iter().any(|s| e.file_name() == *s) {
                    stack.push(e.path());
                }
            } else if m.is_file() {
                let t = millis(m.modified());
                if t >= since {
                    let rel = e
                        .path()
                        .strip_prefix(&root)
                        .map_or_else(|_| String::new(), |p| p.to_string_lossy().to_string());
                    found.push((t, rel, m.len()));
                }
            }
        }
        if truncated {
            break;
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    found.truncate(MAX_LATELY);
    let entries: Vec<_> = found
        .into_iter()
        .map(|(t, p, size)| serde_json::json!({ "path": p, "type": "file", "size": size, "mtime": t }))
        .collect();
    serde_json::json!({ "entries": entries, "truncated": truncated })
}

// ---- the shell: WebSocket and pty ----

/// Standard base64, with padding.
pub fn base64(b: &[u8]) -> String {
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

/// RFC 6455's answer to a client's `Sec-WebSocket-Key`.
pub fn accept_key(key: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut h = Sha1::new();
    h.update(key.as_bytes());
    h.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    base64(&h.finalize())
}

/// A frame from the client: its opcode and unmasked payload.
#[derive(Debug, PartialEq)]
pub struct Frame {
    pub opcode: u8,
    pub payload: Vec<u8>,
}

/// Read one client frame: masked, whole (fragments are refused), at most `MAX_FRAME`.
pub fn read_frame(r: &mut impl Read) -> std::io::Result<Frame> {
    let bad = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, m.to_string());
    let mut h = [0u8; 2];
    r.read_exact(&mut h)?;
    if h[0] & 0x80 == 0 || h[0] & 0x0f == 0 {
        return Err(bad("fragmented frames aren't taken"));
    }
    if h[1] & 0x80 == 0 {
        return Err(bad("a client's frame is masked"));
    }
    let len = match h[1] & 0x7f {
        126 => {
            let mut b = [0u8; 2];
            r.read_exact(&mut b)?;
            u64::from(u16::from_be_bytes(b))
        }
        127 => {
            let mut b = [0u8; 8];
            r.read_exact(&mut b)?;
            u64::from_be_bytes(b)
        }
        n => u64::from(n),
    };
    if len > MAX_FRAME {
        return Err(bad("frame too large"));
    }
    let mut mask = [0u8; 4];
    r.read_exact(&mut mask)?;
    let mut payload = vec![0u8; len as usize];
    r.read_exact(&mut payload)?;
    for (i, b) in payload.iter_mut().enumerate() {
        *b ^= mask[i % 4];
    }
    Ok(Frame {
        opcode: h[0] & 0x0f,
        payload,
    })
}

/// A server frame: whole and unmasked.
pub fn frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![0x80 | opcode];
    match payload.len() {
        n if n < 126 => out.push(n as u8),
        n if n <= 0xffff => {
            out.push(126);
            out.extend_from_slice(&(n as u16).to_be_bytes());
        }
        n => {
            out.push(127);
            out.extend_from_slice(&(n as u64).to_be_bytes());
        }
    }
    out.extend_from_slice(payload);
    out
}

/// `GET /tunnel`: the WebSocket gh's Dev Tunnels relay client reaches the machine through, served
/// as its SSH server (tunnel.rs).
fn tunnel(
    door: &Arc<Door>,
    h: &Head,
    r: BufReader<TcpStream>,
    mut w: TcpStream,
) -> std::io::Result<()> {
    let upgrade = h
        .header("upgrade")
        .is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let Some(key) = h.header("sec-websocket-key").filter(|_| upgrade) else {
        return w.write_all(&plain(426, "the tunnel is a WebSocket"));
    };
    let protocol = h
        .header("sec-websocket-protocol")
        .is_some_and(|p| p.split(',').any(|p| p.trim() == crate::tunnel::SUBPROTOCOL));
    w.write_all(
        format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n{}\r\n",
            accept_key(key),
            if protocol {
                format!("Sec-WebSocket-Protocol: {}\r\n", crate::tunnel::SUBPROTOCOL)
            } else {
                String::new()
            }
        )
        .as_bytes(),
    )?;
    // No read timeout on an open tunnel: gh may sit quiet between commands.
    r.get_ref().set_read_timeout(None)?;
    let read = r.buffer().to_vec();
    let stream = r.into_inner();
    drop(w);
    crate::tunnel::serve(door.clone(), stream, read, door.env());
    Ok(())
}

/// A shell on a pty: its process (a group of its own) and the pty's controlling side.
pub struct Pty {
    pub pid: libc::pid_t,
    pub master: std::fs::File,
}

impl Pty {
    /// `program -l` on a new pty, in `cwd`, with exactly `env`.
    pub fn spawn(
        program: &str,
        cwd: &Path,
        env: &[(String, String)],
        cols: u16,
        rows: u16,
    ) -> std::io::Result<Pty> {
        use std::ffi::CString;
        use std::os::fd::FromRawFd;
        use std::os::unix::ffi::OsStrExt;
        let c = |s: &[u8]| {
            CString::new(s).map_err(|_| std::io::Error::other("a NUL in the shell's setup"))
        };
        // Everything the child needs is made before the fork: after it, only async-signal-safe calls.
        let prog = c(program.as_bytes())?;
        let argv0 = c(format!(
            "-{}",
            Path::new(program)
                .file_name()
                .map_or("sh".into(), |n| n.to_string_lossy())
        )
        .as_bytes())?;
        let dir = c(cwd.as_os_str().as_bytes())?;
        let envs: Vec<CString> = env
            .iter()
            .map(|(k, v)| c(format!("{k}={v}").as_bytes()))
            .collect::<Result<_, _>>()?;
        let mut envp: Vec<*const libc::c_char> = envs.iter().map(|e| e.as_ptr()).collect();
        envp.push(std::ptr::null());
        let argv = [argv0.as_ptr(), std::ptr::null()];
        let mut ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let (mut master, mut slave) = (0, 0);
        // SAFETY: openpty writes the two descriptors it opens; the name and termios are left null.
        let r = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                // Mutable pointers: macOS declares them so, and Linux's const ones take them too
                // (`from_mut`, since clippy on Linux calls `&mut ws` needless).
                std::ptr::null_mut(),
                std::ptr::from_mut(&mut ws),
            )
        };
        if r != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: the child calls only async-signal-safe functions before exec or _exit.
        let pid = unsafe { libc::fork() };
        if pid < 0 {
            let e = std::io::Error::last_os_error();
            // SAFETY: both descriptors are ours and open.
            unsafe {
                libc::close(master);
                libc::close(slave);
            }
            return Err(e);
        }
        if pid == 0 {
            // SAFETY: in the child, between fork and exec: async-signal-safe calls only.
            unsafe {
                libc::setsid();
                libc::ioctl(slave, libc::TIOCSCTTY as _, 0);
                libc::dup2(slave, 0);
                libc::dup2(slave, 1);
                libc::dup2(slave, 2);
                if slave > 2 {
                    libc::close(slave);
                }
                libc::close(master);
                libc::chdir(dir.as_ptr());
                libc::execve(prog.as_ptr(), argv.as_ptr(), envp.as_ptr());
                libc::_exit(127);
            }
        }
        // SAFETY: the parent's copy of the child's side is no longer needed; master is ours.
        unsafe { libc::close(slave) };
        Ok(Pty {
            pid,
            // SAFETY: openpty gave us this descriptor, and nothing else owns it.
            master: unsafe { std::fs::File::from_raw_fd(master) },
        })
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        use std::os::fd::AsRawFd;
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: the descriptor is the pty's, and ws lives through the call.
        unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ as _, &ws) };
    }

    /// Hang the shell up (its whole group), and reap it.
    pub fn hang_up(&self) {
        // SAFETY: signalling and reaping our own child.
        unsafe {
            libc::kill(-self.pid, libc::SIGHUP);
            let mut status = 0;
            for _ in 0..20 {
                if libc::waitpid(self.pid, &mut status, libc::WNOHANG) != 0 {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            libc::kill(-self.pid, libc::SIGKILL);
            libc::waitpid(self.pid, &mut status, 0);
        }
    }
}

/// The login shell to run.
fn login_shell(env: &[(String, String)]) -> String {
    env.iter()
        .find(|(k, _)| k == "SHELL")
        .map(|(_, v)| v.clone())
        .filter(|s| !s.is_empty() && Path::new(s).exists())
        .unwrap_or_else(|| "/bin/bash".into())
}

fn shell(
    door: &Arc<Door>,
    h: &Head,
    folder: &Path,
    cols: u16,
    rows: u16,
    mut r: BufReader<TcpStream>,
    mut w: TcpStream,
) -> std::io::Result<()> {
    let upgrade = h
        .header("upgrade")
        .is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let Some(key) = h.header("sec-websocket-key").filter(|_| upgrade) else {
        return w.write_all(&plain(426, "the shell is a WebSocket"));
    };
    let mut env = (door.env)();
    env.retain(|(k, _)| k != KEY_ENV);
    if !env.iter().any(|(k, _)| k == "TERM") {
        env.push(("TERM".into(), "xterm-256color".into()));
    }
    let pty = match Pty::spawn(&login_shell(&env), folder, &env, cols, rows) {
        Ok(p) => p,
        Err(e) => return w.write_all(&plain(500, &format!("the shell couldn't start: {e}"))),
    };
    w.write_all(
        format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
            accept_key(key)
        )
        .as_bytes(),
    )?;
    door.shells.fetch_add(1, Ordering::SeqCst);
    // No read timeout on an open shell: the page may sit quiet for as long as it likes.
    r.get_ref().set_read_timeout(None)?;
    let out = Arc::new(Mutex::new(w));
    let pumping = {
        let out = out.clone();
        let mut master = pty.master.try_clone()?;
        let door = door.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 16 << 10];
            loop {
                match master.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        door.touch();
                        let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
                        if o.write_all(&frame(2, &buf[..n])).is_err() {
                            break;
                        }
                    }
                }
            }
            // The shell ended: say so and close.
            let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
            let _ = o.write_all(&frame(8, &1000u16.to_be_bytes()));
            let _ = o.shutdown(std::net::Shutdown::Both);
        })
    };
    let mut input = pty.master.try_clone()?;
    while let Ok(f) = read_frame(&mut r) {
        door.touch();
        match f.opcode {
            1 => {
                if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&f.payload)
                    && let Some([c, r]) = v["resize"].as_array().map(|a| {
                        [
                            a.first().and_then(|x| x.as_u64()).unwrap_or(0),
                            a.get(1).and_then(|x| x.as_u64()).unwrap_or(0),
                        ]
                    })
                    && c > 0
                    && r > 0
                {
                    pty.resize(c.min(1000) as u16, r.min(1000) as u16);
                }
            }
            2 => {
                if input.write_all(&f.payload).is_err() {
                    break;
                }
            }
            8 => {
                let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
                let _ = o.write_all(&frame(8, &f.payload[..f.payload.len().min(2)]));
                break;
            }
            9 => {
                let mut o = out.lock().unwrap_or_else(|e| e.into_inner());
                let _ = o.write_all(&frame(10, &f.payload));
            }
            _ => {}
        }
    }
    pty.hang_up();
    {
        let o = out.lock().unwrap_or_else(|e| e.into_inner());
        let _ = o.shutdown(std::net::Shutdown::Both);
    }
    let _ = pumping.join();
    door.shells.fetch_sub(1, Ordering::SeqCst);
    door.touch();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("githostd-door-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    fn door_on(folder: &Path) -> (Arc<Door>, u16) {
        let f = folder.to_path_buf();
        let door = Door::new(
            "k3y",
            move || Ok(f.clone()),
            || {
                vec![
                    ("PATH".into(), "/usr/bin:/bin".into()),
                    ("HOME".into(), "/tmp".into()),
                    ("PS1".into(), "$ ".into()),
                    (KEY_ENV.into(), "leak".into()),
                    ("DB_URL".into(), "postgres://s3cret".into()),
                ]
            },
        )
        .unwrap();
        let port = serve(door.clone(), 0).unwrap();
        (door, port)
    }

    fn ask(port: u16, req: &str, body: &[u8]) -> (u16, Vec<(String, String)>, Vec<u8>) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(req.as_bytes()).unwrap();
        s.write_all(body).unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).unwrap();
        let end = out.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = String::from_utf8_lossy(&out[..end]).to_string();
        let mut lines = head.split("\r\n");
        let status = lines
            .next()
            .unwrap()
            .split(' ')
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let headers = lines
            .filter_map(|l| l.split_once(':'))
            .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
            .collect();
        (status, headers, out[end + 4..].to_vec())
    }

    fn get(port: u16, target: &str) -> (u16, Vec<(String, String)>, Vec<u8>) {
        ask(
            port,
            &format!("GET {target} HTTP/1.1\r\nHost: x\r\nx-githost-door: k3y\r\n\r\n"),
            b"",
        )
    }

    fn header<'a>(h: &'a [(String, String)], k: &str) -> &'a str {
        h.iter()
            .find(|(n, _)| n == k)
            .map(|(_, v)| v.as_str())
            .unwrap_or("")
    }

    #[test]
    fn no_key_no_door() {
        assert!(Door::new("", || Ok(PathBuf::new()), Vec::new).is_none());
    }

    #[test]
    fn only_githost_with_its_key_and_no_origin_gets_in() {
        let d = tmp("guard");
        let (_door, port) = door_on(&d);
        let (s, _, _) = ask(port, "GET /health HTTP/1.1\r\nHost: x\r\n\r\n", b"");
        assert_eq!(s, 403);
        let (s, _, _) = ask(
            port,
            "GET /health HTTP/1.1\r\nx-githost-door: nope\r\n\r\n",
            b"",
        );
        assert_eq!(s, 403);
        let (s, _, _) = ask(
            port,
            "GET /health HTTP/1.1\r\nx-githost-door: k3\r\n\r\n",
            b"",
        );
        assert_eq!(s, 403);
        let (s, _, _) = ask(
            port,
            "GET /health HTTP/1.1\r\nx-githost-door: k3y\r\nOrigin: https://evil.example\r\n\r\n",
            b"",
        );
        assert_eq!(s, 403);
        assert_eq!(get(port, "/health").0, 200);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn paths_stay_in_the_agents_folder() {
        let d = tmp("paths");
        let outside = tmp("paths-outside");
        std::fs::write(outside.join("secret"), "x").unwrap();
        std::os::unix::fs::symlink(&outside, d.join("out")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret"), d.join("s")).unwrap();
        let (_door, port) = door_on(&d);
        assert_eq!(get(port, "/ls?path=..").0, 400);
        assert_eq!(get(port, "/ls?path=a/../..").0, 400);
        assert_eq!(get(port, "/file?path=%2Fetc%2Fpasswd").0, 400);
        assert_eq!(get(port, "/ls?path=out").0, 403);
        assert_eq!(get(port, "/file?path=s").0, 403);
        assert_eq!(get(port, "/file?path=out%2Fsecret").0, 403);
        let (s, _, _) = ask(
            port,
            "PUT /file?path=out%2Fnew HTTP/1.1\r\nx-githost-door: k3y\r\nContent-Length: 1\r\n\r\n",
            b"y",
        );
        assert_eq!(s, 403);
        assert!(!outside.join("new").exists());
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_chunked_write_is_taken_and_a_refusal_says_why_in_json() {
        let d = tmp("chunked");
        let (_door, port) = door_on(&d);
        let (s, _, _) = ask(
            port,
            "PUT /file?path=c.txt HTTP/1.1\r\nx-githost-door: k3y\r\nTransfer-Encoding: chunked\r\n\r\n",
            b"5;ext=1\r\nhello\r\n7\r\n, world\r\n0\r\nx-trailer: y\r\n\r\n",
        );
        assert_eq!(s, 201);
        assert_eq!(
            std::fs::read_to_string(d.join("c.txt")).unwrap(),
            "hello, world"
        );
        let (s, _, _) = ask(
            port,
            "PUT /file?path=bad.txt HTTP/1.1\r\nx-githost-door: k3y\r\nTransfer-Encoding: chunked\r\n\r\n",
            b"zz\r\nhello\r\n0\r\n\r\n",
        );
        assert_eq!(s, 400);
        assert!(!d.join("bad.txt").exists());
        let (s, _, body) = ask(
            port,
            "PUT /file?path=c.txt HTTP/1.1\r\nx-githost-door: k3y\r\nIf-None-Match: *\r\nContent-Length: 1\r\n\r\n",
            b"x",
        );
        assert_eq!(s, 412);
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["type"], "exists");
        assert!(v["message"].as_str().unwrap().contains("already"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn it_lists_reads_and_writes() {
        let d = tmp("files");
        std::fs::create_dir_all(d.join("repo/.git")).unwrap();
        std::fs::write(d.join("repo/.git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(d.join("log.txt"), "0123456789").unwrap();
        let (_door, port) = door_on(&d);
        let (s, _, body) = get(port, "/ls");
        assert_eq!(s, 200);
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["entries"][0]["name"], "log.txt");
        assert_eq!(v["entries"][0]["type"], "file");
        assert_eq!(v["entries"][0]["size"], 10);
        assert_eq!(v["entries"][1]["type"], "dir");
        assert_eq!(v["entries"][1]["branch"], "main");
        assert_eq!(v["truncated"], false);

        let (s, h, body) = get(port, "/file?path=log.txt&offset=2&length=3");
        assert_eq!((s, body.as_slice()), (200, &b"234"[..]));
        assert_eq!(header(&h, "x-size"), "10");
        // The digest is of the bytes answered (here a range), RFC 9530's form.
        assert_eq!(
            header(&h, "content-digest"),
            "sha-256=:EUvRUfj7DFhkLSFw2krn18V5dyYKwsyJBTBsq2sqyrw=:"
        );
        assert_eq!(header(&h, "content-digest"), content_digest(b"234"));
        let (_, _, body) = get(port, "/file?path=log.txt&offset=-4");
        assert_eq!(body, b"6789");
        let (_, _, body) = get(port, "/file?path=log.txt&offset=-40");
        assert_eq!(body, b"0123456789");
        assert_eq!(get(port, "/file?path=repo").0, 400);
        assert_eq!(get(port, "/file?path=nope").0, 404);

        let put = |path: &str, extra: &str, body: &[u8]| {
            ask(
                port,
                &format!(
                    "PUT /file?path={path} HTTP/1.1\r\nx-githost-door: k3y\r\nContent-Length: {}\r\n{extra}\r\n",
                    body.len()
                ),
                body,
            )
            .0
        };
        assert_eq!(put("a%2Fb%2Fnew.txt", "", b"hello"), 201);
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"hello");
        assert_eq!(
            put("a%2Fb%2Fnew.txt", "If-None-Match: *\r\n", b"again"),
            412
        );
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"hello");
        assert_eq!(put("a%2Fb%2Fnew.txt", "", b"again"), 201);
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"again");

        // A body whose bytes aren't the ones its Content-Digest names (one byte changed on the way)
        // is refused, and what was there stays.
        let said = format!("Content-Digest: {}\r\n", content_digest(b"right"));
        assert_eq!(put("a%2Fb%2Fnew.txt", &said, b"rigxt"), 422);
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"again");
        assert_eq!(put("a%2Fb%2Fnew.txt", &said, b"right"), 201);
        assert_eq!(std::fs::read(d.join("a/b/new.txt")).unwrap(), b"right");
        // Another algorithm beside it is ignored; naming no sha-256 at all is refused.
        let both = format!(
            "Content-Digest: sha-512=:AAAA:, {}\r\n",
            content_digest(b"both")
        );
        assert_eq!(put("a%2Fb%2Fnew.txt", &both, b"both"), 201);
        assert_eq!(
            put("a%2Fb%2Fnew.txt", "Content-Digest: md5=:AAAA:\r\n", b"x"),
            400
        );
        assert!(
            !std::fs::read_dir(d.join("a/b"))
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().starts_with(".githost-door")),
            "a refused write leaves no temporary file"
        );

        let (s, _, body) = get(port, "/lately?within=600");
        assert_eq!(s, 200);
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let paths: Vec<&str> = v["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|f| f["path"].as_str())
            .collect();
        assert!(
            paths.contains(&"a/b/new.txt") && paths.contains(&"log.txt"),
            "{paths:?}"
        );
        assert!(!paths.iter().any(|p| p.contains(".git")), "{paths:?}");

        let (s, h, body) = get(port, "/tar?path=a");
        assert_eq!(s, 200);
        assert_eq!(header(&h, "content-type"), "application/gzip");
        let mut names = Vec::new();
        let mut t = ::tar::Archive::new(flate2::read::GzDecoder::new(body.as_slice()));
        for e in t.entries().unwrap() {
            names.push(e.unwrap().path().unwrap().display().to_string());
        }
        assert!(names.iter().any(|n| n == "a/b/new.txt"), "{names:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_websocket_accept_is_rfc_6455s() {
        assert_eq!(
            accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        assert_eq!(base64(b"fo"), "Zm8=");
    }

    /// A client's frame, masked.
    fn client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
        let mask = [0x37, 0xfa, 0x21, 0x3d];
        let mut out = vec![0x80 | opcode];
        if payload.len() < 126 {
            out.push(0x80 | payload.len() as u8);
        } else {
            out.push(0x80 | 126);
            out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        out.extend_from_slice(&mask);
        out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        out
    }

    #[test]
    fn frames_are_read_unmasked_and_written_whole() {
        // RFC 6455 5.7: a masked "Hello".
        let hello = [
            0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58,
        ];
        assert_eq!(
            read_frame(&mut &hello[..]).unwrap(),
            Frame {
                opcode: 1,
                payload: b"Hello".to_vec()
            }
        );
        let big = vec![7u8; 300];
        let f = read_frame(&mut client_frame(2, &big).as_slice()).unwrap();
        assert_eq!(f.payload, big);
        // Unmasked, or a fragment: refused.
        assert!(read_frame(&mut &[0x81u8, 0x01, b'x'][..]).is_err());
        assert!(read_frame(&mut client_frame(0, b"x").as_slice()).is_err());
        assert_eq!(
            frame(1, b"Hello"),
            [0x81, 0x05, b'H', b'e', b'l', b'l', b'o']
        );
        let f = frame(2, &big);
        assert_eq!(&f[..4], &[0x82, 126, 1, 44]);
    }

    /// The server's next frame (unmasked).
    fn server_frame(r: &mut impl Read) -> Option<(u8, Vec<u8>)> {
        let mut h = [0u8; 2];
        r.read_exact(&mut h).ok()?;
        let len = match h[1] & 0x7f {
            126 => {
                let mut b = [0u8; 2];
                r.read_exact(&mut b).ok()?;
                usize::from(u16::from_be_bytes(b))
            }
            127 => {
                let mut b = [0u8; 8];
                r.read_exact(&mut b).ok()?;
                u64::from_be_bytes(b) as usize
            }
            n => usize::from(n),
        };
        let mut p = vec![0u8; len];
        r.read_exact(&mut p).ok()?;
        Some((h[0] & 0x0f, p))
    }

    /// Why this process can't have a pseudo-terminal, if the OS refuses one outright.
    fn no_pty_here() -> Option<std::io::Error> {
        let (mut master, mut slave) = (0, 0);
        // SAFETY: openpty writes the two descriptors it opens, which are closed at once.
        let r = unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if r == 0 {
            // SAFETY: both are ours and open.
            unsafe {
                libc::close(master);
                libc::close(slave);
            }
            return None;
        }
        let e = std::io::Error::last_os_error();
        (e.kind() == std::io::ErrorKind::PermissionDenied).then_some(e)
    }

    #[test]
    fn a_shell_answers_and_hangs_up_with_its_socket() {
        // The program's agents run their gates in a macOS sandbox that refuses every pty (openpty:
        // EPERM), so no shell can start there. Not githostd's to fix: the sandbox profile is the
        // program's (platform-head asks the owner for /dev/ptmx). Anywhere a pty can be had, Linux
        // or a Mac outside that sandbox, this runs whole, and any other openpty failure still fails.
        if let Some(e) = no_pty_here() {
            eprintln!(
                "skipped: this process may not open a pseudo-terminal ({e}): the agents' sandbox"
            );
            return;
        }
        let d = tmp("shell");
        let (door, port) = door_on(&d);
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        s.write_all(b"GET /shell?cols=100&rows=30 HTTP/1.1\r\nx-githost-door: k3y\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").unwrap();
        let mut r = BufReader::new(s.try_clone().unwrap());
        let mut head = String::new();
        loop {
            let mut l = String::new();
            r.read_line(&mut l).unwrap();
            if l == "\r\n" {
                break;
            }
            head.push_str(&l);
        }
        assert!(head.starts_with("HTTP/1.1 101"), "{head}");
        assert!(head.contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="), "{head}");
        s.write_all(&client_frame(1, br#"{"resize":[120,40]}"#))
            .unwrap();
        s.write_all(&client_frame(
            2,
            b"echo h\"\"i k=${GITHOSTD_DOOR_KEY:-none}; printenv DB_URL; pwd\n",
        ))
        .unwrap();
        let mut seen = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            let Some((op, p)) = server_frame(&mut r) else {
                break;
            };
            assert_eq!(op, 2);
            seen.extend_from_slice(&p);
            let text = String::from_utf8_lossy(&seen);
            if text.contains("\nhi k=") && text.contains(d.to_str().unwrap()) {
                break;
            }
        }
        let text = String::from_utf8_lossy(&seen).to_string();
        assert!(
            text.contains("hi k=none"),
            "the door's key reached the shell: {text}"
        );
        assert!(!text.contains("leak"), "{text}");
        assert!(text.contains("\npostgres://s3cret"), "{text}");
        assert!(text.contains(d.to_str().unwrap()), "{text}");
        assert_eq!(door.shells(), 1);
        s.write_all(&client_frame(8, &1000u16.to_be_bytes()))
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while door.shells() > 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(door.shells(), 0);
        let _ = std::fs::remove_dir_all(&d);
    }
}
