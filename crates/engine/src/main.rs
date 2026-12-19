//! githost engine: the native side of the Worker/Container line.
//!
//! Holds no authority: the gateway decides who may do what and owns refs. The engine keeps a
//! disk cache of each repository's packs (fetched from the gateway's internal endpoint and
//! indexed on arrival), checks pushed packs, and generates packs for fetches.
//!
//! HTTP endpoints (all but `/health` and `/busy` need `x-githost-secret`):
//! - `GET /busy` -> how many other requests this process is serving, as decimal text: what the
//!   Engine DO asks before it stops the Container (`Serving`)
//! - `POST /repos/<repo>/receive`  JSON [`ReceiveReq`] -> JSON [`ReceiveRes`]
//! - `POST /repos/<repo>/upload-pack` (header `x-githost-packs: key,key,...`), body: the client's
//!   upload-pack request -> the upload-pack response (negotiation lines and side-band pack).
//! - `POST /repos/<repo>/logs-zip` JSON `{key, jobs}` -> a CI run attempt's logs as one ZIP, written
//!   to R2 as it's read (logzip.rs)

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::thread;

/// Whether the per-request timing lines are on: `GITHOST_ENGINE_TIMINGS=1`, read once.
pub(crate) fn timings_on() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var("GITHOST_ENGINE_TIMINGS").is_ok_and(|v| v == "1"))
}

/// A line timing one step of a request (a push's phases, an upload part, a search index run),
/// printed only when `GITHOST_ENGINE_TIMINGS=1`. These are for measuring: a deployed Container's
/// output is billed per line (Containers logs), and the steps already answer with their numbers
/// where a caller needs them. Failures, refused work and maintenance jobs log with `eprintln!`.
macro_rules! timing {
    ($($arg:tt)*) => {
        if crate::timings_on() {
            eprintln!($($arg)*);
        }
    };
}

mod api;
mod by_range;
mod carry;
mod cut;
mod filter;
mod highlight;
mod merge;
mod merge3;
mod protect;
mod review;
mod search;
mod search_query;
#[cfg(test)]
mod search_bench;
mod tags;
mod forks;
mod code;
mod owners;
mod pathgrant;
mod make;
mod markdown;
mod rawdiff;
mod linediff;
mod session;
mod overlap;
mod pushhooks;
mod ranged;
mod record;
mod config;
mod mirror;
mod push;
mod reclaim;
mod rehead;
mod reaches;
mod cover;
mod tail;
mod flight;
mod readable;
mod leaked;
mod logzip;
mod jobs;
mod evict;
#[cfg(test)]
mod maintenance_bench;
#[cfg(test)]
mod upload_bench;

use gix::ObjectId;
use gix::objs::{Find, FindExt, Kind};
#[cfg(test)]
use gix::objs::Exists;
use serde::Serialize;

type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone)]
struct Cfg {
    data: PathBuf,
    gateway: String,
    /// The key the gateway's calls carry (`x-githost-secret`): GITHOST_ENGINE_SECRET, derived from the
    /// gateway's INTERNAL_SECRET, which the engine never holds (it parses anyone's packs).
    inbound: String,
    /// This request's egress token (`x-githost-egress`, the gateway's engineFetch): what the engine's
    /// own calls to /internal carry. It reaches only the repository the request is about: its own
    /// prefix to write, and the pack prefixes the request names to read. Empty outside a request.
    egress: String,
    /// This request's read grants (`x-githost-egress-grants`, or a JSON body's `egress_grants`):
    /// one per other storage prefix it may read, sent back on each read as `x-githost-grant`.
    grants: Arc<HashMap<String, String>>,
    /// One lock per pack key being filled into the cache (`fill_lock`): two requests that need the
    /// same key download it once, and fills of different keys never wait on each other. A
    /// process-wide lock here made every fetch, push and repack wait behind one rewrite's
    /// minutes-long fill.
    fill: Arc<Fills>,
    /// How long this request waits for the gate, or for another request's fill: WAIT_CAP
    /// (flight.rs), or a reader's last choice's `x-githost-wait-until`.
    wait: std::time::Duration,
}

/// Whether this process is a reader (`GITHOST_ENGINE_READER=1`, program design/engine-reads.md): it serves
/// upload-pack, its flights, forget and health, and nothing else, whatever it's asked.
static READER: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

fn reader() -> bool {
    READER.get().copied().unwrap_or(false)
}

/// The longest a last choice queues, whatever its `x-githost-wait-until` says: a grant's life is
/// minutes, so this bounds only a wrong clock.
const LAST_CHOICE_MAX: std::time::Duration = std::time::Duration::from_secs(3600);

/// A request's wait (`Cfg::wait`): a reader's last choice (`x-githost-last-choice: 1`) queues
/// until `x-githost-wait-until` (Unix seconds), RepoService having no reader after it; any other
/// waits WAIT_CAP.
fn wait_of(reader: bool, last_choice: bool, wait_until: Option<&str>, now: std::time::SystemTime) -> std::time::Duration {
    let until = wait_until.and_then(|v| v.parse::<u64>().ok());
    match (reader && last_choice, until) {
        (true, Some(t)) => {
            let now = now.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
            std::time::Duration::from_secs(t).saturating_sub(now).clamp(flight::WAIT_CAP, LAST_CHOICE_MAX)
        }
        _ => flight::WAIT_CAP,
    }
}

/// Whether a reader serves `parts` (the URL's path, split): the reads and what they need.
fn reader_serves(parts: &[&str]) -> bool {
    matches!(parts, ["repos", _, "upload-pack" | "tail" | "forget"] | ["repos", _, "flight", _])
}

impl Cfg {
    /// Whether this request's calls may store the repository's lasting objects (a pack, an index):
    /// the `p` claim its egress token carries, which only a push, a job or a merge gets
    /// (apps/engine/src/egress-auth.ts). A fetch's is false, and the egress refuses its writes with
    /// 403: a fill under a fetch that tried to store an index it made paid two refused round trips
    /// and a 400 ms pause for each pack (githost.ai, 2026-12-16: r24's cold fill of 31 packs, 16 s
    /// summed). Read, not verified: the egress still decides, and a token this can't read (none,
    /// outside a request or in a test) is tried as before.
    pub(crate) fn may_store(&self) -> bool {
        use base64::Engine as _;
        let claims = self.egress.strip_prefix("gee_").and_then(|t| t.rsplit_once('.')).and_then(|(body, _)| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(body).ok()).and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok());
        claims.as_ref().and_then(|c| c.get("p")).and_then(serde_json::Value::as_bool).unwrap_or(true)
    }
}

/// The fill locks by marker path (an entry no fill holds is dropped as others are added), what
/// receives read without filling (ranged.rs), and the requests being served (`Serving`): the state
/// one server's requests share, each `Cfg` holding it.
#[derive(Default)]
pub(crate) struct Fills(Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>, ranged::Cache, std::sync::atomic::AtomicUsize);

/// The fill lock of one repository's pack key.
pub(crate) fn fill_lock(cfg: &Cfg, repo: &str, key: &str) -> Arc<Mutex<()>> {
    let mut m = cfg.fill.0.lock().unwrap_or_else(|e| e.into_inner());
    // Held only by this map: no fill of that key is running or waiting.
    m.retain(|_, l| Arc::strong_count(l) > 1);
    m.entry(marker(cfg, repo, key)).or_default().clone()
}

/// The request's grants with a JSON body's `egress_grants` added (the gateway sends them there when
/// the call names its packs in the body).
fn body_grants(cfg: &Cfg, body: &[u8]) -> Cfg {
    #[derive(serde::Deserialize)]
    struct Grants {
        #[serde(default)]
        egress_grants: HashMap<String, String>,
    }
    match serde_json::from_slice::<Grants>(body) {
        Ok(g) if !g.egress_grants.is_empty() => {
            let mut all = (*cfg.grants).clone();
            all.extend(g.egress_grants);
            Cfg { grants: Arc::new(all), ..cfg.clone() }
        }
        _ => cfg.clone(),
    }
}

/// A framed head (`x-githost-framed: 1`, the engine Worker's calls; program design/repo-packs.md):
/// the body opens with a 4-byte big-endian length and that much JSON, then the request's own bytes.
/// It carries what outgrows a header: the live packs, and the call's egress grants.
#[derive(serde::Deserialize, Default)]
struct FramedHead {
    #[serde(default)]
    packs: Vec<String>,
    #[serde(default)]
    egress_grants: HashMap<String, String>,
    /// A fetch's wants that the Repo DO couldn't vouch for, and what they're checked against
    /// (readable.rs).
    #[serde(default)]
    readable: Option<readable::Readable>,
    /// Secret scanning's push protection for githost's own tokens: the hashes of those the pusher took a
    /// bypass for (the Repo's `push_bypasses`, at most leaked::MAX_TOKENS), which don't refuse the push and are
    /// answered, for the Repo to have revoked.
    #[serde(default)]
    tokens_allow: Vec<String>,
    /// The repository turned push protection off (`security_and_analysis`): a token found is answered, for
    /// the Repo to have revoked, and doesn't refuse the push.
    #[serde(default)]
    tokens_report: bool,
}

/// Most bytes a framed head may take: a repository's whole pack list, with room to spare.
const MAX_FRAMED_HEAD: usize = 16 << 20;

/// The framed head at the start of `body`, and how many bytes it took (its length prefix included).
fn read_framed(body: &mut dyn Read) -> Res<(FramedHead, u64)> {
    let mut len = [0u8; 4];
    body.read_exact(&mut len)?;
    let n = u32::from_be_bytes(len) as usize;
    if n > MAX_FRAMED_HEAD {
        return Err(format!("framed head: {n} bytes, past {MAX_FRAMED_HEAD}").into());
    }
    let mut head = vec![0u8; n];
    body.read_exact(&mut head)?;
    Ok((serde_json::from_slice(&head).map_err(|e| format!("framed head: {e}"))?, 4 + n as u64))
}

/// `cfg` with a framed head's egress grants added.
fn with_grants(cfg: &Cfg, grants: HashMap<String, String>) -> Cfg {
    if grants.is_empty() {
        return cfg.clone();
    }
    let mut all = (*cfg.grants).clone();
    all.extend(grants);
    Cfg { grants: Arc::new(all), ..cfg.clone() }
}

/// How long one read or write of a gateway call may make no progress, and a connection may take:
/// an egress that never answers fails its call instead of holding the request that made it (and
/// the push or fetch waiting on that) for ever. githost.ai, 2026-12-15: a receive's pack upload
/// never answered, ureq's default agent has no timeouts, and the push hung 51 minutes. Per read
/// and write, not per call: a large pack over a slow egress moves the whole time and finishes.
#[cfg(not(test))]
const EGRESS_STALL: std::time::Duration = std::time::Duration::from_secs(120);
/// In tests, long enough that a small, busy machine running the whole workspace never stalls a
/// healthy call this long, and short enough that the tests of a stalled one stay quick.
#[cfg(test)]
const EGRESS_STALL: std::time::Duration = std::time::Duration::from_secs(5);
const EGRESS_CONNECT: std::time::Duration = std::time::Duration::from_secs(30);

/// The agent every call to the gateway goes through (EGRESS_STALL, EGRESS_CONNECT).
pub(crate) fn gateway_http() -> &'static ureq::Agent {
    static A: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    A.get_or_init(|| {
        ureq::Agent::config_builder()
            .timeout_connect(Some(EGRESS_CONNECT))
            .timeout_per_read(Some(EGRESS_STALL))
            .timeout_per_write(Some(EGRESS_STALL))
            .build()
            .new_agent()
    })
}

/// A GET of `key` from the gateway's /internal: the request's token, and its grant for the key's
/// storage prefix when it has one (another repository's: a fork's ancestors, a search's page). A
/// CI key (`ci/…`: a job's log) is opened one key at a time, by a grant for the whole key.
pub(crate) fn internal_get(cfg: &Cfg, url: &str, key: &str) -> ureq::RequestBuilder<ureq::typestate::WithoutBody> {
    let prefix = if key.starts_with("ci/") { key } else { key.strip_prefix("search/").unwrap_or(key).split('/').next().unwrap_or("") };
    let r = gateway_http().get(url).header("x-githost-egress", &cfg.egress);
    match cfg.grants.get(prefix) {
        Some(g) => r.header("x-githost-grant", g),
        None => r,
    }
}

fn main() {
    let mut listen = "127.0.0.1:0".to_string();
    let mut data = PathBuf::from("./engine-data");
    let mut gateway = "http://127.0.0.1:8787".to_string();
    // The sources this binary was built from (build.rs): scripts/serve.ts checks it before starting us.
    if std::env::args().nth(1).as_deref() == Some("--source-hash") {
        println!("{}", env!("GITHOST_SOURCE_HASH"));
        return;
    }
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let v = args.next().unwrap_or_default();
        match a.as_str() {
            "--listen" => listen = v,
            "--data" => data = v.into(),
            "--gateway" => gateway = v,
            _ => panic!("unknown argument {a}"),
        }
    }
    // Two keys derived from the gateway's INTERNAL_SECRET (scripts/serve.ts, src/container.ts), never
    // the secret itself: one the gateway's calls carry, and the image proxy's, which signs URLs.
    let inbound = std::env::var("GITHOST_ENGINE_SECRET").expect("GITHOST_ENGINE_SECRET");
    let proxy = std::env::var("GITHOST_PROXY_KEY").expect("GITHOST_PROXY_KEY");
    // A reader's Container is started with GITHOST_ENGINE_READER=1 (engine-reader.ts): in its
    // env, beside its keys, so the Dockerfile's arguments are said once.
    let is_reader = std::env::var("GITHOST_ENGINE_READER").is_ok_and(|v| v == "1");
    READER.set(is_reader).ok();
    std::fs::create_dir_all(&data).expect("data dir");
    sweep_tmp(&data);
    flight::init(&data);
    flight::builds();
    markdown::init_proxy(&proxy).expect("GITHOST_PROXY_KEY: 64 hex digits");
    let cfg = Cfg { data, gateway, inbound, egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
    highlight::warm();
    let server = tiny_http::Server::http(&listen).expect("listen");
    println!("engine listening on {}{}", server.server_addr().to_ip().expect("ip address"), if is_reader { " as a reader" } else { "" });
    std::io::stdout().flush().ok();
    for req in server.incoming_requests() {
        let cfg = cfg.clone();
        thread::spawn(move || handle(&cfg, req));
    }
}

/// How long one write to a client may make no progress before it fails. A reader that stays
/// connected and stops reading otherwise holds its request's thread, and the `Using` that keeps
/// every pack retired after it from being deleted, for as long as it likes; and a build alone holds
/// its gate permit (flight.rs) and its memory while its write blocks, so builds whose readers went
/// away would fill the gate. A slow but live client moves some bytes within this; one that moves
/// none for a minute is gone or stalled. (A flight's leader writes to its file, never the socket:
/// a stalled reader of a flight stops only its own stream.)
#[cfg(not(test))]
const SEND_STALL: std::time::Duration = std::time::Duration::from_secs(60);
#[cfg(test)]
const SEND_STALL: std::time::Duration = std::time::Duration::from_secs(1);

/// Set SO_SNDTIMEO to `stall` on this process's TCP connection whose peer is `peer`. tiny_http
/// owns the accepted sockets and exposes none of them, and macOS doesn't copy a listening
/// socket's SO_SNDTIMEO to the sockets `accept` returns (Linux does), so the connection is found
/// among the process's descriptors by its peer address: unique, since the peer's port is its own
/// for this connection. One listing of the descriptors. → whether it was found and set.
fn send_stall_timeout(peer: std::net::SocketAddr, stall: std::time::Duration) -> bool {
    let tv = libc::timeval { tv_sec: stall.as_secs() as libc::time_t, tv_usec: stall.subsec_micros() as libc::suseconds_t };
    for fd in socket_fds() {
        if sock_addr(fd, true) != Some(peer) {
            continue;
        }
        // SAFETY: an open socket descriptor of this process, and a timeval of the size given.
        let rc = unsafe { libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_SNDTIMEO, (&raw const tv).cast(), std::mem::size_of::<libc::timeval>() as libc::socklen_t) };
        return rc == 0;
    }
    false
}

/// The address at one end of socket `fd`: its peer's, or its own.
fn sock_addr(fd: libc::c_int, peer: bool) -> Option<std::net::SocketAddr> {
    // SAFETY: zeroed sockaddr_storage is a valid value; the length says how much the call may write.
    let mut ss: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
    let at = (&raw mut ss).cast::<libc::sockaddr>();
    // SAFETY: `at` points to `len` writable bytes.
    let rc = unsafe { if peer { libc::getpeername(fd, at, &raw mut len) } else { libc::getsockname(fd, at, &raw mut len) } };
    if rc != 0 {
        return None;
    }
    match libc::c_int::from(ss.ss_family) {
        libc::AF_INET => {
            // SAFETY: the family says the storage holds a sockaddr_in.
            let a: libc::sockaddr_in = unsafe { std::ptr::read((&raw const ss).cast()) };
            let ip = std::net::Ipv4Addr::from(u32::from_be(a.sin_addr.s_addr));
            Some(std::net::SocketAddr::from((ip, u16::from_be(a.sin_port))))
        }
        libc::AF_INET6 => {
            // SAFETY: the family says the storage holds a sockaddr_in6.
            let a: libc::sockaddr_in6 = unsafe { std::ptr::read((&raw const ss).cast()) };
            let ip = std::net::Ipv6Addr::from(a.sin6_addr.s6_addr);
            Some(std::net::SocketAddr::from((ip, u16::from_be(a.sin6_port))))
        }
        _ => None,
    }
}

/// This process's open descriptors (Linux: /proc/self/fd).
#[cfg(target_os = "linux")]
fn socket_fds() -> Vec<libc::c_int> {
    std::fs::read_dir("/proc/self/fd").map(|d| d.flatten().filter_map(|e| e.file_name().to_str()?.parse().ok()).collect()).unwrap_or_default()
}

/// This process's open socket descriptors (macOS: proc_pidinfo's descriptor list).
#[cfg(target_os = "macos")]
fn socket_fds() -> Vec<libc::c_int> {
    let pid = std::process::id() as libc::c_int;
    let item = std::mem::size_of::<libc::proc_fdinfo>();
    // SAFETY: a null buffer asks only for the size the list needs.
    let need = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
    if need <= 0 {
        return Vec::new();
    }
    // Room for some opened meanwhile.
    let mut list = vec![libc::proc_fdinfo { proc_fd: 0, proc_fdtype: 0 }; need as usize / item + 16];
    // SAFETY: the buffer holds `list.len()` entries, and the call writes at most its size.
    let got = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, list.as_mut_ptr().cast(), (list.len() * item) as libc::c_int) };
    list.truncate(got.max(0) as usize / item);
    list.into_iter().filter(|f| f.proc_fdtype == libc::PROX_FDTYPE_SOCKET as u32).map(|f| f.proc_fd).collect()
}

/// Read what's left of a request's body, so a refusal reaches a client still sending it. A server
/// that answers before reading the whole body leaves the client writing into a closed connection:
/// git then reports a broken pipe or "unexpected disconnect" and never reads the refusal (a push
/// refused after its pack header, say). The body is bounded upstream (the gateway's request cap).
fn drain(req: &mut tiny_http::Request) {
    std::io::copy(&mut req.as_reader(), &mut std::io::sink()).ok();
}

/// A reader's 503 `reader-busy`, answered before the request's body is read: tiny_http reads what's
/// left of a body of known length once the answer is out. A try that can be turned away has a
/// second choice, so RepoService held its body as bytes, of known length (git-service.ts `build`);
/// a chunked one is drained first, as `answer` does, since what's left of it would be read as the
/// connection's next request.
fn reader_busy(mut req: tiny_http::Request) {
    if req.body_length().is_none() {
        drain(&mut req);
    }
    let h = |k: &str, v: &str| tiny_http::Header::from_bytes(k, v).unwrap();
    let body = serde_json::json!({"type": "reader-busy", "error": "this reader is full; try another"}).to_string();
    let res = tiny_http::Response::from_data(body).with_status_code(503).with_header(h("content-type", "application/json")).with_header(h("retry-after", "30"));
    req.respond(res).ok();
}

/// Answer a request, its body read to the end first. tiny_http drains a body of known length that
/// a handler leaves unread, but not a chunked one: what's left of it stays in the connection, and
/// the next request on it, of any kind, parses as garbage and gets a bare 400 (githost.ai,
/// 2026-12-15, once the gateway sent receive-pack's body chunked). Every answer goes through here
/// or `writer`.
fn answer<R: Read>(mut req: tiny_http::Request, res: tiny_http::Response<R>) {
    drain(&mut req);
    req.respond(res).ok();
}

/// The connection, for an answer written as it's made, the body read to the end first (`answer`).
fn writer(mut req: tiny_http::Request) -> Box<dyn Write + Send + 'static> {
    drain(&mut req);
    req.into_writer()
}

fn respond_json<T: Serialize>(req: tiny_http::Request, status: u16, body: &T) {
    let body = serde_json::to_vec(body).unwrap_or_default();
    let h = tiny_http::Header::from_bytes("content-type", "application/json").unwrap();
    answer(req, tiny_http::Response::from_data(body).with_status_code(status).with_header(h));
}

fn respond_api(req: tiny_http::Request, out: api::Out) {
    match out {
        api::Out::Json(status, v) => respond_json(req, status, &v),
        api::Out::Bytes(data, oid) => {
            let h = tiny_http::Header::from_bytes("x-githost-oid", oid).unwrap();
            answer(req, tiny_http::Response::from_data(data).with_header(h));
        }
        api::Out::JsonBytes(data) => {
            let h = tiny_http::Header::from_bytes("content-type", "application/json; charset=utf-8").unwrap();
            answer(req, tiny_http::Response::from_data(data).with_header(h));
        }
        // The permit goes once the answer is out.
        api::Out::Blob { data, oid, size, permit: _permit } => {
            let h = |k: &str, v: &str| tiny_http::Header::from_bytes(k, v).unwrap();
            answer(req, tiny_http::Response::from_data(data).with_header(h("x-githost-oid", &oid)).with_header(h("x-githost-size", &size.to_string())));
        }
    }
}

/// What this process holds in memory, in bytes (0 where the platform doesn't say). `rss` counts
/// mapped pack files' pages, which are file-backed and reclaimable; `anon` is what isn't (Linux
/// RssAnon; macOS phys_footprint), the part a container's memory must hold. `*_peak`: the most
/// since the process started.
#[derive(serde::Serialize, Default)]
struct Memory {
    rss: u64,
    rss_peak: u64,
    anon: u64,
    anon_peak: u64,
}

#[cfg(target_os = "linux")]
fn memory() -> Memory {
    // /proc/self/status, in kB: VmRSS, VmHWM (its peak), RssAnon. No peak for RssAnon.
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let kb = |key: &str| {
        status
            .lines()
            .find_map(|l| l.strip_prefix(key).and_then(|v| v.trim().trim_end_matches("kB").trim().parse::<u64>().ok()))
            .map_or(0, |k| k * 1024)
    };
    Memory { rss: kb("VmRSS:"), rss_peak: kb("VmHWM:"), anon: kb("RssAnon:"), anon_peak: 0 }
}

#[cfg(target_os = "macos")]
fn memory() -> Memory {
    let mut m = Memory::default();
    // SAFETY: each call fills at most the zeroed struct it's given, for this process.
    unsafe {
        let mut task: libc::proc_taskinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
        if libc::proc_pidinfo(libc::getpid(), libc::PROC_PIDTASKINFO, 0, (&raw mut task).cast(), size) == size {
            m.rss = task.pti_resident_size;
        }
        let mut u: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut u) == 0 {
            m.rss_peak = u.ru_maxrss.max(0) as u64; // bytes on macOS
        }
        let mut ri: libc::rusage_info_v4 = std::mem::zeroed();
        if libc::proc_pid_rusage(libc::getpid(), libc::RUSAGE_INFO_V4, (&raw mut ri).cast()) == 0 {
            m.anon = ri.ri_phys_footprint;
            m.anon_peak = ri.ri_lifetime_max_phys_footprint;
        }
    }
    m
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn memory() -> Memory {
    Memory::default()
}

fn header<'a>(req: &'a tiny_http::Request, name: &'static str) -> Option<&'a str> {
    req.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str())
}

/// The shared secret against what a request sent, in time that doesn't depend on where they first
/// differ (only on the length, which isn't secret): a byte-by-byte `==` would let a caller who can
/// time many requests learn the secret a prefix at a time.
fn secret_eq(sent: &[u8], secret: &[u8]) -> bool {
    sent.len() == secret.len() && sent.iter().zip(secret).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// One request counted while it lives, in the requests its server is serving (Fills' count),
/// `/health` and `/busy` aside: from when `handle` takes it until it returns, its answer written.
/// Per server, not per process: the process has one, and tests, each with their own server in
/// parallel, then count only their own (a static once made `/busy`'s test flaky, main's run 839).
///
/// Why the process counts, and not only the Engine DO: a deploy resets the DO while a push or a
/// clone still streams through the old instance to this same process, and the new instance starts
/// with no calls of its own in flight. It asks `/busy` before a stop, so a stop it decides (a stale
/// image, a rotated key, an outgrown class) waits for those streams instead of destroying the
/// Container under them.
struct Serving<'a>(&'a std::sync::atomic::AtomicUsize);

impl<'a> Serving<'a> {
    fn begin(cfg: &'a Cfg) -> Self {
        cfg.fill.2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Serving(&cfg.fill.2)
    }

    fn now(cfg: &Cfg) -> usize {
        cfg.fill.2.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl Drop for Serving<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

fn handle(cfg: &Cfg, mut req: tiny_http::Request) {
    let url = req.url().to_string();
    if url == "/health" {
        answer(req, tiny_http::Response::from_string("ok"));
        return;
    }
    if url == "/busy" {
        answer(req, tiny_http::Response::from_string(Serving::now(cfg).to_string()));
        return;
    }
    let _serving = Serving::begin(cfg);
    // An empty key opens nothing.
    if cfg.inbound.is_empty() || !header(&req, "x-githost-secret").is_some_and(|s| secret_eq(s.as_bytes(), cfg.inbound.as_bytes())) {
        respond_json(req, 403, &serde_json::json!({"error": "forbidden"}));
        return;
    }
    // This request's calls to the gateway carry its egress token, and nothing else.
    let grants = header(&req, "x-githost-egress-grants")
        .unwrap_or_default()
        .split(',')
        .filter_map(|g| g.split_once(':'))
        .map(|(p, g)| (p.to_owned(), g.to_owned()))
        .collect();
    let cfg = &Cfg { egress: header(&req, "x-githost-egress").unwrap_or_default().to_string(), grants: Arc::new(grants), ..cfg.clone() };
    // What the engine holds in memory now and at most since it started (engine-ceiling: a
    // container's size is the peak of what it serves).
    if url == "/memory" {
        let mut v = serde_json::json!(memory());
        v["load"] = flight::status();
        return respond_json(req, 200, &v);
    }
    let parts: Vec<&str> = url.trim_start_matches('/').split('/').collect();
    if reader() {
        if !reader_serves(&parts) {
            drain(&mut req);
            return respond_json(req, 404, &serde_json::json!({"error": "a reader serves upload-pack only"}));
        }
        // Full, a try with a second choice is turned away before its request is read, so RepoService
        // can send that request to its next reader whole (engine-reader.ts).
        let last_choice = header(&req, "x-githost-last-choice") == Some("1");
        if parts.get(2) == Some(&"upload-pack") && !last_choice && flight::builds().full() {
            return reader_busy(req);
        }
    }
    let wait = wait_of(reader(), header(&req, "x-githost-last-choice") == Some("1"), header(&req, "x-githost-wait-until"), std::time::SystemTime::now());
    let cfg = &Cfg { wait, ..cfg.clone() };
    if let ["repos", repo, "search", op] = parts.as_slice()
        && valid_repo(repo) {
            let (repo, op) = (repo.to_string(), op.to_string());
            let mut body = Vec::new();
            if let Err(e) = req.as_reader().read_to_end(&mut body) {
                return respond_json(req, 400, &serde_json::json!({"error": e.to_string()}));
            }
            let cfg = &body_grants(cfg, &body);
            // An index build as a job collected by id (jobs.rs): answered 202 at once.
            if let (Some(id), "index") = (header(&req, "x-githost-job"), op.as_str()) {
                let (c, r) = (cfg.clone(), repo.clone());
                let (status, v) = jobs::start(&repo, id, move || search::handle(&c, &r, "index", &body));
                return respond_json(req, status, &v);
            }
            let (status, v) = search::handle(cfg, &repo, &op, &body);
            return respond_json(req, status, &v);
        }
    if let ["engine", "code", action] = parts.as_slice() {
        let action = action.to_string();
        let mut body = Vec::new();
        if let Err(e) = req.as_reader().read_to_end(&mut body) {
            return respond_json(req, 400, &serde_json::json!({"error": e.to_string()}));
        }
        let cfg = &body_grants(cfg, &body);
        // The class's object limit (EngineDomain's withLimit): what bounds a merge's carried pack.
        let max_objects = header(&req, "x-githost-max-objects").and_then(|v| v.parse().ok());
        return respond_api(req, code::handle(cfg, &action, &body, max_objects));
    }
    // An R2 flight's follow (flight.rs follow_events): `/repos/<repo>/flight/<hash>?follow&from=<n>`.
    if let ["repos", repo, "flight", rest] = parts.as_slice()
        && valid_repo(repo)
    {
        let (hash, query) = rest.split_once('?').unwrap_or((rest, ""));
        let from = query.split('&').find_map(|p| p.strip_prefix("from=")).and_then(|n| n.parse::<u32>().ok()).unwrap_or(0);
        // `wait`: a cover's follow, opened as its clone is told to wait, before its job has reached
        // this engine or begun its flight. Held open (keepalives) until the flight is known, at most
        // COVER_FOLLOW_WAIT, then ended with nothing said, which the follow takes as a cut and opens
        // again (follow.ts, FOLLOW_OPENS): one request whatever the wait.
        let wait = query.split('&').any(|p| p == "wait");
        let found = flight::find(repo, hash);
        if found.is_none() && !wait {
            return respond_json(req, 404, &serde_json::json!({"type": "unknown-flight", "error": "this engine doesn't know that flight"}));
        }
        drain(&mut req);
        let mut socket = writer(req);
        if write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").is_err() {
            return;
        }
        let mut out = Chunked::buffered(socket);
        let Some(flight) = found.or_else(|| awaited_flight(repo, hash, &mut out)) else {
            Chunked::end(out, true);
            return;
        };
        let followed = flight::follow_events(&flight, from, &mut out);
        Chunked::end(out, followed.is_ok());
        return;
    }
    let (repo, action) = match parts.as_slice() {
        ["repos", repo, action] if valid_repo(repo) => (repo.to_string(), action.to_string()),
        _ => {
            respond_json(req, 404, &serde_json::json!({"error": "not found"}));
            return;
        }
    };
    // Prewarm (gateway prewarm.ts): reaching here started the container; nothing more to do.
    if action == "warm" {
        answer(req, tiny_http::Response::empty(204));
        return;
    }
    // Counted so index runs can report whether they overlapped git work.
    let _git_op = search::GitOp::start();
    if action == "receive-pack" {
        // A framed head: the packs (and the egress grants) come in the body, never a header.
        let framed = if header(&req, "x-githost-framed") == Some("1") {
            match read_framed(req.as_reader()) {
                Ok(h) => Some(h),
                Err(e) => return respond_json(req, 400, &serde_json::json!({"error": e.to_string(), "capabilities": null})),
            }
        } else {
            None
        };
        let (head_packs, head_bytes, cfg, tokens_allow, tokens_report) = match framed {
            Some((h, n)) => (Some(h.packs), n, &with_grants(cfg, h.egress_grants), h.tokens_allow, h.tokens_report),
            None => (None, 0, cfg, Vec::new(), false),
        };
        if tokens_allow.len() > leaked::MAX_TOKENS {
            drain(&mut req);
            return respond_json(req, 400, &serde_json::json!({"error": "tokens_allow: too many", "capabilities": null}));
        };
        let list = |name: &'static str| -> Vec<String> {
            header(&req, name).unwrap_or("").split(',').filter(|k| !k.is_empty()).map(str::to_owned).collect()
        };
        let mut r = ReceiveReq {
            body_len: req.body_length().map(|n| n as u64),
            key: header(&req, "x-githost-key").unwrap_or("").to_owned(),
            skip: header(&req, "x-githost-skip").and_then(|v| v.parse().ok()).unwrap_or(0),
            packs: head_packs.unwrap_or_else(|| list("x-githost-packs")),
            tips: list("x-githost-tips"),
            protect: Vec::new(),
            skip_parsed: head_bytes,
            paths: Vec::new(),
            objects: header(&req, "x-githost-objects").and_then(|v| v.parse().ok()).unwrap_or(0),
            max_objects: header(&req, "x-githost-max-objects").and_then(|v| v.parse().ok()),
            hooks: None,
            grant: None,
            default_update: None,
            updates: Vec::new(),
            tokens_allow,
            tokens_report,
            stored: header(&req, "x-githost-stored") == Some("1"),
        };
        // x-githost-hooks: the repository's push-hook matchers (pushhooks.rs), sent only when it has a
        // registration. A bad header is the gateway's bug: refused, never ignored.
        let spec = match header(&req, "x-githost-hooks").map(pushhooks::Spec::parse) {
            None => None,
            Some(Ok(s)) => Some(s),
            Some(Err(e)) => {
                drain(&mut req);
                return respond_json(req, 400, &serde_json::json!({"error": e, "capabilities": null}));
            }
        };
        // x-githost-paths: a path-limited writer's scopes (pathgrant.rs), sent only for one. A bad
        // header is the gateway's bug: refused, never ignored (ignoring it would pass the push).
        let grant_spec = match header(&req, "x-githost-paths").map(pathgrant::Spec::parse) {
            None => None,
            Some(Ok(s)) => Some(s),
            Some(Err(e)) => {
                drain(&mut req);
                return respond_json(req, 400, &serde_json::json!({"error": e, "capabilities": null}));
            }
        };
        // x-githost-head: "<default branch ref> <tip>" (the Repo DO's, read with the live packs):
        // what new branches' paths are compared against (overlap.rs).
        let head = header(&req, "x-githost-head").and_then(|v| {
            let (name, tip) = v.split_once(' ')?;
            Some((name.to_owned(), ObjectId::from_hex(tip.as_bytes()).ok()?))
        });

        // x-githost-parse: the body opens with the command list; parse it here (its new values
        // are the tips) and return it, so the gateway passes the request body through untouched.
        let mut commands = None;
        if header(&req, "x-githost-parse") == Some("1") {
            let mut counted = Counted { inner: req.as_reader(), n: 0 };
            let parsed = read_commands(&mut counted);
            r.skip_parsed += counted.n;
            match parsed {
                Ok(c) => {
                    r.tips = c.commands.iter().map(|c| c.new.clone()).filter(|n| n.bytes().any(|b| b != b'0')).collect();
                    r.tips.sort();
                    r.tips.dedup();
                    let zero = |s: &str| s.bytes().all(|b| b == b'0');
                    // Every update (not creations or deletions) gets a force-push and merge-commit
                    // check (protect.rs); the gateway decides which refs a rule covers.
                    r.protect = c
                        .commands
                        .iter()
                        .filter(|c| !zero(&c.old) && !zero(&c.new))
                        .take(protect::MAX_REFS)
                        .map(|c| (c.name.clone(), c.old.clone(), c.new.clone()))
                        .collect();
                    let all: Vec<_> = c.commands.iter().map(|c| (c.name.clone(), c.old.clone(), c.new.clone())).collect();
                    r.paths = overlap::wants(&all, head.as_ref().map(|(n, t)| (n.as_str(), *t)));
                    let head_ref = head.as_ref().map(|(n, t)| (n.as_str(), *t));
                    if let Some(spec) = spec {
                        let w = pushhooks::wants(&all, head_ref);
                        r.hooks = Some((spec, w));
                    }
                    if let Some(spec) = grant_spec {
                        let w = pathgrant::wants(&all, head_ref);
                        r.grant = Some((spec, w));
                    }
                    r.default_update = default_update(&all, head.as_ref().map(|(n, _)| n.as_str()));
                    r.updates = c.commands.iter().map(|c| (c.name.clone(), c.new.clone())).collect();
                    commands = Some(c);
                }
                Err(e) => {
                    let caps = e.downcast_ref::<TooManyCommands>().map(|t| t.capabilities.clone());
                    drain(&mut req);
                    return respond_json(req, 400, &serde_json::json!({"error": e.to_string(), "capabilities": caps}));
                }
            }
        }
        let (key, started) = (r.key.clone(), std::time::Instant::now());
        // The refs it asks to update, for the done line: a push that moves refs and stores no pack
        // (a lock's heartbeat, a queue's place) is counted from the log directly.
        let refs = refs_said(commands.as_ref().map_or(&[][..], |c| &c.commands[..]));
        eprintln!("receive {repo} {key}: start, {} live packs, body {:?} bytes", r.packs.len(), r.body_len);
        // No commands and nothing after them (a lone flush: git with nothing to update): nothing to
        // receive or check, so no fill of the repository's packs either. A cold engine filled
        // githost/program's packs for 65 s over one (githost.ai, 2026-12-15 14:12 UTC).
        let empty = !r.stored && commands.as_ref().is_some_and(|c| c.commands.is_empty()) && r.body_len == Some(r.skip_parsed);
        let res = if empty { Ok(ReceiveRes::default()) } else { receive(cfg, &repo, r, req.as_reader()) };
        match &res {
            Ok(r) => eprintln!(
                "receive {repo} {key}: done in {:?}, {} objects, {}; refs {refs}{}",
                started.elapsed(),
                r.objects,
                stored_said(r),
                r.error.as_ref().map_or(String::new(), |e| format!(", refused: {e}"))
            ),
            Err(e) => eprintln!("receive {repo} {key}: failed in {:?}: {}", started.elapsed(), chain(&**e)),
        }
        // A refusal can come before the whole pack was read (past the engine's class, an invalid
        // pack): read the rest, so git gets to read why.
        if res.is_err() {
            drain(&mut req);
        }
        match res {
            Ok(mut r) => {
                r.commands = commands;
                respond_json(req, 200, &r)
            }
            Err(e) if e.downcast_ref::<PushTooLarge>().is_some() => {
                // As TooManyCommands: a 400 with the client's capabilities, which the gateway
                // turns into git's report-status `unpack <reason>`; and the count it needs.
                let needs = e.downcast_ref::<PushTooLarge>().map_or(0, |t| t.needs);
                let caps = commands.map(|c| c.capabilities);
                let body = serde_json::to_vec(&serde_json::json!({"error": e.to_string(), "capabilities": caps})).unwrap_or_default();
                let h = tiny_http::Header::from_bytes("content-type", "application/json").unwrap();
                let n = tiny_http::Header::from_bytes("x-githost-needs-objects", needs.to_string()).unwrap();
                answer(req, tiny_http::Response::from_data(body).with_status_code(400).with_header(h).with_header(n));
            }
            Err(e) if e.downcast_ref::<leaked::TokensFound>().is_some() => {
                // Refused, and nothing stored: Repo has them revoked and words it.
                let (tokens, more) = e.downcast_ref::<leaked::TokensFound>().map(|t| (t.found.clone(), t.more)).unwrap_or_default();
                respond_json(req, 200, &ReceiveRes { error: Some(e.to_string()), tokens, tokens_more: more, commands, ..Default::default() })
            }
            Err(e) => respond_json(req, 200, &ReceiveRes { error: Some(chain(&*e)), commands, ..Default::default() }),
        }
        return;
    }
    if action == "import" {
        let mut body = Vec::new();
        let res = req.as_reader().read_to_end(&mut body).map_err(Into::into).and_then(|_| import(cfg, &repo, &body));
        return match res {
            Ok(v) => respond_json(req, 200, &v),
            Err(e) => respond_json(req, 200, &serde_json::json!({"error": e.to_string(), "stored": false, "objects": 0, "bytes": 0, "tips": [], "refs": []})),
        };
    }
    let mut body = Vec::new();
    if let Err(e) = req.as_reader().read_to_end(&mut body) {
        respond_json(req, 400, &serde_json::json!({"error": e.to_string()}));
        return;
    }
    let cfg = &body_grants(cfg, &body);
    // A job (scan, rewrite, repack, check) collected by id (jobs.rs): started on its own thread and
    // answered 202 at once; `job` collects it.
    if let Some(id) = header(&req, "x-githost-job").map(str::to_owned)
        && let Some(run) = job_of(cfg, &repo, &action, body.clone())
    {
        let (status, v) = jobs::start(&repo, &id, run);
        return respond_json(req, status, &v);
    }
    match action.as_str() {
        "job" => {
            let (status, v) = jobs::collect(&repo, &body);
            respond_json(req, status, &v)
        }
        "upload-pack" => {
            // A framed head: the packs (and the egress grants) come in the body, never a header.
            let (keys, body, cfg, readable): (Vec<String>, Vec<u8>, &Cfg, _) = if header(&req, "x-githost-framed") == Some("1") {
                let mut at = &body[..];
                match read_framed(&mut at) {
                    Ok((h, _)) => (h.packs, at.to_vec(), &with_grants(cfg, h.egress_grants), h.readable),
                    Err(e) => return respond_json(req, 400, &serde_json::json!({"error": e.to_string()})),
                }
            } else {
                let keys = header(&req, "x-githost-packs").unwrap_or("").split(',').filter(|k| !k.is_empty()).map(str::to_owned).collect();
                (keys, body, cfg, None)
            };
            // A reader that stops reading fails the response's writes after SEND_STALL, so it can't
            // hold this thread, or the packs below, for as long as it stays connected.
            // Not found, a stalled reader would hold its build's permit: said, since nothing else would.
            if let Some(peer) = req.remote_addr().copied()
                && !send_stall_timeout(peer, SEND_STALL)
            {
                eprintln!("engine: upload-pack {repo}: no send timeout set on the connection from {peer}");
            }
            let v2 = header(&req, "x-githost-protocol") == Some("2");
            let tags = header(&req, "x-githost-tags").unwrap_or("").to_owned();
            let not = header(&req, "x-githost-deepen-not").map(str::to_owned);
            let follow = header(&req, "x-githost-follow") == Some("1");
            // A fetch with haves on a cache that lacks a listed pack reads what it needs by range
            // (by_range.rs), never waiting on a whole fill, its own or another request's; what it
            // leaves (anything else, a fetch past its bounds) the fill answers below.
            let req = if keys.iter().all(|k| cached(cfg, &repo, k)) || !by_range::has_haves(&body) {
                req
            } else {
                match by_range::upload_pack(cfg, &repo, &keys, &body, v2, &tags, not.as_deref(), readable.as_ref(), follow, req) {
                    None => {
                        // The cache filled behind it, as the fetch would have: the next request, of
                        // any kind, finds it warm. A fill already running for a key is waited on
                        // here, off any request's path.
                        // One a repository: the fetches beside this one leave it to this one's
                        // (rev-eng).
                        static FILLING: std::sync::OnceLock<Mutex<HashSet<String>>> = std::sync::OnceLock::new();
                        let filling = FILLING.get_or_init(Mutex::default);
                        if filling.lock().unwrap_or_else(|e| e.into_inner()).insert(repo.clone()) {
                            let (cfg, repo) = (cfg.clone(), repo.clone());
                            thread::spawn(move || {
                                // Let go however the fill ends, a panic too (rev-eng).
                                struct Done<'a>(&'a Mutex<HashSet<String>>, String);
                                impl Drop for Done<'_> {
                                    fn drop(&mut self) {
                                        self.0.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.1);
                                    }
                                }
                                let _done = Done(filling, repo.clone());
                                if let Err(e) = ensure_packs_filled(&cfg, &repo, &keys) {
                                    eprintln!("fill {repo}: behind a fetch by range: {e}");
                                }
                            });
                        }
                        return;
                    }
                    Some(req) => req,
                }
            };
            // Held while the response streams: no pack it lists is deleted under it.
            let view = match View::of(cfg, &repo, &keys) {
                Ok(v) => v,
                // A fill the gate turned away: git's own refusal, "remote error: githost: busy".
                Err(e) if e.downcast_ref::<flight::Busy>().is_some() => return refuse_upload(req, &e.to_string()),
                Err(e) => {
                    respond_json(req, 500, &serde_json::json!({"error": e.to_string()}));
                    return;
                }
            };
            let judge = match readable.as_ref().map(|r| readable::Judge::of(cfg, &repo, &view, r)).transpose() {
                Ok(j) => j.map(|j| (j, readable.map(|r| r.ids).unwrap_or_default())),
                Err(e) => return respond_json(req, 500, &serde_json::json!({"error": e.to_string()})),
            };
            upload_pack(cfg, &view, &repo, &body, v2, &tags, not.as_deref(), judge.as_ref(), follow, req);
        }
        // A clone's tail beyond its cover (tail.rs): the pack itself, or why not. Too large or busy
        // are said apart (413, 503): the clone is built by the engine instead.
        "tail" => match tail::tail(cfg, &repo, &body) {
            Ok(pack) => {
                let ctype = tiny_http::Header::from_bytes("content-type", "application/x-git-packfile").unwrap();
                answer(req, tiny_http::Response::from_data(pack).with_header(ctype));
            }
            Err(e) if e.downcast_ref::<tail::TooLarge>().is_some() => respond_json(req, 413, &serde_json::json!({"type": "tail-too-large", "error": e.to_string()})),
            Err(e) if e.downcast_ref::<flight::Busy>().is_some() => respond_json(req, 503, &serde_json::json!({"type": "busy", "error": e.to_string()})),
            Err(e) => respond_json(req, 500, &serde_json::json!({"error": e.to_string()})),
        },
        "adopt" => match forks::adopt(cfg, &repo, &body) {
            Ok(v) => respond_json(req, 200, &v),
            Err(e) => respond_json(req, 500, &serde_json::json!({"error": e.to_string()})),
        },
        "scan" => match reclaim::scan(cfg, &repo, &body) {
            Ok(v) => respond_json(req, 200, &v),
            Err(e) => respond_json(req, 500, &serde_json::json!({"error": e.to_string()})),
        },
        "forget" => match reclaim::forget(cfg, &repo, &body) {
            Ok(v) => respond_json(req, 200, &v),
            Err(e) => respond_json(req, 500, &serde_json::json!({"error": e.to_string()})),
        },
        "rewrite" => match reclaim::rewrite(cfg, &repo, &body) {
            Ok(Some(v)) => respond_json(req, 200, &v),
            Ok(None) => respond_json(req, 202, &serde_json::json!({"running": true})),
            Err(e) => respond_json(req, 500, &serde_json::json!({"error": e.to_string()})),
        },
        "repack" => match repack(cfg, &repo, &body) {
            Ok(v) => respond_json(req, 200, &v),
            Err(e) => respond_json(req, 500, &serde_json::json!({"error": e.to_string()})),
        },
        "logs-zip" => match logzip::build(cfg, &repo, &body) {
            Ok(v) => respond_json(req, 200, &v),
            Err(e) => respond_json(req, 500, &serde_json::json!({"error": e.to_string()})),
        },
        "log" | "commits" | "tree" | "blob" | "highlight" | "diff" | "rawdiff" | "merge" | "tags" | "mergeability" | "hunks" | "suggest" | "dirs" | "tree-delta" | "push-hooks" => respond_api(req, api::handle(cfg, &repo, &action, &body)),
        _ => respond_json(req, 404, &serde_json::json!({"error": "not found"})),
    }
}

/// An upload-pack refused in git's own terms: its `ERR` line, which git prints as "remote error: <msg>".
fn refuse_upload(req: tiny_http::Request, msg: &str) {
    let ctype = tiny_http::Header::from_bytes("content-type", "application/x-git-upload-pack-result").unwrap();
    answer(req, tiny_http::Response::from_data(githost_wire::pkt(format!("ERR {msg}\n").as_bytes())).with_header(ctype));
}

/// A job route's work, for jobs::start: its status and answer as its call would have had them.
fn job_of(cfg: &Cfg, repo: &str, action: &str, body: Vec<u8>) -> Option<impl FnOnce() -> (u16, serde_json::Value) + Send + 'static> {
    let err = |e: Box<dyn std::error::Error + Send + Sync>| (500, serde_json::json!({"error": e.to_string()}));
    let kind = match action {
        "scan" | "rewrite" | "repack" | "check" | "reaches" | "mirror" | "cover" => action.to_owned(),
        _ => return None,
    };
    let (cfg, repo) = (cfg.clone(), repo.to_owned());
    Some(move || match kind.as_str() {
        "scan" => reclaim::scan(&cfg, &repo, &body).map(|v| (200, serde_json::json!(v))).unwrap_or_else(err),
        "check" => reclaim::check(&cfg, &repo, &body).map(|v| (200, v)).unwrap_or_else(err),
        "reaches" => reaches::reaches(&cfg, &repo, &body).map(|v| (200, v)).unwrap_or_else(err),
        "cover" => cover::cover(&cfg, &repo, &body).map(|v| (200, v)).unwrap_or_else(err),
        // The mirror's push (push.rs): its own status inside the answer, so the job's status
        // is the call's.
        "mirror" => push::job(&cfg, &repo, &body).map(|v| (v["status"].as_u64().unwrap_or(200) as u16, v)).unwrap_or_else(err),
        // The rewrite's own job, waited for whatever it takes (`wait`): this thread is the caller.
        "rewrite" => match reclaim::rewrite(&cfg, &repo, &body) {
            Ok(Some(v)) => (200, v),
            Ok(None) => (409, serde_json::json!({"error": "the rewrite is running under another call"})),
            Err(e) => err(e),
        },
        _ => repack(&cfg, &repo, &body).map(|v| (200, serde_json::json!(v))).unwrap_or_else(err),
    })
}

/// A clone's cover's key (cover.rs): a pack key whose name starts `cover-`.
pub(crate) fn valid_cover_key(key: &str, repo: &str) -> bool {
    valid_key(key, repo) && key[repo.len() + 1..].starts_with("cover-")
}

/// Pack keys look like `<repo>/<name>.pack`, with a URL- and path-safe name.
pub(crate) fn valid_key(key: &str, repo: &str) -> bool {
    key.strip_prefix(repo).and_then(|k| k.strip_prefix('/')).and_then(|k| k.strip_suffix(".pack")).is_some_and(|n| {
        !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub(crate) fn valid_repo(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn objects_dir(cfg: &Cfg, repo: &str) -> PathBuf {
    cfg.data.join(repo).join("objects")
}

/// Every pack in the repository's cache, listed or not: for a push's checks, which ask the listed
/// indexes themselves, and for jobs, which walk from the roots. What answers a reader opens a `View`.
fn odb(cfg: &Cfg, repo: &str) -> Res<gix::odb::Handle> {
    let dir = objects_dir(cfg, repo);
    std::fs::create_dir_all(dir.join("pack"))?;
    odb_at(&dir)
}

/// The objects under `dir`: a `View`'s, or an opened repository's.
pub(crate) fn odb_at(dir: &Path) -> Res<gix::odb::Handle> {
    let mut h = gix::odb::at(dir, gix::hash::Kind::Sha1)?;
    h.prevent_pack_unload();
    Ok(h)
}

/// What one read may see: the packs its request lists, and nothing else this engine has on disk.
///
/// The cache holds packs no list names any more: a repack's inputs, fetched again by a request that
/// read the list just before the swap, or a rewritten pack whose `forget` hasn't come. One of them
/// can hold a commit somebody removed for good, so a read of the whole cache served it long after
/// (sh-sysdog, 2026-12-15). Here a message missed leaves bytes on the disk, and serves none.
///
/// A repository's folder of its own under `tmp`, its packs hard links, so a pack retired meanwhile
/// stays readable to the end; what a merge writes goes there too, and goes with it.
#[must_use]
pub(crate) struct View {
    dir: PathBuf,
    _using: Using,
    /// How long making it took: the fill, when the cache lacked a listed pack.
    took: std::time::Duration,
    /// Of its packs, those the fill fetched (none: the cache held them all).
    fetched: usize,
}

impl View {
    /// Every listed pack in the cache (`ensure_packs`), and the view of them.
    pub(crate) fn of(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<View> {
        let started = std::time::Instant::now();
        let (using, filled) = ensure_packs_filled(cfg, repo, keys)?;
        let mut view = View { dir: cfg.data.join("tmp").join(format!("view-{}", unique_id())), _using: using, took: std::time::Duration::ZERO, fetched: filled.fetched };
        let to = view.objects().join("pack");
        std::fs::create_dir_all(&to)?;
        let from = objects_dir(cfg, repo).join("pack");
        // No pack is retired, or put back, between its name and its links.
        let _files = pack_files();
        for k in keys {
            let name = match listed_name(cfg, repo, k) {
                Ok(n) => n,
                // Rewritten since the list was read (`ensure_packs`): what it alone held is gone.
                Err(_) if reclaim::tombstone(cfg, repo, k).exists() => continue,
                Err(e) => return Err(format!("{k} left the cache: {e}").into()),
            };
            // The data first, as everywhere: no reader sees an index without it.
            link(&from.join(format!("pack-{name}.pack")), &to.join(format!("pack-{name}.pack")))?;
            let idx = from.join(format!("pack-{name}.idx"));
            let idx = if idx.exists() { idx } else { from.join(format!("pack-{name}.idx.retired")) };
            link(&idx, &to.join(format!("pack-{name}.idx")))?;
        }
        view.took = started.elapsed();
        Ok(view)
    }

    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    fn objects(&self) -> PathBuf {
        self.dir.join("objects")
    }

    pub(crate) fn odb(&self) -> Res<gix::odb::Handle> {
        odb_at(&self.objects())
    }
}

impl Drop for View {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

/// A hard link, unless it's there: two keys can name one pack.
fn link(from: &Path, to: &Path) -> std::io::Result<()> {
    match std::fs::hard_link(from, to) {
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        r => r,
    }
}

/// Where a pushed pack waits, invisible to fetches, until a later request's live pack list names
/// its key (`ensure_packs` adopts it) or it ages out (`sweep_staging`). Nothing tells the engine
/// that a push was kept or refused: the Repo DO's pack list is the only record.
fn staging(cfg: &Cfg, repo: &str, key: &str) -> PathBuf {
    cfg.data.join(repo).join("staging").join(key.replace('/', "_"))
}

/// Make a staged pack visible: move it into the repository's pack directory and mark its key.
/// Returns whether there was a staged pack to adopt.
fn adopt_staged(cfg: &Cfg, repo: &str, key: &str) -> Res<bool> {
    let stage = staging(cfg, repo, key);
    let dir = stage.join("objects/pack");
    if !dir.exists() {
        return Ok(false);
    }
    let pack_dir = objects_dir(cfg, repo).join("pack");
    std::fs::create_dir_all(&pack_dir).at(&pack_dir)?;
    let _files = pack_files();
    let mut adopted = marker(cfg, repo, key).exists();
    if !adopted {
        let mut name = None;
        // .pack before .idx, so a reader never sees an index without its pack.
        let mut files: Vec<PathBuf> = std::fs::read_dir(&dir).at(&dir)?.filter_map(|e| e.ok().map(|e| e.path())).collect();
        files.sort_by_key(|p| p.extension().is_some_and(|e| e == "idx"));
        for f in files {
            if f.extension().is_some_and(|e| e == "pack") {
                name = f.file_stem().map(|s| s.to_string_lossy().trim_start_matches("pack-").to_owned());
            }
            std::fs::rename(&f, pack_dir.join(f.file_name().ok_or("bad name")?)).at(&f)?;
        }
        if let Some(n) = name {
            let m = marker(cfg, repo, key);
            std::fs::create_dir_all(m.parent().unwrap()).at(&m)?;
            write_marker(cfg, repo, &m, &n)?;
            adopted = true;
        }
    }
    std::fs::remove_dir_all(&stage).ok();
    Ok(adopted)
}

/// Staged packs older than this are deleted: refused pushes, and accepted ones no request has
/// named since (those are fetched from R2 like any other pack when next needed).
const STAGING_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(3600);

/// Delete staged packs untouched for `STAGING_MAX_AGE`. Age is the newest modification time of
/// the stage and its pack files, so a receive still writing its pack is never swept.
fn sweep_staging(cfg: &Cfg, repo: &str) {
    let Ok(dir) = std::fs::read_dir(cfg.data.join(repo).join("staging")) else { return };
    let newest = |p: &Path| -> Option<std::time::SystemTime> {
        let mut t = std::fs::metadata(p).and_then(|m| m.modified()).ok()?;
        for sub in [p.join("objects"), p.join("objects/pack")] {
            if let Ok(m) = std::fs::metadata(&sub).and_then(|m| m.modified()) {
                t = t.max(m);
            }
            for e in std::fs::read_dir(&sub).into_iter().flatten().flatten() {
                if let Ok(m) = e.metadata().and_then(|m| m.modified()) {
                    t = t.max(m);
                }
            }
        }
        Some(t)
    };
    for e in dir.flatten() {
        let p = e.path();
        if newest(&p).and_then(|t| t.elapsed().ok()).is_some_and(|a| a > STAGING_MAX_AGE) {
            std::fs::remove_dir_all(&p).ok();
        }
    }
}

/// Marker recording that the pack stored under `key` is in the cache.
fn marker(cfg: &Cfg, repo: &str, key: &str) -> PathBuf {
    cfg.data.join(repo).join("keys").join(key.replace('/', "_"))
}

/// Index a pack read from `reader` into the repository's cache directory.
fn index_into(cfg: &Cfg, repo: &str, reader: &mut dyn std::io::BufRead) -> Res<gix_pack::bundle::write::Outcome> {
    index_in(&objects_dir(cfg, repo).join("pack"), reader)
}

/// Index a pack into `pack_dir` (written as `pack-<checksum>.{pack,idx}`).
fn index_in(pack_dir: &Path, reader: &mut dyn std::io::BufRead) -> Res<gix_pack::bundle::write::Outcome> {
    let pack_dir = pack_dir.to_path_buf();
    std::fs::create_dir_all(&pack_dir)?;
    let outcome = gix_pack::Bundle::write_to_directory(
        reader,
        Some(&pack_dir),
        &mut gix::progress::Discard,
        &AtomicBool::new(false),
        None::<gix::objs::find::Never>,
        gix::hash::Kind::Sha1,
        gix_pack::bundle::write::Options { thread_limit: Some(flight::threads()), ..Default::default() },
    )?;
    if let Some(keep) = &outcome.keep_path {
        std::fs::remove_file(keep).ok();
    }
    Ok(outcome)
}

/// Download the pack stored under `key` from the gateway and index it into the cache, as it
/// arrives: the indexer's file is the only copy (a failed download leaves none).
///
/// Indexing holds memory by the pack's objects, so it waits for the builds' gate (flight.rs) with
/// their count, read from the pack's header as the stream begins: forty fills at once were part of
/// what OOM-killed the container (program #372). The stream stays open while it waits, at most
/// `until`. (A ranged get of the header first cost a round trip a fill: 100 ms each in the tests.)
fn fetch_and_index(cfg: &Cfg, repo: &str, key: &str, until: std::time::Instant, room: &Room) -> Res<gix_pack::bundle::write::Outcome> {
    let resp = internal_get(cfg, &format!("{}/internal/packs/{}", cfg.gateway, key), key).call()?;
    // Its length, where the answer says it (a whole get does), claimed before any of it is written.
    // Unknown (chunked): claimed as nothing, so room is still made before the first byte lands.
    let len = resp.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).unwrap_or(0);
    room.claim(key, len)?;
    /// The body, its bytes told to a flight's fill as they're read (flight.rs `Filling`).
    struct Told<R>(R, Option<Arc<flight::Filling>>);
    impl<R: Read> Read for Told<R> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = self.0.read(buf)?;
            if let Some(f) = &self.1 {
                f.fetched(n as u64);
            }
            Ok(n)
        }
    }
    let mut body = BufReader::with_capacity(1 << 20, Told(resp.into_body().into_reader(), flight::filling()));
    let objects = body.fill_buf()?.get(8..12).and_then(|n| n.try_into().ok()).map_or(0, |n| u64::from(u32::from_be_bytes(n)));
    let permit = flight::builds().admit(flight::index_weight(objects), until.saturating_duration_since(std::time::Instant::now()))?;
    let o = index_into(cfg, repo, &mut body);
    eprintln!("fill {repo} {key}: indexed ({permit:?}); {}", flight::line());
    o
}

/// The ranges of a pack fetched at once, and the most bytes each asks for (`fetch_stored`).
const FILL_PARTS: usize = 4;
/// 16 MiB; a test makes it small, so that its pack is many ranges.
static FILL_PART: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(16 << 20);

/// Most ranges streamed into the cache at once, by every fill of the process together: each holds
/// a 1 MiB buffer (never its whole range) and a connection to the gateway, so a wave of cold
/// requests across repositories holds at most this many of each, whatever the packs and keys.
const FILL_STREAMS: usize = 16;

/// A place among FILL_STREAMS, held while one range streams.
struct FillStream;

fn fill_streams() -> &'static (Mutex<usize>, std::sync::Condvar) {
    static S: std::sync::OnceLock<(Mutex<usize>, std::sync::Condvar)> = std::sync::OnceLock::new();
    S.get_or_init(|| (Mutex::new(0), std::sync::Condvar::new()))
}

/// One of the process's FILL_STREAMS, waited for until `until` (the request's fill deadline), else
/// busy: a fill holds its key's lock while it waits, and everyone behind that lock waits on it.
fn fill_stream(until: std::time::Instant) -> Res<FillStream> {
    let (n, freed) = fill_streams();
    let started = std::time::Instant::now();
    let mut n = n.lock().unwrap_or_else(|e| e.into_inner());
    while *n >= FILL_STREAMS {
        let left = until.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return Err(Box::new(flight::Busy("fill streams", started.elapsed())));
        }
        n = freed.wait_timeout(n, left).unwrap_or_else(|e| e.into_inner()).0;
    }
    *n += 1;
    Ok(FillStream)
}

impl Drop for FillStream {
    fn drop(&mut self) {
        let (n, freed) = fill_streams();
        *n.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        freed.notify_one();
    }
}

/// Take the pack under `key` into the cache with the index stored beside it in R2 (`<id>.idx`,
/// ranged.rs `store_index`): both are plain downloads, the pack in FILL_PART ranges FILL_PARTS at
/// once (and FILL_STREAMS in the process), each streamed to its place in the file through a 1 MiB
/// buffer, and nothing is indexed here. Re-indexing every object of every pack, on all cores, was
/// most of a cold fill's work and its memory. None: R2 has no index for it.
///
/// What's checked: the index's own checksum, the pack's length against every range's, and the
/// pack's header (its object count) and trailer (its checksum) against the index. A range cut short
/// fails the fill.
fn fetch_stored(cfg: &Cfg, repo: &str, key: &str, until: std::time::Instant, room: &Room) -> Res<Option<gix_pack::bundle::write::Outcome>> {
    use std::os::unix::fs::FileExt;
    let Some(idx_key) = ranged::index_key(key) else { return Ok(None) };
    let pack_dir = objects_dir(cfg, repo).join("pack");
    std::fs::create_dir_all(&pack_dir)?;
    let tmp = |ext: &str| RemoveOnDrop(pack_dir.join(format!("tmp-fill-{}.{ext}", unique_id())));
    let (tmp_pack, tmp_idx) = (tmp("pack"), tmp("idx"));
    // One range, at `start`, written where it goes → the pack's length, from its content-range.
    let file = std::fs::File::options().read(true).write(true).create_new(true).open(&tmp_pack.0)?;
    let size = FILL_PART.load(std::sync::atomic::Ordering::Relaxed);
    // A flight's fill hears each range's bytes as they land (flight.rs `Filling`).
    let shown = flight::filling();
    let part = |start: u64| -> Res<u64> {
        let _stream = fill_stream(until)?;
        let end = start + size;
        let get = || internal_get(cfg, &format!("{}/internal/packs/{key}", cfg.gateway), key).header("range", format!("bytes={start}-{}", end - 1)).call();
        let resp = match get() {
            Err(ureq::Error::StatusCode(s)) if s < 500 => return Err(ureq::Error::StatusCode(s).into()),
            Err(_) => get()?,
            Ok(r) => r,
        };
        // `bytes <first>-<last>/<length>`: exactly the range asked for (cut at the pack's end), or its
        // bytes would land at the wrong offset with every later check still passing.
        let range = resp.headers().get("content-range").and_then(|v| v.to_str().ok()).ok_or("a ranged get without a content-range")?.to_owned();
        let parsed = range.strip_prefix("bytes ").and_then(|r| r.split_once('/')).and_then(|(r, l)| {
            let (a, b) = r.split_once('-')?;
            Some((a.parse::<u64>().ok()?, b.parse::<u64>().ok()?, l.parse::<u64>().ok()?))
        });
        let len = match parsed {
            Some((a, b, len)) if a == start && end.min(len).checked_sub(1) == Some(b) => len,
            _ => return Err(format!("{key}: content-range {range}, asked for {start}-{}", end - 1).into()),
        };
        let want = end.min(len) - start;
        let (mut reader, mut at, mut buf) = (resp.into_body().into_reader(), start, vec![0u8; 1 << 20]);
        while at < start + want {
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            let n = n.min(usize::try_from(start + want - at)?);
            file.write_all_at(&buf[..n], at)?;
            at += n as u64;
            if let Some(f) = &shown {
                f.fetched(n as u64);
            }
        }
        if at != start + want {
            return Err(format!("{key}: {} of {want} bytes at {start}", at - start).into());
        }
        Ok(len)
    };
    // The index and the pack's first range at once: each is a round trip to R2 through the egress
    // (about 0.25 s live), and for the small packs most repositories list most of (an API commit's,
    // a push's) those two are the whole fill. One after the other, r24's 31 packs took 16 s summed
    // (githost.ai, 2026-12-17 00:12). The index decides the rest; the range is only bytes.
    let get_index = || -> Res<Option<gix_pack::index::File>> {
        let resp = match internal_get(cfg, &format!("{}/internal/packs/{idx_key}", cfg.gateway), &idx_key).call() {
            Ok(r) => r,
            Err(ureq::Error::StatusCode(404)) => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        std::io::copy(&mut resp.into_body().into_reader(), &mut std::fs::File::create(&tmp_idx.0)?)?;
        let idx = gix_pack::index::File::at(&tmp_idx.0, gix::hash::Kind::Sha1)?;
        idx.verify_checksum(&mut gix::progress::Discard, &AtomicBool::new(false)).map_err(|e| format!("index {idx_key}: {e}"))?;
        Ok(Some(idx))
    };
    let (idx, first) = std::thread::scope(|s| {
        let first = s.spawn(|| part(0));
        (get_index(), first.join().unwrap_or_else(|p| std::panic::resume_unwind(p)))
    });
    // No index stored: the caller indexes the pack as it fetches it whole (the range is dropped).
    let Some(idx) = idx? else { return Ok(None) };
    let data_hash = idx.pack_checksum().to_owned();
    let len = first?;
    room.claim(key, len)?;
    let rest: Vec<u64> = (1..len.div_ceil(size)).map(|i| i * size).collect();
    for r in ranged::each(&rest.iter().collect::<Vec<_>>(), FILL_PARTS, |s| part(*s)) {
        r?;
    }
    let mut head = [0u8; 12];
    let mut tail = [0u8; 20];
    file.read_exact_at(&mut head, 0)?;
    file.read_exact_at(&mut tail, len.checked_sub(20).ok_or("a pack shorter than its checksum")?)?;
    let objects = u32::from_be_bytes(head[8..12].try_into()?);
    if &head[..4] != b"PACK" || objects != idx.num_objects() || tail != data_hash.as_slice() {
        return Err(format!("{key}: the pack doesn't match its stored index ({objects} objects against {})", idx.num_objects()).into());
    }
    drop(file);
    let name = data_hash.to_string();
    let (data_path, index_path) = (pack_dir.join(format!("pack-{name}.pack")), pack_dir.join(format!("pack-{name}.idx")));
    let o = gix_pack::bundle::write::Outcome {
        index: gix_pack::index::write::Outcome { index_version: gix_pack::index::Version::V2, index_hash: idx.index_checksum().to_owned(), data_hash, num_objects: idx.num_objects() },
        pack_version: gix_pack::data::Version::V2,
        object_hash: gix::hash::Kind::Sha1,
        index_path: Some(index_path.clone()),
        data_path: Some(data_path.clone()),
        keep_path: None,
    };
    // Its bytes came in ranges and only their ends were checked: marked until a job that writes
    // from it reads them through (`verify_filled`).
    std::fs::write(unverified(&pack_dir, &name), b"")?;
    // The data first, as everywhere: no reader sees an index without it.
    let _files = pack_files();
    std::fs::rename(&tmp_pack.0, &data_path)?;
    std::fs::rename(&tmp_idx.0, &index_path)?;
    Ok(Some(o))
}

/// The mark of a pack `fetch_stored` filled whose bytes no checksum has read through yet.
fn unverified(pack_dir: &Path, name: &str) -> PathBuf {
    pack_dir.join(format!("pack-{name}.unverified"))
}

/// Read the listed packs `fetch_stored` filled through their checksums, those not yet read, before a
/// job writes from them to R2. A repack, a rewrite and a cover copy stored entries as they are, and a
/// repack's sources are then collected: a range that came in wrong would be history lost for good.
/// A clone needs none of this: git's index-pack refuses a bad object, and the clone fails loudly. A
/// pack that fails is dropped from the cache (its next fill fetches it again), and so is the job.
pub(crate) fn verify_filled(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<()> {
    let pack_dir = objects_dir(cfg, repo).join("pack");
    for k in keys {
        let Ok(name) = std::fs::read_to_string(marker(cfg, repo, k)).map(|n| n.trim().to_owned()) else { continue };
        let mark = unverified(&pack_dir, &name);
        if !mark.exists() {
            continue;
        }
        let lock = fill_lock(cfg, repo, &format!("verify/{name}"));
        let _g = lock.lock().unwrap_or_else(|e| e.into_inner());
        if !mark.exists() {
            continue;
        }
        let t = std::time::Instant::now();
        let pack = gix_pack::data::File::at(pack_dir.join(format!("pack-{name}.pack")), gix::hash::Kind::Sha1)?;
        match pack.verify_checksum(&mut gix::progress::Discard, &AtomicBool::new(false)) {
            Ok(_) => {
                std::fs::remove_file(&mark)?;
                timing!("verify {repo}: {k} read through in {:?}", t.elapsed());
            }
            Err(e) => {
                eprintln!("verify {repo}: {k} (pack-{name}) failed its checksum: {e}; dropped from the cache");
                if unmark(cfg, repo, &marker(cfg, repo, k), &name) {
                    retire_pack(cfg, repo, &name);
                }
                std::fs::remove_file(&mark).ok();
                return Err(format!("{k}: the cached pack failed its checksum ({e}); fetched again next time").into());
            }
        }
    }
    Ok(())
}

/// Most bytes one request to the gateway carries (a single put, or one multipart part). Must
/// match the gateway's packstore PART.
const PART: usize = 64 << 20;

/// The part an `Upload` sends: 16 MiB. Each clone or archive the engine serves holds one in
/// memory while it streams, so this is what concurrent clones add per clone (64 MiB parts made ten
/// clones 640 MiB on basic's 1 GiB). R2 parts are 5 MiB at least and 10,000 at most, so 16 MiB
/// parts still take an object of 160 GB; at most PART, the gateway's per-request body.
const UPLOAD_PART: usize = 16 << 20;
const _: () = assert!(UPLOAD_PART <= PART && UPLOAD_PART >= 5 << 20);

/// Store a pack file in R2 as one object, `packs/<key>`, through the gateway: a single put if
/// it fits in one request, otherwise a multipart upload this loop drives, one part per request.
pub(crate) fn upload(cfg: &Cfg, key: &str, path: &Path) -> Res<()> {
    upload_to(cfg, &format!("{}/internal/packs/{}", cfg.gateway, key), key, path)
}

/// Store a file as one R2 object through the internal route at `base` (the same single put or
/// multipart protocol for every object kind).
pub(crate) fn upload_to(cfg: &Cfg, base: &str, key: &str, path: &Path) -> Res<()> {
    // A file already on disk goes up in the largest parts (PART): fewer requests, and a file upload
    // (a push stored, a repack) isn't what runs many at once.
    let mut up = Upload::with_part(cfg, base, key, PART);
    std::io::copy(&mut std::fs::File::open(path)?, &mut up)?;
    up.finish()?;
    Ok(())
}

/// An R2 object written as it is produced, through the internal route at `base`: bytes collect
/// in memory up to one part (`UPLOAD_PART`); the first full part starts a multipart upload, and each
/// later one is sent as it fills. What fits in one part is a single put at `finish`. So nothing
/// is written to disk, and memory holds one part at most. Dropped unfinished, it aborts a
/// multipart upload it started.
pub(crate) struct Upload<'a> {
    cfg: &'a Cfg,
    base: String,
    key: String,
    part: usize,
    buf: Vec<u8>,
    up: Option<String>,
    parts: Vec<serde_json::Value>,
    bytes: u64,
    done: bool,
    /// The object's own grant (`x-githost-grant`), for a key the egress opens one key at a time (a
    /// CI run's logs ZIP: logzip.rs); None for packs and archives, which the token alone opens.
    grant: Option<String>,
}

impl<'a> Upload<'a> {
    pub(crate) fn new(cfg: &'a Cfg, base: &str, key: &str) -> Self {
        Self::with_part(cfg, base, key, UPLOAD_PART)
    }

    fn with_part(cfg: &'a Cfg, base: &str, key: &str, part: usize) -> Self {
        Upload { cfg, base: base.to_owned(), key: key.to_owned(), part, buf: Vec::new(), up: None, parts: Vec::new(), bytes: 0, done: false, grant: None }
    }

    /// The same upload, each of its requests carrying `grant` for its key.
    pub(crate) fn with_grant(mut self, grant: &str) -> Self {
        self.grant = Some(grant.to_owned());
        self
    }

    /// `r` with this upload's credentials: the call's egress token, and the key's grant if any.
    fn authed<B>(&self, r: ureq::RequestBuilder<B>) -> ureq::RequestBuilder<B> {
        let r = r.header("x-githost-egress", &self.cfg.egress);
        match &self.grant {
            Some(g) => r.header("x-githost-grant", g),
            None => r,
        }
    }

    /// Send the buffer as the next part, starting the multipart upload first if need be.
    fn send_part(&mut self) -> Res<()> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Started {
            upload_id: String,
        }
        let up = match &self.up {
            Some(up) => up.clone(),
            None => {
                let started: Started = serde_json::from_str(
                    &self
                        .authed(gateway_http().post(format!("{}/uploads", self.base)))
                        .send_empty()?
                        .body_mut()
                        .read_to_string()?,
                )?;
                let up = format!("{}/uploads/{}", self.base, started.upload_id);
                self.up = Some(up.clone());
                up
            }
        };
        let n = self.parts.len() + 1;
        let tp = std::time::Instant::now();
        let part: serde_json::Value = serde_json::from_str(
            &self
                .authed(gateway_http().put(format!("{up}/{n}")))
                .send(&self.buf[..])?
                .body_mut()
                .read_to_string()?,
        )?;
        timing!("upload {}: part {n} ({} bytes) in {:?}", self.key, self.buf.len(), tp.elapsed());
        self.parts.push(part);
        self.buf.clear();
        Ok(())
    }

    /// Store what was written: the single put, or the last part and the multipart completion.
    /// → bytes stored.
    pub(crate) fn finish(mut self) -> Res<u64> {
        match self.up.clone() {
            None => {
                self.authed(gateway_http().put(&self.base)).send(&self.buf[..])?;
            }
            Some(up) => {
                if !self.buf.is_empty() {
                    self.send_part()?;
                }
                let tc = std::time::Instant::now();
                let _done = RunOnDrop(move || timing!("upload: complete in {:?}", tc.elapsed()));
                self.authed(gateway_http().post(format!("{up}/complete")))
                    .header("content-type", "application/json")
                    .send(&serde_json::to_vec(&self.parts)?[..])?;
            }
        }
        self.done = true;
        Ok(self.bytes)
    }
}

impl Write for Upload<'_> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.buf.len() == self.part {
            self.send_part().map_err(|e| std::io::Error::other(e.to_string()))?;
        }
        let n = data.len().min(self.part - self.buf.len());
        self.buf.extend_from_slice(&data[..n]);
        self.bytes += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Drop for Upload<'_> {
    fn drop(&mut self) {
        if !self.done && let Some(up) = &self.up {
            self.authed(gateway_http().delete(up)).call().ok();
        }
    }
}

struct RunOnDrop<F: FnMut()>(F);
impl<F: FnMut()> Drop for RunOnDrop<F> {
    fn drop(&mut self) {
        (self.0)()
    }
}

pub(crate) struct RemoveOnDrop(pub(crate) PathBuf);
impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        std::fs::remove_file(&self.0).ok();
    }
}

///
/// False, and no marker, when its files are gone: a pack is deleted by name, so dropping an earlier
/// copy of the same pack can take the files just written, until a marker names them. `pack_files`
/// is held here and by every delete, so one sees the other's work whole.
fn record(cfg: &Cfg, repo: &str, key: &str, o: &gix_pack::bundle::write::Outcome) -> Res<bool> {
    let m = marker(cfg, repo, key);
    std::fs::create_dir_all(m.parent().unwrap())?;
    let _files = pack_files();
    write_marker(cfg, repo, &m, &o.index.data_hash.to_string())?;
    if cached(cfg, repo, key) {
        return Ok(true);
    }
    std::fs::remove_file(&m).ok();
    Ok(false)
}

/// Write marker `m`, naming pack `name`, at once: a reader never finds it there and empty.
pub(crate) fn write_marker(cfg: &Cfg, repo: &str, m: &Path, name: &str) -> Res<()> {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let tmp = RemoveOnDrop(cfg.data.join(repo).join(format!("marker-{}-{}.tmp", std::process::id(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed))));
    std::fs::write(&tmp.0, name).at(&tmp.0)?;
    std::fs::rename(&tmp.0, m).at(m)?;
    Ok(())
}

/// Held while markers and the pack files they name are made to agree. Taken after a fill lock and
/// before `in_use`, never the other way.
pub(crate) fn pack_files() -> std::sync::MutexGuard<'static, ()> {
    static L: Mutex<()> = Mutex::new(());
    L.lock().unwrap_or_else(|e| e.into_inner())
}

/// Requests using each repository's packs, and retired pack files waiting for them. gix lists a
/// repository's packs when a request opens it but maps a pack's data only when it first reads
/// from it, so a pack deleted under a request (a repack's merged packs, a rewrite's replaced
/// ones) failed that request with "No such file or directory". Deletion waits instead, but only
/// for the requests that began before the retire: retiring hides a pack's index at once, so a
/// request that begins later never lists the pack, and a repository that is never idle still
/// drains its retired packs as the requests that could have seen them end.
#[derive(Default)]
struct InUse {
    /// The sequence number the next request gets.
    next: u64,
    /// Requests in progress, by sequence number.
    live: std::collections::BTreeSet<u64>,
    /// Retired packs, each with the sequence number of the first request that can't have seen it.
    doomed: Vec<(u64, Retired)>,
    /// Markers removed (a key's file name in `keys/`, and the pack it named), kept the same way:
    /// a request reads its listed keys' markers when it needs their indexes, after it began.
    unmarked: Vec<(u64, String, String)>,
}

/// A retired pack's files: its hidden index and its data, under the pack's name.
struct Retired {
    name: String,
    idx: PathBuf,
    pack: PathBuf,
}

fn in_use() -> &'static Mutex<HashMap<PathBuf, InUse>> {
    static M: std::sync::OnceLock<Mutex<HashMap<PathBuf, InUse>>> = std::sync::OnceLock::new();
    M.get_or_init(Mutex::default)
}

/// A request's use of a repository's packs (`ensure_packs`), from before it fills them until it
/// ends. Nested uses (a code read's retry, a helper thread) are requests of their own.
#[must_use]
pub(crate) struct Using {
    dir: PathBuf,
    seq: u64,
}

impl Using {
    pub(crate) fn new(cfg: &Cfg, repo: &str) -> Using {
        let dir = cfg.data.join(repo);
        let mut m = in_use().lock().unwrap_or_else(|e| e.into_inner());
        // Under the lock eviction takes: a directory it moved aside isn't touched back into being.
        evict::touch(&dir);
        let u = m.entry(dir.clone()).or_default();
        let seq = u.next;
        u.next += 1;
        u.live.insert(seq);
        // The repository's first use in this process: what an earlier process left behind goes,
        // under the lock, so no request here retires or lists a pack meanwhile.
        if first_use(&dir) {
            sweep_leftovers(&dir, u);
        }
        Using { dir, seq }
    }
}

/// Whether this is the first time this process uses the repository at `dir`.
fn first_use(dir: &Path) -> bool {
    static SEEN: std::sync::OnceLock<Mutex<HashSet<PathBuf>>> = std::sync::OnceLock::new();
    SEEN.get_or_init(Mutex::default).lock().unwrap_or_else(|e| e.into_inner()).insert(dir.to_owned())
}

/// How old a pack file no marker names must be before the sweep takes it: older than any pack
/// another process (or a writer here that holds no `Using`, such as a fork's adopt) can still be
/// writing and indexing before it records the pack's marker.
const LEFTOVER_MIN_AGE: std::time::Duration = std::time::Duration::from_secs(3600);

/// Delete what an earlier process left in the repository's pack cache (`dir`: the repository's):
/// a retired pack whose deletion waited for requests that the process didn't outlive (its hidden
/// `.idx.retired` and its data, unless a marker names it again), and a pack's files that no marker
/// names, an hour old or more (killed between indexing and `record`). Never a pack this process
/// has retired or unmarked and still waits on (`u`), nor one a marker names. One listing of the
/// pack and marker directories: nothing that grows with history. → bytes freed.
fn sweep_leftovers(dir: &Path, u: &InUse) -> u64 {
    let pack_dir = dir.join("objects").join("pack");
    let Ok(entries) = std::fs::read_dir(&pack_dir) else { return 0 };
    let mut held = held_names(dir);
    held.extend(u.doomed.iter().map(|(_, r)| r.name.clone()));
    held.extend(u.unmarked.iter().map(|(_, _, n)| n.clone()));
    let old = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a >= LEFTOVER_MIN_AGE);
    let mut freed = 0;
    let mut remove = |f: &Path| {
        let len = std::fs::metadata(f).map(|m| m.len()).unwrap_or(0);
        if std::fs::remove_file(f).is_ok() {
            freed += len;
        }
    };
    for e in entries.flatten() {
        let file = e.file_name().to_string_lossy().into_owned();
        let Some(rest) = file.strip_prefix("pack-") else { continue };
        let (name, retired) = if let Some(n) = rest.strip_suffix(".idx.retired") {
            (n, true)
        } else if let Some(n) = rest.strip_suffix(".pack").or_else(|| rest.strip_suffix(".idx")).or_else(|| rest.strip_suffix(".unverified")) {
            (n, false)
        } else {
            continue;
        };
        if held.contains(name) {
            continue;
        }
        let p = e.path();
        // A retired index from an earlier process: nothing here can be reading it. Otherwise the
        // file must be old enough that no writer is still on its way to marking it.
        if retired || old(&p) {
            remove(&p);
        }
    }
    if freed > 0 {
        eprintln!("sweep {}: {freed} bytes an earlier process left in the pack cache", dir.display());
    }
    freed
}

/// Delete what an earlier process left in `<data>/tmp` (a pack it was writing, a search segment's
/// scratch), an hour old or more. At startup, before any request: one listing.
fn sweep_tmp(data: &Path) {
    let Ok(entries) = std::fs::read_dir(data.join("tmp")) else { return };
    for e in entries.flatten() {
        let p = e.path();
        let old = std::fs::symlink_metadata(&p).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a >= LEFTOVER_MIN_AGE);
        if !old {
            continue;
        }
        if p.is_dir() {
            std::fs::remove_dir_all(&p).ok();
        } else {
            std::fs::remove_file(&p).ok();
        }
    }
}

impl Drop for Using {
    fn drop(&mut self) {
        let _files = pack_files();
        let due: Vec<Retired> = {
            let mut m = in_use().lock().unwrap_or_else(|e| e.into_inner());
            let Some(u) = m.get_mut(&self.dir) else { return };
            u.live.remove(&self.seq);
            // A retired pack is due once no request older than its retire is left.
            let oldest = u.live.first().copied().unwrap_or(u64::MAX);
            let (due, waiting): (Vec<_>, Vec<_>) = std::mem::take(&mut u.doomed).into_iter().partition(|(seq, _)| *seq <= oldest);
            u.doomed = waiting;
            u.unmarked.retain(|(seq, _, _)| *seq > oldest);
            let wanted: HashSet<String> = u.doomed.iter().map(|(_, r)| r.name.clone()).chain(u.unmarked.iter().map(|(_, _, n)| n.clone())).collect();
            if u.live.is_empty() && u.doomed.is_empty() && u.unmarked.is_empty() {
                m.remove(&self.dir);
            }
            // A pack dropped, fetched again and dropped again is here twice under one name: its files
            // wait for the later, which a request still running may have seen.
            due.into_iter().map(|(_, r)| r).filter(|r| !wanted.contains(&r.name)).collect()
        };
        delete_retired(&self.dir, due);
    }
}

/// The packs the repository's markers name (`dir`: the repository's): one listing.
fn held_names(dir: &Path) -> HashSet<String> {
    std::fs::read_dir(dir.join("keys"))
        .map(|d| d.flatten().filter_map(|e| std::fs::read_to_string(e.path()).ok().map(|n| n.trim().to_owned())).collect())
        .unwrap_or_default()
}

/// Delete retired packs' files, unless a marker names the pack again (two keys can hold one pack's
/// bytes, and one fetched again meanwhile stays): then its data stays, and so does an index, the
/// retired one put back where none is. `dir`: the repository's.
fn delete_retired(dir: &Path, retired: Vec<Retired>) -> u64 {
    if retired.is_empty() {
        return 0;
    }
    let held = held_names(dir);
    let mut freed = 0;
    let mut remove = |f: &Path| {
        let len = std::fs::metadata(f).map(|m| m.len()).unwrap_or(0);
        if std::fs::remove_file(f).is_ok() {
            freed += len;
        }
    };
    for r in retired {
        if !held.contains(&r.name) {
            remove(&r.idx);
            remove(&r.pack);
            continue;
        }
        let idx = r.pack.with_extension("idx");
        if r.idx != idx {
            if idx.exists() {
                remove(&r.idx);
            } else {
                std::fs::rename(&r.idx, &idx).ok();
            }
        }
    }
    freed
}

/// Retire pack `name` from the repository's cache: hide its index from requests that begin from
/// now on, and delete its files once the requests that began before have ended (now, if there are
/// none). A request that listed the pack and hasn't read its index yet finds it gone, which gix
/// tolerates: it looks again and finds the objects where they went. Returns the bytes freed now
/// (or to be freed).
pub(crate) fn retire_pack(cfg: &Cfg, repo: &str, name: &str) -> u64 {
    let dir = cfg.data.join(repo);
    let _files = pack_files();
    // Another key's marker names the same pack (identical bytes): it isn't retired, it's still in use.
    if held_names(&dir).contains(name) {
        return 0;
    }
    let pack_dir = objects_dir(cfg, repo).join("pack");
    let idx = pack_dir.join(format!("pack-{name}.idx"));
    let hidden = pack_dir.join(format!("pack-{name}.idx.retired"));
    let r = Retired { name: name.to_owned(), idx: if std::fs::rename(&idx, &hidden).is_ok() { hidden } else { idx }, pack: pack_dir.join(format!("pack-{name}.pack")) };
    let len = [&r.idx, &r.pack].iter().map(|f| std::fs::metadata(f).map_or(0, |m| m.len())).sum();
    let mut m = in_use().lock().unwrap_or_else(|e| e.into_inner());
    match m.get_mut(&dir) {
        Some(u) if !u.live.is_empty() => {
            let seq = u.next;
            u.doomed.push((seq, r));
            len
        }
        _ => {
            drop(m);
            delete_retired(&dir, vec![r])
        }
    }
}

/// Remove marker `m` (naming pack `name`), remembering it for the requests in progress, which
/// may still read it (`listed_index`). False when it was already gone.
pub(crate) fn unmark(cfg: &Cfg, repo: &str, m: &Path, name: &str) -> bool {
    let _files = pack_files();
    if std::fs::remove_file(m).is_err() {
        return false;
    }
    let mut map = in_use().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(u) = map.get_mut(&cfg.data.join(repo))
        && !u.live.is_empty() {
            let seq = u.next;
            u.unmarked.push((seq, m.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default(), name.to_owned()));
        }
    true
}

/// The name of a listed pack, for a request using the repository's packs (`listed_index`). The caller
/// holds `pack_files`.
fn listed_name(cfg: &Cfg, repo: &str, key: &str) -> Res<String> {
    let m = marker(cfg, repo, key);
    Ok(match std::fs::read_to_string(&m) {
        Ok(n) => n.trim().to_owned(),
        Err(e) => {
            let file = m.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
            let map = in_use().lock().unwrap_or_else(|e| e.into_inner());
            let found = map.get(&cfg.data.join(repo)).and_then(|u| u.unmarked.iter().rev().find(|(_, f, _)| *f == file).map(|(_, _, n)| n.clone()));
            found.ok_or(e).at(&m)?
        }
    })
}

/// A listed pack's name and index, for a request using the repository's packs: the key's
/// marker or, when a repack or rewrite removed it since the request began, the name it had; the
/// index where it was or, once retired, where retiring moved it (kept until the request ends).
pub(crate) fn listed_index(cfg: &Cfg, repo: &str, key: &str) -> Res<(String, gix_pack::index::File)> {
    let _files = pack_files();
    let name = listed_name(cfg, repo, key)?;
    let dir = objects_dir(cfg, repo).join("pack");
    let idx = dir.join(format!("pack-{name}.idx"));
    let at = if idx.exists() { idx } else { dir.join(format!("pack-{name}.idx.retired")) };
    let f = gix_pack::index::File::at(&at, gix::hash::Kind::Sha1).or_else(|e| {
        // Retired between the check and the open: it was renamed, not deleted.
        gix_pack::index::File::at(dir.join(format!("pack-{name}.idx.retired")), gix::hash::Kind::Sha1).map_err(|_| e)
    })?;
    Ok((name, f))
}

/// Make sure every accepted pack is in the cache: a pack this engine received and staged is
/// adopted (the live list naming it is how a push's acceptance reaches the engine); any other
/// is linked from a fork's owner or fetched from R2 (after a restart or cache loss). A key a
/// rewrite replaced (reclaim.rs `forget`) is skipped: only a request that read the list before
/// the swap names it, and its pushed-away objects must not come back into the cache, which serves
/// every pack on disk. Such a request may then miss an object the rewrite kept, and fails.
fn ensure_packs(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<Using> {
    ensure_packs_filled(cfg, repo, keys).map(|(using, _)| using)
}

/// `ensure_packs`, and what its fill fetched.
fn ensure_packs_filled(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<(Using, Filled)> {
    let (started, mut filled) = (std::time::Instant::now(), Filled::default());
    let using = ensure_packs_counted(cfg, repo, keys, &mut filled)?;
    // Logged whenever it costs something: a cold engine's fill was a silent minute before a push
    // read its body (githost.ai, 2026-12-15).
    if filled.fetched > 0 || filled.waited >= std::time::Duration::from_secs(1) {
        eprintln!("fill {repo}: {filled}, {:?} in all, {} live packs", started.elapsed(), keys.len());
    }
    Ok((using, filled))
}

/// Whether key `k`'s pack is in the cache: its marker, and the pack and index the marker names.
fn cached(cfg: &Cfg, repo: &str, k: &str) -> bool {
    let Ok(name) = std::fs::read_to_string(marker(cfg, repo, k)) else { return false };
    let pack_dir = objects_dir(cfg, repo).join("pack");
    let name = name.trim();
    pack_dir.join(format!("pack-{name}.idx")).exists() && pack_dir.join(format!("pack-{name}.pack")).exists()
}

/// What one ensure_packs did: time waiting on fill locks, and the packs it fetched from R2 (one
/// streamed get each), with their time. Repack and rewrite log it beside their own work.
#[derive(Default)]
pub(crate) struct Filled {
    pub(crate) waited: std::time::Duration,
    pub(crate) fetched: usize,
    /// Summed over the packs, which are fetched FILLS at once.
    pub(crate) fetching: std::time::Duration,
    /// Of those fetched, the ones R2 had no index for, indexed here.
    pub(crate) indexed: usize,
}

impl std::fmt::Display for Filled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "fill: {:?} waiting, {} packs fetched in {:?} summed ({} without a stored index)", self.waited, self.fetched, self.fetching, self.indexed)
    }
}

/// Take the listed packs this process already has into `repo`'s cache: those it received and staged,
/// and a fork's owner's. The caller holds the repository's packs in use.
fn adopt_local(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<()> {
    for k in keys.iter().filter(|k| !cached(cfg, repo, k)) {
        // Being filled whole: that fill marks it, and a push doesn't wait for it.
        let lock = fill_lock(cfg, repo, k);
        let Ok(_g) = lock.try_lock() else { continue };
        if cached(cfg, repo, k) || reclaim::tombstone(cfg, repo, k).exists() || marker(cfg, repo, k).exists() {
            continue;
        }
        if !(valid_key(k, repo) && adopt_staged(cfg, repo, k)?) {
            forks::link_from_owner(cfg, repo, k)?;
        }
    }
    Ok(())
}

/// The disk one fill may take: what the engine's disk holds, less the margin and the repository's
/// packs already cached, claimed as each pack's length becomes known (its first range). A fill that
/// can never fit is refused at its first claim past the limit, before its packs are downloaded:
/// a repository larger than the disk evicted every other repository, filled until ENOSPC and failed
/// minutes in (program cover-flight.md, "the disk ceiling"). Room is made (eviction) at the first
/// claim that fits, so a single pack too large for the disk evicts nothing.
pub(crate) struct Room<'a> {
    cfg: &'a Cfg,
    repo: &'a str,
    /// None: the disk's size can't be read, and nothing is refused.
    limit: Option<u64>,
    /// Each pack's length by key: a pack fetched again (its fill's retry) is claimed once.
    claimed: Mutex<HashMap<String, u64>>,
    made: std::sync::Once,
}

impl<'a> Room<'a> {
    fn new(cfg: &'a Cfg, repo: &'a str) -> Room<'a> {
        let disk = flight::disk_bytes(&cfg.data);
        let held = flight::pack_bytes(&objects_dir(cfg, repo).join("pack"));
        let limit = (disk > 0).then(|| disk.saturating_sub(flight::disk_margin()).saturating_sub(held));
        Room { cfg, repo, limit, claimed: Mutex::default(), made: std::sync::Once::new() }
    }

    /// The pack under `key`, of `bytes`, is coming: refused when the fill can't fit on the disk
    /// whatever leaves it.
    fn claim(&self, key: &str, bytes: u64) -> Res<()> {
        let claimed: u64 = {
            let mut c = self.claimed.lock().unwrap_or_else(|e| e.into_inner());
            c.insert(key.to_owned(), bytes);
            c.values().sum()
        };
        if let Some(limit) = self.limit
            && claimed > limit
        {
            return Err(format!("githost: {} needs more than {claimed} bytes on this engine's disk, which holds at most {limit} for it; it can be cloned only from a ready cover, and none is ready now", self.repo).into());
        }
        self.made.call_once(|| {
            evict::make_room(self.cfg, self.repo);
        });
        Ok(())
    }
}

pub(crate) fn ensure_packs_counted(cfg: &Cfg, repo: &str, keys: &[String], filled: &mut Filled) -> Res<Using> {
    let using = Using::new(cfg, repo);
    if keys.iter().all(|k| cached(cfg, repo, k)) {
        return Ok(using);
    }
    // The keys a few at a time (FILLS), each under its own fill lock: one after another, a cold
    // engine's fill of githost/program was its packs' downloads end to end.
    let missing: Vec<&String> = keys.iter().filter(|k| !cached(cfg, repo, k) && !reclaim::tombstone(cfg, repo, k).exists()).collect();
    let room = Room::new(cfg, repo);
    // One deadline for the whole fill, the gate's cap (flight.rs): waiting on another request's
    // fill of a key counts against it as much as waiting for the gate, so a third request on one
    // cold key is answered busy in time, not after two others' caps.
    let until = std::time::Instant::now() + cfg.wait;
    // A flight's fill says how far it is to the flight's followers (flight.rs `Filling`).
    let shown = flight::filling();
    if let Some(f) = &shown {
        f.of(missing.len());
    }
    let one_filled = |k: &String| -> Res<Filled> {
        // On this pack's thread too: its fetch adds its bytes as they arrive.
        let _shown = shown.as_ref().map(flight::Preparing::set);
        let one = fill_one(cfg, repo, k, until, &room)?;
        if let Some(f) = &shown {
            f.filled();
        }
        Ok(one)
    };
    for one in ranged::each(&missing, FILLS, one_filled) {
        let one = one?;
        filled.waited += one.waited;
        filled.fetched += one.fetched;
        filled.fetching += one.fetching;
        filled.indexed += one.indexed;
    }
    Ok(using)
}

/// Packs filled at once (`ensure_packs_counted`); each in FILL_PARTS ranges at once (`fetch_stored`).
/// FILL_STREAMS bounds the ranges in flight across the process whatever this is, so it's set by the
/// small packs, which are a round trip or two each and most of a repository's list: at 4, r24's 31
/// cold packs went in 8 waves, 10 s (githost.ai, 2026-12-17 00:12).
const FILLS: usize = 16;

/// Fill key `k` into the cache, under its fill lock, by `until` (else busy) → what it cost, as a
/// `Filled` of its own.
fn fill_one(cfg: &Cfg, repo: &str, k: &str, until: std::time::Instant, room: &Room) -> Res<Filled> {
    let mut filled = Filled::default();
    {
        let lock = fill_lock(cfg, repo, k);
        let wait = std::time::Instant::now();
        // std's Mutex has no timed lock: tried again after a pause that grows from 1 ms to 50 ms, so
        // a short fill is waited on about as closely as a blocking lock would.
        let mut pause = std::time::Duration::from_millis(1);
        let _g = loop {
            match lock.try_lock() {
                Ok(g) => break g,
                Err(std::sync::TryLockError::Poisoned(e)) => break e.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) if std::time::Instant::now() >= until => {
                    return Err(Box::new(flight::Busy("fills", wait.elapsed())));
                }
                Err(std::sync::TryLockError::WouldBlock) => {
                    thread::sleep(pause);
                    pause = (pause * 2).min(std::time::Duration::from_millis(50));
                }
            }
        };
        filled.waited += wait.elapsed();
        if cached(cfg, repo, k) || reclaim::tombstone(cfg, repo, k).exists() {
            return Ok(filled);
        }
        // A marker whose files are gone names nothing: filled again, as if it weren't there, so a
        // key never stays unreadable (the marker is the only thing that would keep it from a fill).
        let m = marker(cfg, repo, k);
        if let Ok(n) = std::fs::read_to_string(&m) {
            eprintln!("cache {repo}: {k} named pack-{} whose files are gone: filled again", n.trim());
            // Through unmark: a request that listed the key reads the name it had, not a bare
            // "No such file or directory" for the marker.
            unmark(cfg, repo, &m, n.trim());
        }
        if valid_key(k, repo) && adopt_staged(cfg, repo, k)? {
            return Ok(filled);
        }
        if !forks::link_from_owner(cfg, repo, k)? {
            let at = std::time::Instant::now();
            let mut tries = 0;
            loop {
                // The index stored beside the pack, else (a pack stored before indexes were) the
                // pack indexed here as it arrives.
                let o = match fetch_stored(cfg, repo, k, until, room)? {
                    Some(o) => o,
                    None => {
                        // Logged: which repositories still need their indexes backfilled.
                        eprintln!("fill {repo}: {k} has no stored index: indexed as it arrives");
                        filled.indexed += 1;
                        let o = fetch_and_index(cfg, repo, k, until, room)?;
                        // Healed as it's filled: the index just made is stored beside the pack, so the
                        // next cold fill reads it. Only the repository's own packs: a fork's base's
                        // aren't this engine's to write. Best effort, as store_index is.
                        if k.starts_with(&format!("{repo}/"))
                            && cfg.may_store()
                            && let Some(idx) = &o.index_path
                            && let Err(e) = ranged::store_index(cfg, k, idx)
                        {
                            eprintln!("fill {repo}: index of {k} not stored: {e}");
                        }
                        o
                    }
                };
                if record(cfg, repo, k, &o)? {
                    break;
                }
                tries += 1;
                if tries == 3 {
                    return Err(format!("{k} was dropped from the cache each time it was fetched").into());
                }
            }
            filled.fetched += 1;
            filled.fetching += at.elapsed();
        }
        // A forget that ran while this filled (reclaim.rs) found the key's lock held and left its
        // copy to this fill: the tombstone it wrote first is seen here, and the copy goes.
        if reclaim::tombstone(cfg, repo, k).exists() {
            let m = marker(cfg, repo, k);
            if let Some(n) = std::fs::read_to_string(&m).ok().map(|n| n.trim().to_owned())
                && unmark(cfg, repo, &m, &n)
            {
                retire_pack(cfg, repo, &n);
            }
        }
    }
    Ok(filled)
}

#[derive(Default)]
struct ReceiveReq {
    /// The request body's declared length, if any (the pack's length follows from it).
    body_len: Option<u64>,
    /// Bytes of the body already read as the command list (`x-githost-parse`).
    skip_parsed: u64,
    /// Key to store the pushed pack under in R2.
    key: String,
    /// Bytes of the body before the pack (the command list, parsed by the gateway).
    skip: u64,
    /// Keys of the packs accepted before this one.
    packs: Vec<String>,
    /// New ref values to check (excluding deletions).
    tips: Vec<String>,
    /// Updates (ref, old, new): checked for force pushes and merges (branch protection).
    protect: Vec<(String, String, String)>,
    /// Refs whose changed paths are wanted (overlap.rs), with what each is compared against.
    paths: Vec<overlap::Want>,
    /// The repository's object count before this push, and the most this engine's class holds
    /// (`x-githost-objects`, `x-githost-max-objects`; gateway engine-size.ts). None: no limit.
    objects: u64,
    max_objects: Option<u64>,
    /// Push hooks (pushhooks.rs): the repository's matchers, when it has any, and the refs whose
    /// change lists they want.
    hooks: Option<(pushhooks::Spec, Vec<pushhooks::Want>)>,
    /// Path grants (pathgrant.rs): a path-limited writer's scopes, and the branches to check.
    grant: Option<(pathgrant::Spec, Vec<pathgrant::Want>)>,
    /// The default branch's update in this push (name, old, new; None: zero), for `.githost/`.
    default_update: Option<(String, Option<ObjectId>, Option<ObjectId>)>,
    /// The push's commands as (ref, new), in the client's order, for `carried_by` (carry.rs).
    updates: Vec<(String, String)>,
    /// FramedHead's `tokens_allow` and `tokens_report`: bypassed tokens, and push protection turned off.
    tokens_allow: Vec<String>,
    tokens_report: bool,
    /// The pack is already in R2 at `key` (`x-githost-stored: 1`, program push-via-r2.md): read from
    /// there, never uploaded, never deleted here (the Repo marks a pack no ref took as garbage), and
    /// the same answer however often it's asked, so a call cut short is retried from R2.
    stored: bool,
}

/// Whether a receive stored a pack, for its done line, and if so whether a clone can stream it
/// beside others: its duplicates (objects earlier packs hold; never streamed, since git's strict
/// index-pack refuses an object twice) and its cut (cut.rs; none, it's left to the engine's fetches).
fn stored_said(r: &ReceiveRes) -> String {
    if !r.stored {
        return "no pack stored".into();
    }
    match (&r.cut, r.duplicates) {
        (Some(c), _) => format!("a pack stored, cut on {} heads {} bottoms", c.heads.len(), c.bottom.len()),
        (None, 0) => "a pack stored, no cut".into(),
        (None, d) => format!("a pack stored, {d} duplicates, no cut"),
    }
}

/// Most refs a receive's done line names; past it, how many more.
const REFS_SAID: usize = 8;

/// Most characters of one ref name the done line keeps (rev-auth): a hostile name can't bloat the log.
const REF_SAID_CHARS: usize = 100;

/// A push's refs as its done line names them: `refs/heads/main, refs/tags/v1` and "+N more" past
/// REFS_SAID, or "none" for a push that names none. A name past REF_SAID_CHARS ends in "…".
fn refs_said(commands: &[githost_wire::Command]) -> String {
    if commands.is_empty() {
        return "none".to_owned();
    }
    let name = |n: &str| match n.char_indices().nth(REF_SAID_CHARS) {
        Some((cut, _)) => format!("{}…", &n[..cut]),
        None => n.to_owned(),
    };
    let mut said = commands.iter().take(REFS_SAID).map(|c| name(&c.name)).collect::<Vec<_>>().join(", ");
    if commands.len() > REFS_SAID {
        said.push_str(&format!(" +{} more", commands.len() - REFS_SAID));
    }
    said
}

#[derive(Serialize, Default)]
struct ReceiveRes {
    error: Option<String>,
    /// Whether a pack was stored (pushes of deletions or known objects carry none).
    stored: bool,
    objects: u32,
    bytes: u64,
    /// Objects of the new pack that earlier packs already hold. Packs with none can be streamed
    /// back to back as one clone pack without duplicate entries.
    duplicates: u32,
    /// Per tip: object kind and, for tags, the peeled target.
    tips: Vec<TipInfo>,
    /// The listed packs the checks found a referenced object or a tip in: the gateway refuses
    /// the push if one of them was rewritten since (reclaim.rs), as stale.
    used: Vec<String>,
    /// Every commit in the pack, for per-commit attribution.
    commits: Vec<String>,
    /// Per commit of `commits`: the index in the push's commands of the update that carried it, or
    /// -1 when none reaches it (carry.rs). Absent when the command list wasn't parsed here.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    carried_by: Vec<i32>,
    /// What a fetch must have for this pack to be streamed whole (cut.rs); absent: it can't be.
    #[serde(skip_serializing_if = "Option::is_none")]
    cut: Option<cut::Cut>,
    /// Provenance: the pack's distinct valid `Agent-Session` trailer URLs (≤20, sorted), whether
    /// more were left out, and how many trailers were invalid (ignored: the history is the client's).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sessions: Vec<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    sessions_truncated: bool,
    #[serde(skip_serializing_if = "is_zero")]
    sessions_ignored: usize,
    /// githost's own tokens in the push (leaked.rs Found: account, hash, where; never a token), at most
    /// leaked::MAX_TOKENS, and whether there were more. With `error`, they refused it and nothing was stored;
    /// without, they were let through (tokens_allow, tokens_report). The Repo has them revoked either way.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tokens: Vec<leaked::Found>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    tokens_more: bool,
    /// The command list, when the engine parsed it (`parse`).
    #[serde(skip_serializing_if = "Option::is_none")]
    commands: Option<githost_wire::Commands>,
    /// Per update: force push? merge commits? (protect.rs; the gateway applies the rules)
    #[serde(skip_serializing_if = "Vec::is_empty")]
    protected: Vec<protect::Check>,
    /// Per pushed branch (and `refs/for` into the default branch): the paths it changes, capped
    /// and budgeted (overlap.rs), for the Repo DO's overlap index and watches.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    paths: Vec<overlap::TipPaths>,
    /// Push hooks: the change lists the matchers cover, and `.githost/` on the default branch when
    /// the push changes it (pushhooks.rs). Absent when there's nothing to say.
    #[serde(skip_serializing_if = "pushhooks::Answer::is_empty")]
    hooks: pushhooks::Answer,
    /// Path grants: per checked branch, the paths it introduces outside the writer's scopes, or
    /// `unknown` (pathgrant.rs). Present only when the gateway sent scopes.
    #[serde(skip_serializing_if = "Option::is_none")]
    paths_outside: Option<Vec<pathgrant::RefCheck>>,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

/// Read the command list that opens a receive-pack body, pkt-line by pkt-line, so nothing past
/// it is consumed.
/// An error with its causes, for messages that name the underlying failure.
/// A filesystem call's error with the path it was about. A bare `std::io::Error` says "No such file
/// or directory (os error 2)" and nothing else: a push refused with only that (githost.ai,
/// 2026-12-16 21:38) couldn't say which file had gone.
pub(crate) trait Located<T> {
    fn at(self, path: &Path) -> Res<T>;
}

impl<T> Located<T> for std::io::Result<T> {
    fn at(self, path: &Path) -> Res<T> {
        self.map_err(|e| format!("{}: {e}", path.display()).into())
    }
}

fn chain(e: &(dyn std::error::Error + 'static)) -> String {
    let mut s = e.to_string();
    let mut cur = e.source();
    while let Some(c) = cur {
        s.push_str(": ");
        s.push_str(&c.to_string());
        cur = c.source();
    }
    s
}

/// Largest receive-pack command list read, in bytes; past it the push is refused.
const MAX_COMMANDS: usize = 1 << 20;

/// Most ref updates in one push; past it the push is refused. CPU, not memory, sets it: the Repo
/// DO applies every update in one transaction (two events, pull tracking, auto-merge each), and
/// 9,000 took 9–18 s locally against a 30 s CPU limit (scale-worker notebook, #98 follow-up).
const MAX_REF_UPDATES: usize = 5_000;

/// A command list over `MAX_COMMANDS` bytes or `MAX_REF_UPDATES` commands, with the capabilities
/// its first command carried, so the gateway can refuse it in the client's own protocol
/// (report-status, side-band) and not with a bare 400.
#[derive(Debug)]
struct TooManyCommands {
    capabilities: Vec<String>,
    commands: bool,
}

impl std::fmt::Display for TooManyCommands {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.commands {
            write!(f, "this host accepts at most {MAX_REF_UPDATES} ref updates in one push")
        } else {
            write!(f, "this host accepts at most {} KiB of ref update commands in one push", MAX_COMMANDS >> 10)
        }
    }
}

impl std::error::Error for TooManyCommands {}

/// A push that would take the repository past the objects this engine's class holds (gateway
/// engine-size.ts): refused before it's indexed, in git's terms, with the count it needs, so the
/// Engine DO starts a class that holds it for the client's next push.
#[derive(Debug)]
struct PushTooLarge {
    needs: u64,
    max: u64,
}

impl std::fmt::Display for PushTooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "this push would bring the repository to {} objects, more than its engine was started for ({}); githost is starting a larger one: push again",
            self.needs, self.max
        )
    }
}

impl std::error::Error for PushTooLarge {}

/// The capabilities after the NUL of the first pkt-line (`<old> <new> <ref>\0<caps>`).
fn first_capabilities(buf: &[u8]) -> Vec<String> {
    let n = std::str::from_utf8(buf.get(..4).unwrap_or_default()).ok().and_then(|h| usize::from_str_radix(h, 16).ok()).unwrap_or(0);
    let line = buf.get(4..n.max(4)).unwrap_or_default();
    match line.iter().position(|&b| b == 0) {
        Some(i) => String::from_utf8_lossy(&line[i + 1..]).split_whitespace().map(str::to_owned).collect(),
        None => Vec::new(),
    }
}

/// Read the command list (and push options) that opens a receive-pack body. Parsed only at a
/// flush, so reading is linear in the list: the commands end at the first flush, push options at
/// the second.
fn read_commands(body: &mut dyn Read) -> Res<githost_wire::Commands> {
    let mut buf = Vec::new();
    let (mut lines, mut flushes) = (0usize, 0usize);
    loop {
        let mut len = [0u8; 4];
        body.read_exact(&mut len)?;
        buf.extend_from_slice(&len);
        let n = usize::from_str_radix(std::str::from_utf8(&len)?, 16)?;
        if n > 4 {
            let at = buf.len();
            buf.resize(at + n - 4, 0);
            body.read_exact(&mut buf[at..])?;
        }
        if flushes == 0 && n > 0 {
            lines += 1;
        }
        let (bytes, commands) = (buf.len() > MAX_COMMANDS, lines > MAX_REF_UPDATES);
        if bytes || commands {
            return Err(Box::new(TooManyCommands { capabilities: first_capabilities(&buf), commands: commands && !bytes }));
        }
        if n != 0 {
            continue;
        }
        flushes += 1;
        match githost_wire::receive_commands(&buf) {
            Ok(c) => return Ok(c),
            Err(githost_wire::Error::Incomplete) => continue,
            Err(e) => return Err(e.to_string().into()),
        }
    }
}

/// What a pack's commits, trees and tags point to, and its commits.
struct Found {
    /// Every object referenced from inside the pack, sorted and deduplicated.
    refs: Vec<ObjectId>,
    /// Those a commit's parents or a tag name: the rest are trees and blobs.
    links: std::collections::HashSet<ObjectId>,
    commits: Vec<String>,
    /// Distinct valid `Agent-Session` trailer URLs of the commits (the first `MAX_DISTINCT` in
    /// sort order, held as a bounded set while traversing), whether more were left out, and the
    /// invalid ones' count.
    sessions: Vec<String>,
    sessions_truncated: bool,
    sessions_ignored: usize,
    /// githost's own tokens in any of the pack's objects (leaked.rs): by hash, bounded.
    tokens: leaked::Seen,
}

/// A pack the engine made (a merge's, a suggestion's, the git database API's), looked through whole before any of
/// it is stored, as receive looks through a push: githost's own tokens always (leaked.rs). Indexed into `scratch`
/// and decoded once. Found clean, `clean` runs (the
/// pack's upload, so the cache never holds what isn't stored), then its pack and index move into `into`, the
/// repository's pack folder, and the outcome names them there: indexed once, not again to store it (rev-eng's
/// note on scan-writes). Refused, or `clean` failing, they're removed with `scratch`.
fn look_made(
    scratch: &Path,
    pack: &Path,
    into: &Path,
    clean: impl FnOnce() -> Res<()>,
) -> Res<gix_pack::bundle::write::Outcome> {
    struct Gone<'a>(&'a Path);
    impl Drop for Gone<'_> {
        fn drop(&mut self) {
            std::fs::remove_dir_all(self.0).ok();
        }
    }
    std::fs::remove_dir_all(scratch).ok();
    let _gone = Gone(scratch);
    let mut out = index_in(&scratch.join("pack"), &mut std::io::BufReader::new(std::fs::File::open(pack)?))?;
    let (Some(idx_path), Some(data_path)) = (out.index_path.clone(), out.data_path.clone()) else {
        clean()?;
        return Ok(out);
    };
    let found = references(&idx_path, &data_path, false)?;
    let db = gix::odb::at(scratch, gix::hash::Kind::Sha1)?;
    let commits: Vec<ObjectId> = found.commits.iter().filter_map(|c| ObjectId::from_hex(c.as_bytes()).ok()).collect();
    if !found.tokens.is_empty() {
        return Err(Box::new(leaked::TokensFound { found: found.tokens.found(&db, &commits)?, more: found.tokens.more }));
    }
    clean()?;
    // The data first, then the index that makes a reader see it, as indexing in place writes them. Both under
    // the data folder, so each is a rename.
    std::fs::create_dir_all(into)?;
    let named = |p: &Path| into.join(p.file_name().unwrap_or_default());
    let (data_to, idx_to) = (named(&data_path), named(&idx_path));
    std::fs::rename(&data_path, &data_to)?;
    std::fs::rename(&idx_path, &idx_to)?;
    out.data_path = Some(data_to);
    out.index_path = Some(idx_to);
    Ok(out)
}

/// Decode every object of a pack once, in parallel, walking its delta trees (each base is
/// inflated once and each delta applied once, however deep the chains), and collect what the
/// commits, trees and tags reference. Blobs reference nothing. Cost grows with the pack, not
/// with objects × chain depth, as looking objects up one by one did.
/// With `check_names`, a pushed pack's: a tree with an entry no clone can check out (githost_commit::check_name)
/// refuses it, naming the tree and the entry, in the same one pass. A pack githost made itself has its names
/// checked as it's made.
fn references(idx_path: &Path, data_path: &Path, check_names: bool) -> Res<Found> {
    let idx = gix_pack::index::File::at(idx_path, gix::hash::Kind::Sha1)?;
    let pack = gix_pack::data::File::at(data_path, gix::hash::Kind::Sha1)?;
    let refs = Arc::new(Mutex::new(Vec::<ObjectId>::new()));
    let links = Arc::new(Mutex::new(std::collections::HashSet::<ObjectId>::new()));
    let commits = Arc::new(Mutex::new(Vec::<String>::new()));
    let failed = Arc::new(Mutex::new(None::<String>));
    // At most MAX_DISTINCT + 1 URLs at any time (the largest is dropped past it), so memory is
    // flat in the number of commits, and which ones are kept doesn't depend on thread order.
    let sessions = Arc::new(Mutex::new((session::Distinct::default(), 0usize)));
    let tokens = Arc::new(Mutex::new(leaked::Seen::default()));
    let processor = {
        let (refs, links, commits, failed, sessions, tokens) =
            (refs.clone(), links.clone(), commits.clone(), failed.clone(), sessions.clone(), tokens.clone());
        let mut local = Vec::<ObjectId>::new();
        move |kind: Kind, data: &[u8], entry: &gix_pack::index::Entry, _: &dyn gix::progress::Progress| {
            local.clear();
            // Every object, whatever its kind: a token in a message, a file's name or its contents. The lock
            // is taken only for a match, which almost no object has.
            if leaked::tokens(data).next().is_some() {
                tokens.lock().unwrap().look(data, entry.oid);
            }
            let decoded = gix::objs::ObjectRef::from_bytes(data, kind, gix::hash::Kind::Sha1);
            match (kind, decoded) {
                (Kind::Blob, _) => return Ok(()),
                (Kind::Commit, Ok(gix::objs::ObjectRef::Commit(c))) => {
                    local.push(c.tree());
                    local.extend(c.parents());
                    links.lock().unwrap().extend(c.parents());
                    commits.lock().unwrap().push(entry.oid.to_string());
                    let (found, ignored) = session::trailers(c.message);
                    if !found.is_empty() || ignored > 0 {
                        let mut s = sessions.lock().unwrap();
                        for u in found {
                            s.0.add(u);
                        }
                        s.1 += ignored;
                    }
                }
                (Kind::Tree, Ok(gix::objs::ObjectRef::Tree(t))) => {
                    if check_names
                        && let Some((name, why)) = t.entries.iter().find_map(|e| {
                            githost_commit::commit::check_name(e.filename, e.mode.is_link()).err().map(|why| (e.filename, why))
                        })
                    {
                        // At most 80 characters of the name: one can be any length.
                        let read = String::from_utf8_lossy(name);
                        let shown: String = read.chars().take(80).collect();
                        let more = if read.chars().count() > 80 { "…" } else { "" };
                        failed.lock().unwrap().get_or_insert_with(|| format!("tree {}: {shown:?}{more}: {why}", entry.oid));
                        return Ok(());
                    }
                    local.extend(t.entries.iter().filter(|e| !e.mode.is_commit()).map(|e| e.oid.to_owned()));
                }
                (Kind::Tag, Ok(gix::objs::ObjectRef::Tag(t))) => {
                    local.push(t.target());
                    links.lock().unwrap().insert(t.target());
                }
                _ => {
                    failed.lock().unwrap().get_or_insert_with(|| format!("bad {kind} {}", entry.oid));
                    return Ok(());
                }
            }
            refs.lock().unwrap().extend_from_slice(&local);
            Ok(())
        }
    };
    idx.traverse(
        &pack,
        &mut gix::progress::Discard,
        &AtomicBool::new(false),
        processor,
        gix_pack::index::traverse::Options {
            traversal: gix_pack::index::traverse::Algorithm::DeltaTreeLookup,
            thread_limit: None,
            // Indexing this pack just hashed every object and checked the pack's trailer.
            check: gix_pack::index::traverse::SafetyCheck::SkipFileAndObjectChecksumVerification,
            alloc_limit_bytes: None,
            make_pack_lookup_cache: || gix_pack::cache::Never,
        },
    )
    .map_err(|e| e.to_string())?;
    if let Some(e) = failed.lock().unwrap().take() {
        return Err(e.into());
    }
    let mut refs = std::mem::take(&mut *refs.lock().unwrap());
    refs.sort_unstable();
    refs.dedup();
    let links = std::mem::take(&mut *links.lock().unwrap());
    let commits = std::mem::take(&mut *commits.lock().unwrap());
    let (sessions, sessions_ignored) = std::mem::take(&mut *sessions.lock().unwrap());
    let sessions_truncated = sessions.truncated;
    let tokens = std::mem::take(&mut *tokens.lock().unwrap());
    Ok(Found { refs, links, commits, sessions: sessions.into_vec(), sessions_truncated, sessions_ignored, tokens })
}

/// The indexes of every live (accepted) pack of a repository.
fn live_indexes(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<Vec<gix_pack::index::File>> {
    // The listed packs only, never every index on disk: a pack the frozen-pack rewrite replaced
    // (reclaim.rs) may linger in the cache, refilled by a read that still listed it, and its
    // dropped objects must not vouch for a push.
    keys.iter().map(|k| Ok(listed_index(cfg, repo, k)?.1)).collect()
}

#[derive(Serialize)]
struct TipInfo {
    oid: String,
    kind: String,
    peeled: Option<String>,
    /// Whether the tip's commit (a tag's, peeled) has `.github/workflows/*.yml|*.yaml`: CI
    /// dispatches nothing for a push to a tip without (apps/gateway/src/ci/trigger.ts). Absent
    /// when not looked at (not a commit, or past WORKFLOW_TIPS), which dispatches as before.
    #[serde(skip_serializing_if = "Option::is_none")]
    workflows: Option<bool>,
    /// A commit tip's subject (its message's first line, at most SUBJECT_CHARS characters): a push
    /// to refs/for/* titles its pull request with it, so the title costs no other call. Absent when
    /// the tip isn't a commit, its subject is empty, or past WORKFLOW_TIPS.
    #[serde(skip_serializing_if = "Option::is_none")]
    subject: Option<String>,
}

/// The longest subject a tip reports, in characters (main's commitSubjects cut).
const SUBJECT_CHARS: usize = 200;

/// The first line of a commit's message, cut to SUBJECT_CHARS; None when it's empty.
fn subject_of(message: &[u8]) -> Option<String> {
    let line = message.split(|b| *b == b'\n').next().unwrap_or_default();
    let s: String = String::from_utf8_lossy(line).trim_end_matches('\r').chars().take(SUBJECT_CHARS).collect();
    (!s.is_empty()).then_some(s)
}

/// Tips a push is checked for workflow files, at most (a few object reads each). A push emits
/// events for its default branch and 20 other refs at most (repo.ts quietRefs), so this covers them.
const WORKFLOW_TIPS: usize = 64;

/// Does commit `id`'s tree have `.github/workflows` with a `.yml` or `.yaml` file in it (as the
/// runner reads them: code.rs workflows)? Four object reads at most; blobs aren't read.
/// The default branch's update among `commands`, if the push moves it: the repository's HEAD
/// (`head`), or, in a repository with no branch yet, the one HEAD will name (repo.ts headRef: main,
/// else master, else the first branch).
pub(crate) fn default_update(commands: &[(String, String, String)], head: Option<&str>) -> Option<(String, Option<ObjectId>, Option<ObjectId>)> {
    let id = |s: &str| if s.bytes().all(|b| b == b'0') { None } else { ObjectId::from_hex(s.as_bytes()).ok() };
    let branches = || commands.iter().filter(|c| c.0.starts_with("refs/heads/") && !c.0.starts_with("refs/heads/gh-readonly-queue/"));
    let name = match head {
        Some(h) => h.to_owned(),
        None => ["refs/heads/main", "refs/heads/master"]
            .into_iter()
            .find(|n| branches().any(|c| c.0 == *n))
            .map(str::to_owned)
            .or_else(|| branches().next().map(|c| c.0.clone()))?,
    };
    let c = commands.iter().find(|c| c.0 == name)?;
    Some((name, id(&c.1), id(&c.2)))
}

fn has_workflows(db: impl Find, id: &gix::oid) -> Res<bool> {
    let mut buf = Vec::new();
    let mut tree = db.find_commit(id, &mut buf)?.tree();
    for name in [".github", "workflows"] {
        let t = db.find_tree(&tree, &mut buf)?;
        match t.entries.iter().find(|e| e.mode.is_tree() && e.filename == name.as_bytes()) {
            Some(e) => tree = e.oid.to_owned(),
            None => return Ok(false),
        }
    }
    let t = db.find_tree(&tree, &mut buf)?;
    Ok(t.entries.iter().any(|e| e.mode.is_blob() && (e.filename.ends_with(b".yml") || e.filename.ends_with(b".yaml"))))
}

/// Index a pushed pack straight from the request, then check that it is connected: every
/// object it references exists, and so does every new tip. Every accepted pack passed this
/// check, so objects already in the cache have complete closures and the check never walks
/// older history. Only then is the pack stored in R2.
fn receive(cfg: &Cfg, repo: &str, mut r: ReceiveReq, body: &mut dyn Read) -> Res<ReceiveRes> {
    let t0 = std::time::Instant::now();
    // Only what this process already has is taken into the cache here; a pack it lacks is read from
    // R2 by range (ranged.rs), never filled for a push.
    let _using = Using::new(cfg, repo);
    adopt_local(cfg, repo, &r.packs)?;
    let gateway = ranged::Gateway(cfg);
    let away = if r.packs.iter().all(|k| cached(cfg, repo, k)) { None } else { Some(ranged::Store::new(ranged::open_listed(cfg, repo, &r.packs)?, &gateway, &cfg.fill.1)) };
    sweep_staging(cfg, repo);
    timing!("receive {repo}: packs ready {:?}", t0.elapsed());
    let mut client = BufReader::with_capacity(1 << 20, body);
    std::io::copy(&mut (&mut client).take(r.skip), &mut std::io::sink())?;
    // One receive of a key at a time, and each from nothing: a key is one push's, so a second
    // receive of it is a retry after a cut (push-via-r2.md), which waits for the cut one still
    // running here and then answers as it would have.
    let _turn = valid_key(&r.key, repo).then(|| {
        let turn = ReceiveTurn::take(&r.key);
        std::fs::remove_dir_all(staging(cfg, repo, &r.key)).ok();
        turn
    });
    let mut body: Box<dyn Read + '_> = if r.stored {
        if !valid_key(&r.key, repo) {
            return Err("invalid pack key".into());
        }
        // Nothing follows the commands: the pack is in R2.
        std::io::copy(&mut client, &mut std::io::sink())?;
        let resp = internal_get(cfg, &format!("{}/internal/packs/{}", cfg.gateway, r.key), &r.key).call()?;
        Box::new(BufReader::with_capacity(1 << 20, resp.into_body().into_reader()))
    } else {
        Box::new(client)
    };
    let mut header = Vec::with_capacity(12);
    (&mut body).take(12).read_to_end(&mut header)?;
    let mut res = ReceiveRes::default();
    #[allow(clippy::type_complexity)]
    let mut new_pack: Option<(String, gix_pack::bundle::write::Outcome, Option<std::thread::JoinHandle<Res<u64>>>)> = None;
    if header.len() == 12 && u32::from_be_bytes(header[8..12].try_into()?) == 0 {
        std::io::copy(&mut body, &mut std::io::sink())?;
    } else if !header.is_empty() {
        if !valid_key(&r.key, repo) {
            return Err("invalid pack key".into());
        }
        // The pack's object count is in its header: past this engine's class, refuse it before
        // any indexing (a push's memory is about 100 MiB + 200 B an object it indexes).
        if let (Some(max), Ok(n)) = (r.max_objects, header.get(8..12).unwrap_or_default().try_into().map(u32::from_be_bytes)) {
            let needs = r.objects.saturating_add(u64::from(n));
            if needs > max {
                return Err(Box::new(PushTooLarge { needs, max }));
            }
        }
        // Indexing holds memory by the pack's objects: the pushes' own gate (flight.rs), so forty
        // pushes at once wait their turn, and none waits behind a clone's build.
        let objects = header.get(8..12).and_then(|n| n.try_into().ok()).map_or(0, |n| u64::from(u32::from_be_bytes(n)));
        let permit = flight::pushes().admit(flight::index_weight(objects), cfg.wait)?;
        // Indexed straight from the request: indexing keeps up with the upload, so the pack is
        // written once and hashed once, while it arrives.
        let stage = staging(cfg, repo, &r.key);
        std::fs::create_dir_all(stage.join("objects/pack")).at(&stage)?;
        let ti = std::time::Instant::now();
        // The pack's length, when the body declares one: then its bytes go to R2 as they arrive,
        // while they are indexed (one put, so at most PART), and the upload is done by the time
        // the pack is checked. Otherwise it is uploaded from the staged file, during the check.
        let pack_len = r.body_len.and_then(|n| n.checked_sub(r.skip_parsed + r.skip)).filter(|&n| !r.stored && n >= 12 && n <= PART as u64);
        let indexed = match pack_len {
            Some(len) => {
                let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(16);
                let url = format!("{}/internal/packs/{}", cfg.gateway, r.key);
                let egress = cfg.egress.clone();
                let put = std::thread::spawn(move || -> Res<u64> {
                    let mut body = ChannelReader { rx, buf: Vec::new(), at: 0, sent: 0 };
                    gateway_http().put(&url)
                        .header("x-githost-egress", &egress)
                        .header("content-length", &len.to_string())
                        .send(ureq::SendBody::from_reader(&mut body))?;
                    // What R2 stored is what went through the channel: exactly the declared length, or not trusted.
                    if body.sent != len {
                        return Err(format!("streamed {} bytes, declared {len}", body.sent).into());
                    }
                    Ok(body.sent)
                });
                let mut tee = Tee { inner: std::io::Cursor::new(header).chain(&mut body), tx: Some(tx) };
                let o = index_in(&stage.join("objects/pack"), &mut BufReader::with_capacity(1 << 20, &mut tee));
                drop(tee);
                (o, Some(put))
            }
            None => (index_in(&stage.join("objects/pack"), &mut BufReader::with_capacity(1 << 20, std::io::Cursor::new(header).chain(&mut body))), None),
        };
        let (o, put) = match indexed {
            (Ok(o), put) => (o, put),
            (Err(e), put) => {
                // A pack that failed to index may have reached R2 whole: once the put ends, no object stays.
                if let Some(put) = put {
                    put.join().ok();
                    delete_object(cfg, &r.key);
                }
                std::fs::remove_dir_all(&stage).ok();
                return Err(e);
            }
        };
        eprintln!("receive {repo} {}: pack received and indexed in {:?} ({permit:?})", r.key, ti.elapsed());
        drop(permit);
        res.objects = o.index.num_objects;
        new_pack = Some((r.key.clone(), o, put));
    }
    let t1 = t0.elapsed();
    // Its index goes up beside it, for the cold receives that will read the pack by range.
    let index_put = new_pack.as_ref().and_then(|(key, o, _)| {
        let (cfg, key, idx) = (cfg.clone(), key.clone(), o.index_path.clone()?);
        Some(std::thread::spawn(move || ranged::store_index(&cfg, &key, &idx)))
    });
    // Not streamed (no declared length, or over one put): the staged file goes up during the check.
    if let Some((key, o, put @ None)) = &mut new_pack
        && !r.stored
        && let Some(data) = o.data_path.clone() {
            let (cfg2, key) = (cfg.clone(), key.clone());
            *put = Some(std::thread::spawn(move || {
                upload(&cfg2, &key, &data)?;
                Ok(std::fs::metadata(&data).at(&data)?.len())
            }));
        }
    let mut duplicates = 0u32;
    let mut commits = Vec::new();
    let mut cut = None;
    let (mut sessions, mut sessions_truncated, mut sessions_ignored) = (Vec::new(), false, 0);
    let mut protected = Vec::new();
    let mut paths = Vec::new();
    let mut hooks = pushhooks::Answer::default();
    let mut paths_outside = None;
    // githost tokens that don't refuse the push (bypassed, or push protection off): answered, to be revoked.
    let mut let_through = Vec::new();
    let mut used: Vec<String> = Vec::new();
    let mut carried_by = Vec::new();
    let checked = (|| -> Res<Vec<TipInfo>> {
        // `live`: every accepted pack. `new`: the staged pack alone (self-contained: no-thin).
        let cache = odb(cfg, repo)?;
        let cache_idx = if away.is_some() { Vec::new() } else { live_indexes(cfg, repo, &r.packs)? };
        let (live, live_idx): (&dyn ranged::Live, Vec<&gix_pack::index::File>) = match &away {
            Some(s) => (s, s.packs.iter().map(|p| &p.idx).collect()),
            None => (&cache, cache_idx.iter().collect()),
        };
        // The key of each of `live_idx`, which may leave a listed one out (ranged::open).
        let live_keys: Vec<String> = match &away {
            Some(s) => s.packs.iter().map(|p| p.key().to_owned()).collect(),
            None => r.packs.clone(),
        };
        let new_idx = match &new_pack {
            Some((_, o, _)) => Some(gix_pack::index::File::at(o.index_path.as_ref().ok_or("no index path")?, gix::hash::Kind::Sha1)?),
            None => None,
        };
        // The listed packs the checks relied on (`used`), for the gateway's race with a rewrite.
        let relied = std::cell::RefCell::new(std::collections::BTreeSet::new());
        let in_listed = |id: &gix::oid| match live_idx.iter().position(|i| i.lookup(id).is_some()) {
            Some(p) => {
                relied.borrow_mut().insert(p);
                true
            }
            None => false,
        };
        // Every tip (and tag target) must be in the pushed pack or a listed one.
        let stored = |id: &gix::oid| new_idx.as_ref().is_some_and(|i| i.lookup(id).is_some()) || in_listed(id);
        let new = match &new_pack {
            Some(_) => Some(gix::odb::at(staging(cfg, repo, &r.key).join("objects"), gix::hash::Kind::Sha1)?),
            None => None,
        };
        if let Some((_, o, _)) = &new_pack {
            let idx_path = o.index_path.as_ref().ok_or("no index path")?;
            let data_path = o.data_path.as_ref().ok_or("no pack path")?;
            let tc = std::time::Instant::now();
            let found = references(idx_path, data_path, true)?;
            commits = found.commits;
            // githost's own tokens (leaked.rs): one refuses the whole push, and the refusal
            // path below deletes what was staged. The Repo has them revoked and says where they are.
            // A token the pusher took a bypass for doesn't refuse it, nor any with push protection off; what's let
            // through is answered too, and the Repo takes the push only once it's on its way to be revoked.
            if !found.tokens.is_empty() && let Some(n) = new.as_ref() {
                let ids: Vec<ObjectId> = commits.iter().filter_map(|c| ObjectId::from_hex(c.as_bytes()).ok()).collect();
                if let Some(refusing) = found.tokens.refusing(&r.tokens_allow, r.tokens_report) {
                    return Err(Box::new(leaked::TokensFound { found: refusing.found(n, &ids)?, more: refusing.more }));
                }
                let_through = found.tokens.found(n, &ids)?;
            }
            (sessions, sessions_truncated) = (found.sessions, found.sessions_truncated);
            sessions_ignored = found.sessions_ignored;
            // Existence is answered by the pack indexes themselves (binary search), not through
            // an object database: a miss there rescans the pack directory, once per object.
            let idx = gix_pack::index::File::at(idx_path, gix::hash::Kind::Sha1)?;
            let in_live = |id: &gix::oid| live_idx.iter().any(|i| i.lookup(id).is_some());
            for id in &found.refs {
                if idx.lookup(id).is_none() && !in_listed(id) {
                    // Said with what there was to find it in: the pusher sees only the id.
                    eprintln!("receive {repo}: missing object {id}: not among the pack's {} objects, nor in {} of {} listed packs", idx.num_objects(), live_idx.len(), r.packs.len());
                    return Err(format!("missing object {id}").into());
                }
            }
            // Counted against the live store, so a byte-identical repeat push counts fully.
            if !live_idx.is_empty() {
                duplicates = idx.iter().filter(|e| in_live(&e.oid)).count() as u32;
            }
            // A listed pack left out (replaced and forgotten as the push began: ranged::open) wasn't
            // counted against, and its rewrite's output may share objects with this pack: never
            // streamed beside it, so never 0, and no cut.
            if live_idx.len() < r.packs.len() {
                duplicates = duplicates.max(1);
            }
            timing!(
                "receive {repo}: traversed {} objects, {} references, in {:?}",
                idx.num_objects(),
                found.refs.len(),
                tc.elapsed()
            );
            // A pack with duplicates is never streamed, so it needs no cut.
            if duplicates == 0 {
                let tc = std::time::Instant::now();
                let both = protect::Both { live, new: new.as_ref() };
                let ids: Vec<ObjectId> = commits.iter().filter_map(|c| ObjectId::from_hex(c.as_bytes()).ok()).collect();
                // Informational: a fault here only leaves the pack to the engine's fetches.
                cut = cut::cut(&both, |id| idx.lookup(id).is_some(), &found.refs, &found.links, &ids).unwrap_or_else(|e| {
                    eprintln!("receive {repo}: cut: {e}");
                    None
                });
                if let Some(c) = &mut cut {
                    c.heads = r.tips.iter().filter(|t| ObjectId::from_hex(t.as_bytes()).is_ok_and(|id| idx.lookup(id).is_some())).cloned().collect();
                }
                timing!("receive {repo}: cut {} in {:?}", cut.as_ref().map_or("none".into(), |c| format!("on {} commits", c.bottom.len())), tc.elapsed());
            }
        }
        let mut buf = Vec::new();
        let mut tips = Vec::new();
        let db = protect::Both { live, new: new.as_ref() };
        for tip in &r.tips {
            let id = ObjectId::from_hex(tip.as_bytes())?;
            let find = |id: &gix::oid, buf: &mut Vec<u8>| -> Res<(Kind, Option<ObjectId>)> {
                if !stored(id) {
                    return Err(format!("missing object {id}").into());
                }
                let o = db.try_find(id, buf)?.ok_or_else(|| format!("missing object {id}"))?;
                let target = if o.kind == Kind::Tag { Some(o.decode()?.into_tag().ok_or("bad tag")?.target()) } else { None };
                Ok((o.kind, target))
            };
            let (kind, mut target) = find(&id, &mut buf)?;
            // The commit's own bytes are in buf now: its subject is a decode away.
            let subject = (kind == Kind::Commit && tips.len() < WORKFLOW_TIPS)
                .then(|| gix::objs::CommitRef::from_bytes(&buf, id.kind()).ok().and_then(|c| subject_of(c.message)))
                .flatten();
            let mut peeled = None;
            let mut commit = (kind == Kind::Commit).then_some(id);
            if kind == Kind::Tag {
                let mut cur = target.take().ok_or("bad tag")?;
                loop {
                    let (k, t) = find(&cur, &mut buf)?;
                    if k != Kind::Tag {
                        commit = (k == Kind::Commit).then_some(cur);
                        break;
                    }
                    cur = t.ok_or("bad tag")?;
                }
                peeled = Some(cur.to_string());
            }
            // Unknown (absent) rather than wrong: an unreadable tree dispatches as before.
            let workflows = commit.filter(|_| tips.len() < WORKFLOW_TIPS).and_then(|c| has_workflows(db, &c).ok());
            tips.push(TipInfo { oid: tip.clone(), kind: kind.to_string(), peeled, workflows, subject });
        }
        // Which update carried each pack commit: a walk over the pack's own commits (carry.rs).
        if let Some(n) = new.as_ref().filter(|_| !r.updates.is_empty() && !commits.is_empty()) {
            let peeled: HashMap<&str, &str> = tips.iter().map(|t| (t.oid.as_str(), t.peeled.as_deref().unwrap_or(t.oid.as_str()))).collect();
            let default = r.default_update.as_ref().map(|d| d.0.clone());
            let mut cbuf = Vec::new();
            carried_by = carry::carried_by(
                &commits,
                &r.updates,
                default.as_deref(),
                |t| peeled.get(t).and_then(|p| ObjectId::from_hex(p.as_bytes()).ok()),
                |c| match n.try_find(c, &mut cbuf) {
                    Ok(Some(o)) if o.kind == Kind::Commit => o.decode().ok().and_then(|d| d.into_commit()).map(|c| c.parents().collect()).unwrap_or_default(),
                    _ => Vec::new(),
                },
            );
        }
        let mut budget = protect::BUDGET;
        for (name, old, new_tip) in &r.protect {
            let (o, n) = (ObjectId::from_hex(old.as_bytes())?, ObjectId::from_hex(new_tip.as_bytes())?);
            match protect::check(db, name, o, n, &mut budget) {
                Some(c) => protected.push(c),
                None => break, // out of budget: the gateway refuses unchecked protected updates
            }
        }
        // Branch tips only: a tag or blob pushed to refs/heads is refused by the gateway anyway.
        // Push hooks: a fault here refuses nothing by itself; the gateway fails closed on a matcher
        // it was sent and got no answer for (pushhooks.rs `cut`).
        if let Some((spec, w)) = r.hooks.take() {
            let th = std::time::Instant::now();
            let w: Vec<_> = w.into_iter().filter(|w| tips.iter().any(|t| t.kind == "commit" && t.oid == w.new)).collect();
            let n = spec.m.len() as u16;
            let names: Vec<String> = w.iter().map(|w| w.name.clone()).collect();
            hooks.refs = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| pushhooks::changes(db, &spec, w))).unwrap_or_else(|_| {
                eprintln!("receive {repo}: push-hook changes panicked; every matcher cut");
                names.into_iter().map(|name| pushhooks::RefChanges { name, changes: Vec::new(), cut: (0..n).collect() }).collect()
            });
            timing!("receive {repo}: push-hook changes of {} refs in {:?}", hooks.refs.len(), th.elapsed());
        }
        // Path grants: a fault here refuses the push (every checked ref unknown), never passes it.
        if let Some((spec, w)) = r.grant.take() {
            let tg = std::time::Instant::now();
            let names: Vec<String> = w.iter().map(|w| w.name.clone()).collect();
            let got = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| pathgrant::check(db, &spec, w))).unwrap_or_else(|_| {
                eprintln!("receive {repo}: path grant check panicked; every ref unknown");
                names.into_iter().map(|name| pathgrant::RefCheck { name, unknown: true, ..Default::default() }).collect()
            });
            timing!("receive {repo}: path grant check of {} refs in {:?}", got.len(), tg.elapsed());
            paths_outside = Some(got);
        }
        if let Some((name, old, new)) = r.default_update.take() {
            hooks.githost = pushhooks::githost(db, &name, old, new);
        }
        let tp = std::time::Instant::now();
        let wanted: Vec<_> = r.paths.into_iter().filter(|w| tips.iter().any(|t| t.kind == "commit" && t.oid == w.new)).collect();
        if !wanted.is_empty() {
            // Informational: a fault here costs the overlap answer, never the push.
            paths = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| overlap::changed(db, wanted))).unwrap_or_else(|_| {
                eprintln!("receive {repo}: overlap paths panicked; none returned");
                Vec::new()
            });
            timing!("receive {repo}: paths of {} tips in {:?}", paths.len(), tp.elapsed());
        }
        if let Some(e) = away.as_ref().and_then(|s| s.failure()) {
            return Err(e.into());
        }
        used = relied.take().into_iter().filter_map(|p| live_keys.get(p).cloned()).collect();
        Ok(tips)
    })();
    timing!("receive {repo}: {} objects, index {:?}, check {:?}", res.objects, t1, t0.elapsed() - t1);
    if let Some(s) = &away {
        let (gets, bytes) = s.cost();
        eprintln!("receive {repo}: checked in {:?}, with {gets} ranged gets of {bytes} bytes", t0.elapsed() - t1);
    }
    let stage = staging(cfg, repo, &r.key);
    // The upload, started while the pack arrived or during the check, finishes here. A streamed
    // put that failed is retried once from the staged file.
    let uploaded = |key: &str, o: &gix_pack::bundle::write::Outcome, put: Option<std::thread::JoinHandle<Res<u64>>>| -> Res<()> {
        let joined = put.map(|h| h.join().unwrap_or_else(|_| Err("upload thread panicked".into())));
        let staged = { let p = o.data_path.as_ref().ok_or("no pack path")?; std::fs::metadata(p).at(p)?.len() };
        match joined {
            // R2 holds exactly the staged pack's bytes only if as many went up as gix staged: the
            // streamed bytes are the request's, the staged file is what gix wrote (the same pack
            // with no-thin, but checked rather than assumed).
            Some(Ok(n)) if n == staged => Ok(()),
            Some(Ok(n)) => {
                eprintln!("upload {key}: streamed {n} bytes, staged {staged}; uploading the staged file");
                upload(cfg, key, o.data_path.as_ref().ok_or("no pack path")?)
            }
            Some(Err(e)) => {
                eprintln!("upload {key}: streamed put failed ({e}); uploading the staged file");
                upload(cfg, key, o.data_path.as_ref().ok_or("no pack path")?)
            }
            None => upload(cfg, key, o.data_path.as_ref().ok_or("no pack path")?),
        }
    };
    // Ended before anything below moves the staged index or deletes the two. A pack is stored with
    // its index or not at all: a failed index fails the store below as a failed upload does, once
    // the upload is joined, so the delete comes after the pack's put.
    let indexed = index_put.map_or(Ok(()), |h| h.join().unwrap_or_else(|_| Err("index upload thread panicked".into())));
    match (checked, new_pack) {
        (Ok(tips), Some((key, o, put))) if duplicates < o.index.num_objects => {
            // New objects: stored in R2; the pack stays staged until a later request's live pack
            // list names it (ensure_packs adopts it), or it ages out (sweep_staging).
            let data = o.data_path.as_ref().ok_or("no pack path")?;
            res.bytes = std::fs::metadata(data).at(data)?.len();
            let t = std::time::Instant::now();
            // A stored pack is already in R2 and isn't this call's to delete (the Repo garbages one
            // no ref takes): without its index the receive fails, and its retry writes it again.
            let stored = if r.stored { indexed.map_err(|e| format!("storing the index: {e}").into()) } else { uploaded(&key, &o, put).and(indexed) };
            if let Err(e) = stored {
                std::fs::remove_dir_all(&stage).ok();
                if !r.stored {
                    delete_object(cfg, &key);
                }
                return Err(e);
            }
            timing!("receive {repo}: stored {} bytes, {:?} after the check ({duplicates} duplicates)", res.bytes, t.elapsed());
            res.stored = true;
            res.commits = std::mem::take(&mut commits);
            res.carried_by = std::mem::take(&mut carried_by);
            res.cut = cut.take();
            res.sessions = std::mem::take(&mut sessions);
            res.sessions_truncated = sessions_truncated;
            res.sessions_ignored = sessions_ignored;
            res.tips = tips;
            res.used = used;
            res.duplicates = duplicates;
            res.protected = std::mem::take(&mut protected);
            res.paths = std::mem::take(&mut paths);
            res.hooks = std::mem::take(&mut hooks);
            res.paths_outside = paths_outside.take();
            res.tokens = std::mem::take(&mut let_through);
            Ok(res)
        }
        (Ok(tips), new_pack) => {
            // Nothing new (no pack, or every object already stored): keep nothing.
            std::fs::remove_dir_all(&stage).ok();
            discard_upload(cfg, new_pack);
            res.tips = tips;
            // The pushed objects are the listed packs' own: the push relies on all of them.
            res.used = r.packs.clone();
            res.duplicates = duplicates;
            res.protected = protected;
            res.paths = paths;
            res.hooks = hooks;
            res.paths_outside = paths_outside;
            res.tokens = let_through;
            Ok(res)
        }
        (Err(e), new_pack) => {
            std::fs::remove_dir_all(&stage).ok();
            discard_upload(cfg, new_pack);
            Err(e)
        }
    }
}

/// The packs being received, by key (`ReceiveTurn`).
static RECEIVE_TURNS: std::sync::LazyLock<(Mutex<HashSet<String>>, std::sync::Condvar)> = std::sync::LazyLock::new(Default::default);

/// One receive of a pack's key at a time: a retry waits for the cut call still running.
struct ReceiveTurn(String);

impl ReceiveTurn {
    fn take(key: &str) -> ReceiveTurn {
        let (set, freed) = &*RECEIVE_TURNS;
        let mut held = set.lock().unwrap_or_else(|e| e.into_inner());
        while held.contains(key) {
            held = freed.wait(held).unwrap_or_else(|e| e.into_inner());
        }
        held.insert(key.to_owned());
        ReceiveTurn(key.to_owned())
    }
}

impl Drop for ReceiveTurn {
    fn drop(&mut self) {
        let (set, freed) = &*RECEIVE_TURNS;
        set.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
        freed.notify_all();
    }
}

/// A refused pack's upload, started before the check: let it finish, then delete the object.
#[allow(clippy::type_complexity)]
fn discard_upload(cfg: &Cfg, new_pack: Option<(String, gix_pack::bundle::write::Outcome, Option<std::thread::JoinHandle<Res<u64>>>)>) {
    if let Some((key, _, Some(put))) = new_pack {
        put.join().ok();
        delete_object(cfg, &key);
    }
}

/// Delete `packs/<key>` from R2 through the gateway (one R2 call); best effort, as is the
/// gateway's own delete of a refused pack.
fn delete_object(cfg: &Cfg, key: &str) {
    if let Err(e) = gateway_http().delete(format!("{}/internal/packs/{}", cfg.gateway, key)).header("x-githost-egress", &cfg.egress).call() {
        eprintln!("delete {key}: {e}");
    }
}

/// Counts the bytes read through it (the command list before the pack).
struct Counted<'a> {
    inner: &'a mut dyn Read,
    n: u64,
}

impl Read for Counted<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.n += n as u64;
        Ok(n)
    }
}

/// Copies what is read through it to a channel (the streamed R2 put). A closed channel (the put
/// failed) only stops the copy: indexing goes on, and the pack is uploaded from its file.
struct Tee<R> {
    inner: R,
    tx: Option<std::sync::mpsc::SyncSender<Vec<u8>>>,
}

impl<R: Read> Read for Tee<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 && self.tx.as_ref().is_some_and(|tx| tx.send(buf[..n].to_vec()).is_err()) {
            self.tx = None;
        }
        Ok(n)
    }
}

/// The receiving end of a `Tee`, as a reader: ends when the sender is dropped.
struct ChannelReader {
    rx: std::sync::mpsc::Receiver<Vec<u8>>,
    buf: Vec<u8>,
    at: usize,
    /// Bytes handed to the put so far.
    sent: u64,
}

impl Read for ChannelReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        while self.at == self.buf.len() {
            match self.rx.recv() {
                Ok(b) => (self.buf, self.at) = (b, 0),
                Err(_) => return Ok(0),
            }
        }
        let n = out.len().min(self.buf.len() - self.at);
        out[..n].copy_from_slice(&self.buf[self.at..self.at + n]);
        self.at += n;
        self.sent += n as u64;
        Ok(n)
    }
}

#[derive(Clone)]
enum Deepen {
    /// Commits within this many generations of the wants.
    Depth(u32),
    /// This many generations past the client's current shallow boundary.
    Relative(u32),
    /// Commits made at or after this time (seconds since the epoch).
    Since(i64),
    /// `deepen-not`: commits not reachable from these (the refs the client named, resolved by the
    /// gateway), and made at or after `since` when `deepen-since` came too. git's
    /// `rev-list --not <refs> --since=<t> <wants>`.
    Not { not: Vec<ObjectId>, since: Option<i64> },
}

/// What a fetch asks for, independent of protocol version.
struct FetchSpec {
    wants: Vec<ObjectId>,
    common: Vec<ObjectId>,
    client_shallow: HashSet<ObjectId>,
    deepen: Option<Deepen>,
    filter: filter::Filter,
    /// Annotated tags (tag, peeled) the server has, for `include-tag`.
    tags: Vec<(ObjectId, ObjectId)>,
}

/// Shallow boundary for `deepen <depth>`: which commits to send, which of them are cut off
/// from their parents, and the shallow/unshallow lines for the client.
struct Shallow {
    commits: Vec<ObjectId>,
    boundary: HashSet<ObjectId>,
    shallow: Vec<ObjectId>,
    unshallow: Vec<ObjectId>,
}

fn peel_to_commit(db: &impl Odb, mut id: ObjectId, buf: &mut Vec<u8>) -> Res<Option<ObjectId>> {
    loop {
        let o = db.find(&id, buf).map_err(|_| format!("not our ref {id}"))?;
        match o.kind {
            Kind::Tag => id = o.decode()?.into_tag().ok_or("bad tag")?.target(),
            Kind::Commit => return Ok(Some(id)),
            _ => return Ok(None),
        }
    }
}

/// Most commits a shallow client's held history is walked for (`shallow_history`): an agent's
/// depth-50 clone fetched for weeks holds its boundary and everything since. Past it the walk
/// stops, and only what it found counts as held: every commit in it the client does hold, so the
/// pack over-sends rather than misses (rev-eng).
const SHALLOW_HISTORY_MAX: usize = 200_000;

/// The commits a shallow client has: `haves` and their ancestors, down to its `shallow` commits,
/// whose parents it doesn't have. Commits only, a set of ids; at most SHALLOW_HISTORY_MAX of them.
fn shallow_history(db: &impl Odb, haves: &[ObjectId], shallow: &HashSet<ObjectId>, buf: &mut Vec<u8>) -> Res<HashSet<ObjectId>> {
    let mut has = HashSet::new();
    let mut queue: Vec<ObjectId> = haves.to_vec();
    while let Some(id) = queue.pop() {
        if !has.insert(id) || shallow.contains(&id) {
            continue;
        }
        if has.len() >= SHALLOW_HISTORY_MAX {
            eprintln!("upload-pack: a shallow client's history passed {SHALLOW_HISTORY_MAX} commits; what's past it is sent");
            break;
        }
        queue.extend(commit_parents(db, &id, buf)?);
    }
    Ok(has)
}

fn commit_parents(db: &impl Odb, id: &ObjectId, buf: &mut Vec<u8>) -> Res<Vec<ObjectId>> {
    let c = db.find(id, buf)?.decode()?.into_commit().ok_or("not a commit")?;
    Ok(c.parents().collect())
}

fn commit_time(db: &impl Odb, id: &ObjectId, buf: &mut Vec<u8>) -> Res<i64> {
    let c = db.find(id, buf)?.decode()?.into_commit().ok_or("not a commit")?;
    Ok(c.committer()?.seconds())
}

/// Breadth-first from `starts` (generation 1); commits at generation `limit` are not expanded.
fn generations(db: &impl Odb, starts: &[ObjectId], limit: u32, buf: &mut Vec<u8>) -> Res<Vec<(ObjectId, u32)>> {
    let mut best: std::collections::HashMap<ObjectId, u32> = Default::default();
    let mut queue: std::collections::VecDeque<(ObjectId, u32)> = starts.iter().map(|c| (*c, 1)).collect();
    let mut order = Vec::new();
    while let Some((id, d)) = queue.pop_front() {
        match best.get(&id) {
            Some(&old) if old <= d => continue,
            Some(_) => {}
            None => order.push(id),
        }
        best.insert(id, d);
        if d < limit {
            for p in commit_parents(db, &id, buf)? {
                queue.push_back((p, d + 1));
            }
        }
    }
    Ok(order.into_iter().map(|id| (id, best[&id])).collect())
}

/// Commits to send for a deepening fetch, the new shallow boundary among them, and the
/// shallow/unshallow lines for the client.
fn shallow_walk(db: &impl Odb, spec: &FetchSpec, deepen: &Deepen) -> Res<Shallow> {
    let mut buf = Vec::new();
    let mut tips = Vec::new();
    for w in &spec.wants {
        if let Some(c) = peel_to_commit(db, *w, &mut buf)? {
            tips.push(c);
        }
    }
    let mut commits = Vec::new();
    let mut boundary = HashSet::new();
    match *deepen {
        Deepen::Depth(n) => {
            for (id, d) in generations(db, &tips, n, &mut buf)? {
                if d >= n && !commit_parents(db, &id, &mut buf)?.is_empty() {
                    boundary.insert(id);
                }
                commits.push(id);
            }
        }
        Deepen::Relative(n) => {
            // The new boundary lies n generations past the client's shallow commits.
            let shallow: Vec<ObjectId> = spec.client_shallow.iter().copied().collect();
            let stop: HashSet<ObjectId> = generations(db, &shallow, n + 1, &mut buf)?
                .into_iter()
                .filter(|&(_, d)| d > n)
                .map(|(id, _)| id)
                .collect();
            let mut seen = HashSet::new();
            let mut queue: std::collections::VecDeque<ObjectId> = tips.into_iter().collect();
            while let Some(id) = queue.pop_front() {
                if !seen.insert(id) {
                    continue;
                }
                commits.push(id);
                let parents = commit_parents(db, &id, &mut buf)?;
                if stop.contains(&id) {
                    if !parents.is_empty() {
                        boundary.insert(id);
                    }
                    continue;
                }
                queue.extend(parents);
            }
        }
        Deepen::Since(t) => {
            let mut seen = HashSet::new();
            let mut queue: std::collections::VecDeque<ObjectId> = tips.iter().copied().collect();
            while let Some(id) = queue.pop_front() {
                if !seen.insert(id) {
                    continue;
                }
                commits.push(id);
                let mut cut = false;
                for p in commit_parents(db, &id, &mut buf)? {
                    if commit_time(db, &p, &mut buf)? >= t {
                        queue.push_back(p);
                    } else {
                        cut = true;
                    }
                }
                if cut {
                    boundary.insert(id);
                }
            }
        }
        Deepen::Not { ref not, since } => {
            // The commits outside the excluded refs' history; a commit with a parent left out
            // (excluded, or older than `since`) is the boundary (shallow.c,
            // get_shallow_commits_by_rev_list).
            let mut hidden = Vec::new();
            for n in not {
                if let Some(c) = peel_to_commit(db, *n, &mut buf)? {
                    hidden.push(c);
                }
            }
            let mut sent = HashSet::new();
            for info in gix::traverse::commit::Simple::new(tips.iter().copied(), db.clone()).hide(hidden)? {
                sent.insert(info?.id);
            }
            let mut seen = HashSet::new();
            let mut queue: std::collections::VecDeque<ObjectId> = tips.iter().copied().filter(|t| sent.contains(t)).collect();
            while let Some(id) = queue.pop_front() {
                if !seen.insert(id) {
                    continue;
                }
                commits.push(id);
                let mut cut = false;
                for p in commit_parents(db, &id, &mut buf)? {
                    if sent.contains(&p) && since.map_or(Ok(true), |t| commit_time(db, &p, &mut buf).map(|c| c >= t))? {
                        queue.push_back(p);
                    } else {
                        cut = true;
                    }
                }
                if cut {
                    boundary.insert(id);
                }
            }
        }
    }
    let mut out = Shallow { commits, boundary, shallow: Vec::new(), unshallow: Vec::new() };
    for id in &out.commits {
        if out.boundary.contains(id) {
            if !spec.client_shallow.contains(id) {
                out.shallow.push(*id);
            }
        } else if spec.client_shallow.contains(id) {
            out.unshallow.push(*id);
        }
    }
    Ok(out)
}

/// What a fetch's pack is built from: the view's object database (the packs in the cache), or the
/// listed packs read by range (ranged.rs `Store`, as `&Store`), when the cache doesn't hold them.
pub(crate) trait Odb: gix::objs::Find + gix::objs::FindHeader + gix::objs::Exists + gix_pack::Find + Clone + Send {
    /// Read ahead what reading `ids` will need, where reading one at a time costs a round trip each.
    fn prefetch(&self, _ids: &[ObjectId]) {}
}

impl Odb for gix::odb::Handle {}

impl Odb for &ranged::Store<'_> {
    fn prefetch(&self, ids: &[ObjectId]) {
        ranged::Store::prefetch(self, ids);
    }
}

fn count(
    db: &impl Odb,
    ids: Vec<ObjectId>,
    mode: gix_pack::data::output::count::objects::ObjectExpansion,
) -> Res<Vec<gix_pack::data::output::Count>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    // An R2 flight's followers hear how far the count is (flight.rs `counting`).
    let counted: Box<dyn gix::progress::Count> = match flight::counting() {
        Some(c) => Box::new(CountStep(c)),
        None => Box::new(gix::progress::Discard),
    };
    let (counts, _) = gix_pack::data::output::count::objects(
        db.clone(),
        Box::new(ids.into_iter().map(Ok)),
        counted.as_ref(),
        &AtomicBool::new(false),
        gix_pack::data::output::count::objects::Options { thread_limit: Some(flight::threads()), chunk_size: 50, input_object_expansion: mode },
    )?;
    Ok(counts)
}

/// A counter gix's count steps as it adds each object, read by an R2 flight's followers.
struct CountStep(gix::progress::StepShared);

impl gix::Count for CountStep {
    fn set(&self, step: gix::progress::Step) {
        self.0.store(step, std::sync::atomic::Ordering::Relaxed);
    }
    fn step(&self) -> gix::progress::Step {
        self.0.load(std::sync::atomic::Ordering::Relaxed)
    }
    fn inc_by(&self, step: gix::progress::Step) {
        self.0.fetch_add(step, std::sync::atomic::Ordering::Relaxed);
    }
    fn counter(&self) -> gix::progress::StepShared {
        self.0.clone()
    }
}

/// What `commits` (new to the client, with parents) add: each commit, and the trees and blobs its
/// tree holds that none of its parents' trees holds at the same path. A root commit adds its whole
/// tree. gix's TreeAdditionsComparedToAncestor takes the union over the parents instead, so a
/// merge sent everything the side it merged had brought, which the client holding that side
/// already had: on githost/program, whose main is merges of project branches, a fetch a few
/// commits behind on every branch got 750-900 MB of history it held. Per path, as git's own
/// walk and gix's: an object the client has elsewhere (a moved file) may still be sent.
fn new_objects(db: &impl gix::objs::Find, commits: &[ObjectId], prefetch: &dyn Fn(&[ObjectId])) -> Res<Vec<ObjectId>> {
    let mut seen: HashSet<ObjectId> = HashSet::new();
    let mut out = Vec::new();
    // A batch at a time: a merge's comparison with its other side holds all that side changed, which
    // is never sent, so every commit's at once held far more than the fetch is weighed at (rev-eng).
    for batch in commits.chunks(NEW_OBJECTS_BATCH) {
        for (c, added) in batch.iter().zip(batch_additions(db, batch, prefetch)?) {
            if seen.insert(*c) {
                out.push(*c);
            }
            for id in added {
                if seen.insert(id) {
                    out.push(id);
                }
            }
        }
    }
    Ok(out)
}

/// Commits `new_objects` compares at once.
const NEW_OBJECTS_BATCH: usize = 256;

/// What each of `commits` adds (`new_objects`): each against each of its parents (none: a root,
/// against nothing), compared a level of the trees at a time across all of them, so that each
/// level's trees are read ahead together (`prefetch`): read by range, one tree after another was a
/// round trip each.
fn batch_additions(db: &impl gix::objs::Find, commits: &[ObjectId], prefetch: &dyn Fn(&[ObjectId])) -> Res<Vec<HashSet<ObjectId>>> {
    use gix::objs::FindExt;
    let mut buf = Vec::new();
    prefetch(commits);
    let mut pairs: Vec<(usize, Option<ObjectId>, ObjectId)> = Vec::new();
    let mut parents = Vec::new();
    for (i, c) in commits.iter().enumerate() {
        let commit = db.find_commit(c, &mut buf)?;
        let ps: Vec<ObjectId> = commit.parents().collect();
        parents.extend(ps.iter().map(|p| (i, commit.tree(), *p)));
        if ps.is_empty() {
            pairs.push((i, None, commit.tree()));
        }
    }
    let ids: Vec<ObjectId> = parents.iter().map(|(_, _, p)| *p).collect();
    prefetch(&ids);
    for (i, tree, p) in parents {
        pairs.push((i, Some(db.find_commit(&p, &mut buf)?.tree()), tree));
    }
    let mut adds: Vec<HashSet<ObjectId>> = vec![HashSet::new(); pairs.len()];
    let mut level: Vec<(usize, Option<ObjectId>, ObjectId)> = pairs.iter().enumerate().map(|(j, (_, old, new))| (j, *old, *new)).collect();
    while !level.is_empty() {
        let ids: Vec<ObjectId> = level.iter().filter(|(_, old, new)| *old != Some(*new)).flat_map(|(_, old, new)| old.iter().copied().chain([*new])).collect();
        prefetch(&ids);
        let mut next = Vec::new();
        for (j, old, new) in level {
            tree_step(db, old, new, &mut adds[j], &mut |sub, id| next.push((j, sub, id)))?;
        }
        level = next;
    }
    // A commit adds what it adds against every parent.
    let mut added: Vec<Option<HashSet<ObjectId>>> = vec![None; commits.len()];
    for ((i, _, _), these) in pairs.iter().zip(adds) {
        added[*i] = Some(match added[*i].take() {
            None => these,
            Some(mut so_far) => {
                so_far.retain(|id| these.contains(id));
                so_far
            }
        });
    }
    Ok(added.into_iter().map(Option::unwrap_or_default).collect())
}

/// One level of a tree comparison: `new` itself when it differs from `old`, the blobs it holds that
/// `old` doesn't hold at the same path, into `out`, and each subtree that differs to `deeper`, with
/// the tree `old` holds at its path, if any. Submodule entries (commits) are never objects here.
fn tree_step(db: &impl gix::objs::Find, old: Option<ObjectId>, new: ObjectId, out: &mut HashSet<ObjectId>, deeper: &mut dyn FnMut(Option<ObjectId>, ObjectId)) -> Res<()> {
    use gix::objs::FindExt;
    if old == Some(new) {
        return Ok(());
    }
    out.insert(new);
    let mut buf = Vec::new();
    let entries = |id: ObjectId, buf: &mut Vec<u8>| -> Res<Vec<(Vec<u8>, gix::objs::tree::EntryMode, ObjectId)>> {
        Ok(db.find_tree(&id, buf)?.entries.iter().map(|e| (e.filename.to_vec(), e.mode, e.oid.to_owned())).collect())
    };
    let old_entries: HashMap<Vec<u8>, (gix::objs::tree::EntryMode, ObjectId)> = match old {
        Some(o) => entries(o, &mut buf)?.into_iter().map(|(n, m, id)| (n, (m, id))).collect(),
        None => HashMap::new(),
    };
    for (name, mode, id) in entries(new, &mut buf)? {
        if mode.is_commit() {
            continue;
        }
        let before = old_entries.get(&name);
        if before.is_some_and(|(_, b)| *b == id) {
            continue;
        }
        if mode.is_tree() {
            deeper(before.filter(|(m, _)| m.is_tree()).map(|(_, b)| *b), id);
        } else {
            out.insert(id);
        }
    }
    Ok(())
}

/// Write a pack with everything reachable from the wants that the client lacks, cut at the
/// shallow boundary and thinned by the filter.
fn write_pack(db: &impl Odb, spec: &FetchSpec, shallow: Option<&Shallow>, out: &mut dyn Write, built: &mut Built) -> Res<()> {
    write_pack_with(db, spec, shallow, None, None, out, built).map(|_| ())
}

/// write_pack, leaving out what `skip` says the reader already holds in a pack it streams beside
/// this one (a clone's base cover: cover.rs), and listing each entry into `index` for a pack index.
/// → the pack's checksum.
pub(crate) fn write_pack_with(
    db: &impl Odb,
    spec: &FetchSpec,
    shallow: Option<&Shallow>,
    skip: Option<&dyn Fn(&ObjectId) -> bool>,
    index: Option<&mut Vec<Indexed>>,
    out: &mut dyn Write,
    built: &mut Built,
) -> Res<ObjectId> {
    use gix_pack::data::output::count::objects::ObjectExpansion::*;
    let walking = std::time::Instant::now();
    let mut buf = Vec::new();
    // Wanted tags and blobs are sent as they are; wanted trees with their contents; commits
    // through the walk below. Every object wanted (a tag's targets too) passes the filter, as in
    // git, where only what the walk finds is filtered.
    let mut explicit: HashSet<ObjectId> = HashSet::new();
    let mut as_is: Vec<ObjectId> = Vec::new();
    let mut trees: Vec<ObjectId> = Vec::new();
    let mut commit_tips = Vec::new();
    for w in &spec.wants {
        let mut id = *w;
        loop {
            let o = db.find(&id, &mut buf).map_err(|_| format!("not our ref {id}"))?;
            match o.kind {
                Kind::Tag => {
                    explicit.insert(id);
                    as_is.push(id);
                    id = o.decode()?.into_tag().ok_or("bad tag")?.target();
                }
                Kind::Commit => {
                    explicit.insert(id);
                    commit_tips.push(id);
                    break;
                }
                Kind::Tree => {
                    explicit.insert(id);
                    trees.push(id);
                    break;
                }
                Kind::Blob => {
                    explicit.insert(id);
                    as_is.push(id);
                    break;
                }
            }
        }
    }
    let (full, additions): (Vec<ObjectId>, Vec<ObjectId>) = match shallow {
        Some(sh) => sh.commits.iter().copied().partition(|c| sh.boundary.contains(c)),
        None => {
            // Hide only commits: the walk can't start from other kinds.
            let hidden: Vec<ObjectId> = spec
                .common
                .iter()
                .filter(|id| db.find(id, &mut buf).map(|o| o.kind == Kind::Commit).unwrap_or(false))
                .copied()
                .collect();
            let mut commits = Vec::new();
            // A shallow client has its haves' history only down to its shallow commits: their
            // parents it lacks (git's upload-pack grafts them away, shallow.c). Hiding every
            // ancestor of a have would leave out a want below the client's boundary that it never
            // had (an old commit a rewritten branch now reaches: githost/program, 2026-12-16).
            let has = if spec.client_shallow.is_empty() { None } else { Some(shallow_history(db, &hidden, &spec.client_shallow, &mut buf)?) };
            match has {
                None => {
                    for info in gix::traverse::commit::Simple::new(commit_tips, db.clone()).hide(hidden)? {
                        commits.push(info?.id);
                    }
                }
                Some(has) => {
                    let tips = commit_tips.clone();
                    let mut queue: std::collections::VecDeque<ObjectId> = commit_tips.into_iter().collect();
                    let mut seen = HashSet::new();
                    while let Some(id) = queue.pop_front() {
                        if has.contains(&id) || !seen.insert(id) {
                            continue;
                        }
                        commits.push(id);
                        queue.extend(commit_parents(db, &id, &mut buf)?);
                    }
                    // The guard: a wanted commit is sent, or the client's own bounded history
                    // holds it. Never a pack git can't complete, whatever this walk becomes.
                    let sent: HashSet<ObjectId> = commits.iter().copied().collect();
                    if let Some(w) = tips.iter().find(|&w| !sent.contains(w) && !has.contains(w)) {
                        return Err(format!("the pack would leave out the wanted {w}, which the shallow client lacks").into());
                    }
                }
            }
            (Vec::new(), commits)
        }
    };
    built.walk = walking.elapsed();
    built.commits = full.len() + additions.len();
    let counting = std::time::Instant::now();
    let f = &spec.filter;
    let mut counts = if let Some(limit) = f.depth().filter(|_| f.opens_trees()) {
        // tree:<depth>: which trees and blobs a commit's root reaches within the depth, at the
        // shallowest place each appears. Those within the depth of the trees the client has (the
        // hidden parents of the commits sent, as git marks its walk's edges) are left out.
        let commits: Vec<ObjectId> = full.into_iter().chain(additions).collect();
        let sent: HashSet<ObjectId> = commits.iter().copied().collect();
        let mut roots = Vec::with_capacity(commits.len());
        let mut edges = Vec::new();
        for c in &commits {
            let commit = db.find(c, &mut buf)?.decode()?.into_commit().ok_or("not a commit")?;
            roots.push(commit.tree());
            if shallow.is_none() {
                edges.extend(commit.parents().filter(|p| !sent.contains(p)));
            }
        }
        let mut edge_roots = Vec::with_capacity(edges.len());
        for e in edges {
            if let Some(o) = gix::objs::Find::try_find(db, &e, &mut buf)? {
                edge_roots.extend(o.decode()?.into_commit().map(|c| c.tree()));
            }
        }
        roots.extend(trees);
        let had = filter::within_depth(db, &edge_roots, limit)?;
        let keep_commits = f.keeps(Kind::Commit, 0, || Ok(0))?;
        let mut ids: Vec<ObjectId> = commits.into_iter().filter(|c| keep_commits || explicit.contains(c)).collect();
        for (id, (kind, depth)) in filter::within_depth(db, &roots, limit)? {
            if explicit.contains(&id) || (!had.contains_key(&id) && f.keeps(kind, depth, || blob_size(db, &id))?) {
                ids.push(id);
            }
        }
        // Wanted tags (and blobs, which are explicit): tags pass unless object:type leaves them out.
        ids.extend(as_is.into_iter().filter(|id| explicit.contains(id) || f.keeps(Kind::Tag, 0, || Ok(0)).unwrap_or(true)));
        count(db, ids, AsIs)?
    } else {
        let opens = f.opens_trees();
        let mut counts = if opens && shallow.is_none() && spec.common.is_empty() && f.is_none() {
            // Nothing in common, every ancestor sent and nothing filtered (a whole clone): what
            // each commit adds, over all of them, is everything their trees hold. One walk of the
            // trees with one seen set finds it in a pass over each object, where new_objects diffs
            // every commit against its parents (githost, 132k objects: 1.4 s against 7.3 s).
            count(db, additions.into_iter().chain(trees).collect(), TreeContents)?
        } else if opens {
            let mut c = count(db, full.into_iter().chain(trees).collect(), TreeContents)?;
            let added = new_objects(db, &additions, &|ids| db.prefetch(ids))?;
            db.prefetch(&added);
            c.extend(count(db, added, AsIs)?);
            c
        } else {
            // Nothing below a commit passes (tree:0, object:type=commit or tag): trees go unread.
            count(db, full.into_iter().chain(additions).chain(trees).collect(), AsIs)?
        };
        counts.extend(count(db, as_is, AsIs)?);
        counts
    };
    let mut seen = HashSet::new();
    counts.retain(|c| seen.insert(c.id));
    if let Some(sh) = shallow {
        // Additions against a boundary commit push its parents; they must not be sent.
        let sent: HashSet<ObjectId> = sh.commits.iter().copied().collect();
        let mut drop = HashSet::new();
        for c in &sh.boundary {
            for p in commit_parents(db, c, &mut buf)? {
                if !sent.contains(&p) {
                    drop.insert(p);
                }
            }
        }
        counts.retain(|c| !drop.contains(&c.id));
    }
    if !f.is_none() && f.depth().is_none() {
        let mut keep = Vec::with_capacity(counts.len());
        for c in counts {
            if explicit.contains(&c.id) {
                keep.push(c);
                continue;
            }
            let h = db.try_header(&c.id)?.ok_or("missing object")?;
            if f.keeps(h.kind, 0, || Ok(h.size))? {
                keep.push(c);
            }
        }
        counts = keep;
    }
    if !spec.tags.is_empty() {
        let tags: Vec<ObjectId> = spec
            .tags
            .iter()
            .filter(|(tag, peeled)| seen.contains(peeled) && !seen.contains(tag))
            .map(|(tag, _)| *tag)
            .collect();
        counts.extend(count(db, tags, AsIs)?);
        let mut seen = HashSet::new();
        counts.retain(|c| seen.insert(c.id));
    }
    if let Some(skip) = skip {
        counts.retain(|c| !skip(&c.id));
    }
    built.count = counting.elapsed();
    built.objects = counts.len();
    // A fetch with haves was admitted at a fixed weight before its count; one that turns out to bring
    // deep history (a shallow client below its line, a client back after months) waits for the rest
    // of its weight in the builds' lane before the write, which is where that memory goes.
    let _more = match built.admitted {
        Some((held, cap)) => {
            let waiting = std::time::Instant::now();
            let more = flight::top_up(held, counts.len() as u64, cap)?;
            built.topped = more.as_ref().map(|_| waiting.elapsed());
            more
        }
        None => None,
    };
    let writing = std::time::Instant::now();
    let done = write_counts(db, counts, out, &mut built.written, index);
    built.write = writing.elapsed();
    done
}

/// Where one pack build's time went: the commits to send (`walk`), the trees and blobs they bring
/// (`count`), and the entries written (`write`, which ends when the client has read the last).
/// Logged with every upload-pack, so a slow clone on githost.ai says which it was.
#[derive(Default)]
pub(crate) struct Built {
    walk: std::time::Duration,
    commits: usize,
    count: std::time::Duration,
    objects: usize,
    write: std::time::Duration,
    written: Written,
    /// What a fetch's permit was admitted at before its count, and how long a top-up may wait.
    pub(crate) admitted: Option<(u64, std::time::Duration)>,
    /// How long a top-up waited, if the count needed one.
    topped: Option<std::time::Duration>,
}

impl std::fmt::Display for Built {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let w = &self.written;
        write!(
            f,
            "walk {:?} ({} commits), count {:?} ({} objects), write {:?} ({} copied, {} deltas, {} whole)",
            self.walk, self.commits, self.count, self.objects, self.write, w.copied, w.deltas, w.whole
        )?;
        match self.topped {
            Some(t) => write!(f, ", topped up after {t:?}"),
            None => Ok(()),
        }
    }
}

fn blob_size(db: &impl Odb, id: &ObjectId) -> Res<u64> {
    Ok(db.try_header(id)?.ok_or("missing object")?.size)
}

/// How write_counts wrote its entries: copied as stored (whole objects, and deltas on a base in the
/// pack), and decoded and written whole (a delta whose base isn't in it; a loose object).
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Written {
    pub(crate) copied: usize,
    pub(crate) deltas: usize,
    pub(crate) whole: usize,
}

/// Write counted objects as a pack: entries and deltas copied from the stored packs, a delta
/// whose base isn't in the set sent as its base object (never thin). A ref-delta (what git writes
/// for a peer that didn't ask for ofs-delta: an imported pack or bundle) is copied as a delta too
/// when its base is written before it; gix copies only ofs-deltas, and repacking each such entry
/// whole made an imported repository's packs grow by a quarter and its repacks three times
/// slower.
///
/// One entry at a time, in this thread, each made just before it's written: an entry carries its
/// object's compressed bytes, so memory holds about the largest object, whatever the pack's size
/// (program notebooks/engine-memory.md). gix's `iter_from_counts` does the same work per entry, but
/// in chunks it sizes itself from the count (`optimize_chunk_size_and_thread_limit` ignores the
/// chunk size asked for once it knows how many there are: up to 1000 entries), on every core,
/// with finished chunks held in order behind a slow one. A clone of a 1 GiB repository peaked at
/// 330 MiB of heap single-threaded and over 600 MiB on ten threads, and the process keeps its
/// high-water mark, so thirty agents fetching at once held 7.2 GB.
fn write_counts(
    db: &impl gix_pack::Find,
    mut counts: Vec<gix_pack::data::output::Count>,
    out: &mut dyn Write,
    written: &mut Written,
    mut index: Option<&mut Vec<Indexed>>,
) -> Res<ObjectId> {
    use gix_pack::data::output::{Count, Entry, count::PackLocation, entry::Kind as EntryKind};
    let mut buf = Vec::new();
    for c in &mut counts {
        if let PackLocation::NotLookedUp = c.entry_pack_location {
            c.entry_pack_location = PackLocation::LookedUp(gix_pack::Find::location_by_oid(db, &c.id, &mut buf)?);
        }
    }
    // As iter_from_counts' PackCopyAndBaseObjects: objects in no pack first, then by pack and
    // offset, so a delta's base is written before it and each pack's counts are one range.
    let key = |c: &Count| match &c.entry_pack_location {
        PackLocation::LookedUp(Some(l)) => Some((l.pack_id, l.pack_offset)),
        _ => None,
    };
    counts.sort_by_key(key);
    let mut ranges: Vec<(u32, std::ops::Range<usize>)> = Vec::new();
    for (i, c) in counts.iter().enumerate() {
        if let Some((pack, _)) = key(c) {
            match ranges.last_mut() {
                Some((p, r)) if *p == pack => r.end = i + 1,
                _ => ranges.push((pack, i..i + 1)),
            }
        }
    }
    let num = counts.len() as u32;
    // Each id's place in the pack, for ref-deltas' bases: made at the first one, never otherwise.
    let mut index_of: Option<HashMap<ObjectId, usize>> = None;
    let mut entry = |i: usize, buf: &mut Vec<u8>, written: &mut Written| -> gix::error::Result<Entry> {
        let c = &counts[i];
        if let PackLocation::LookedUp(Some(l)) = &c.entry_pack_location
            && let Some(found) = gix_pack::Find::entry_by_location(db, l)
            && let Ok(at) = ranges.binary_search_by_key(&l.pack_id, |r| r.0)
        {
            let range = ranges[at].1.clone();
            #[allow(clippy::type_complexity)]
            let no_thin: Option<fn(u32, u64) -> gix::error::Result<Option<ObjectId>>> = None;
            if let Some(e) = Entry::from_pack_entry(found, c, &counts[range.clone()], range.start, no_thin, gix_pack::data::Version::V2) {
                match e.as_ref().map(|e| &e.kind) {
                    Ok(EntryKind::DeltaRef { .. }) => written.deltas += 1,
                    _ => written.copied += 1,
                }
                return e;
            }
            // A ref-delta: its stored bytes are a delta on `base_id`, whichever pack held that.
            if let Some(found) = gix_pack::Find::entry_by_location(db, l)
                && found.version == gix_pack::data::Version::V2
                && let Ok(header) = gix_pack::data::Entry::from_bytes(&found.data, 0, c.id.kind())
                && let gix_pack::data::entry::Header::RefDelta { base_id } = header.header
            {
                let places = index_of.get_or_insert_with(|| counts.iter().enumerate().map(|(j, c)| (c.id, j)).collect());
                if let Some(&base) = places.get(&base_id)
                    && base < i
                {
                    written.deltas += 1;
                    let mut data = found.data;
                    data.drain(..header.data_offset as usize);
                    return Ok(Entry {
                        id: c.id,
                        kind: EntryKind::DeltaRef { object_index: base },
                        decompressed_size: header.decompressed_size as usize,
                        compressed_data: data,
                    });
                }
            }
        }
        // Not copyable as stored (a loose object, another pack version, a delta whose base isn't
        // written before it): decoded and sent whole.
        written.whole += 1;
        match gix_pack::Find::try_find(db, &c.id, buf)? {
            Some((obj, _)) => Entry::from_data(c, &obj, gix::zlib::Compression::DEFAULT),
            None => Ok(Entry::invalid()),
        }
    };
    // The pack's bytes, as gix's FromEntriesIter writes them, but here, so that each entry's place
    // and checksum are known as it goes: the index is written from them (write_idx), not by
    // decoding the pack again.
    let mut sha = gix::hash::hasher(gix::hash::Kind::Sha1);
    let head = gix_pack::data::header::encode(gix_pack::data::Version::V2, num);
    out.write_all(&head)?;
    sha.update(&head);
    let mut at = head.len() as u64;
    let mut offsets = Vec::with_capacity(counts.len());
    let mut header_bytes = Vec::with_capacity(32);
    for (i, c) in counts.iter().enumerate() {
        let e = entry(i, &mut buf, written)?;
        if e.is_invalid() {
            return Err(format!("missing object {}", c.id).into());
        }
        offsets.push(at);
        let header = e.to_entry_header(gix_pack::data::Version::V2, |base| at - offsets[base]);
        header_bytes.clear();
        header.write_to(e.decompressed_size as u64, &mut header_bytes)?;
        for part in [&header_bytes[..], &e.compressed_data[..]] {
            out.write_all(part)?;
            sha.update(part);
        }
        if let Some(index) = index.as_deref_mut() {
            let mut crc = crc32fast::Hasher::new();
            crc.update(&header_bytes);
            crc.update(&e.compressed_data);
            index.push(Indexed { id: e.id, crc32: crc.finalize(), offset: at });
        }
        at += (header_bytes.len() + e.compressed_data.len()) as u64;
    }
    let checksum = sha.try_finalize()?;
    out.write_all(checksum.as_slice())?;
    out.flush()?;
    Ok(checksum)
}

/// One pack entry as its index lists it.
pub(crate) struct Indexed {
    id: ObjectId,
    crc32: u32,
    offset: u64,
}

/// Write a version 2 pack index of `entries` (git's `Documentation/gitformat-pack.txt`): the
/// fan-out of first bytes, the sorted ids, their CRC32s, their offsets (past 2^31 through the
/// table of 64-bit ones), then the pack's checksum and the index's own. The same bytes as `git
/// index-pack` writes for the pack. → the index's checksum.
fn write_idx(out: &mut dyn Write, entries: &mut [Indexed], pack: &ObjectId) -> Res<ObjectId> {
    entries.sort_unstable_by_key(|e| e.id);
    let mut sha = gix::hash::hasher(gix::hash::Kind::Sha1);
    let mut put = |out: &mut dyn Write, bytes: &[u8]| -> std::io::Result<()> {
        sha.update(bytes);
        out.write_all(bytes)
    };
    put(out, b"\xfftOc")?;
    put(out, &2u32.to_be_bytes())?;
    let mut fanout = [0u32; 256];
    for e in entries.iter() {
        fanout[usize::from(e.id.first_byte())] += 1;
    }
    let mut total = 0;
    for n in fanout {
        total += n;
        put(out, &total.to_be_bytes())?;
    }
    for e in entries.iter() {
        put(out, e.id.as_slice())?;
    }
    for e in entries.iter() {
        put(out, &e.crc32.to_be_bytes())?;
    }
    let mut large = Vec::new();
    for e in entries.iter() {
        let small = match u32::try_from(e.offset) {
            Ok(o) if o < 1 << 31 => o,
            _ => {
                large.push(e.offset);
                u32::try_from(large.len() - 1)? | 1 << 31
            }
        };
        put(out, &small.to_be_bytes())?;
    }
    for o in large {
        put(out, &o.to_be_bytes())?;
    }
    put(out, pack.as_slice())?;
    let checksum = sha.try_finalize()?;
    out.write_all(checksum.as_slice())?;
    out.flush()?;
    Ok(checksum)
}

/// A plain pack: everything reachable from `wants` that isn't reachable from `common`.
fn write_pack_between(db: &gix::odb::Handle, wants: &[ObjectId], common: &[ObjectId], out: &mut dyn Write) -> Res<()> {
    let spec = FetchSpec {
        wants: wants.to_vec(),
        common: common.to_vec(),
        client_shallow: HashSet::new(),
        deepen: None,
        filter: filter::Filter::default(),
        tags: Vec::new(),
    };
    write_pack(db, &spec, None, out, &mut Built::default())
}

/// Longest bundle header line read: a SHA-256 id, a space, and a ref name well past git's own.
const MAX_BUNDLE_LINE: u64 = 8 << 10;

/// One bundle header line into `line`, at most MAX_BUNDLE_LINE bytes; 0 at the end of the body.
fn read_header_line(reader: &mut impl BufRead, line: &mut String) -> Res<usize> {
    let n = reader.by_ref().take(MAX_BUNDLE_LINE).read_line(line)?;
    if n as u64 == MAX_BUNDLE_LINE && !line.ends_with('\n') {
        return Err(format!("bundle header line over {MAX_BUNDLE_LINE} bytes").into());
    }
    Ok(n)
}

#[derive(serde::Deserialize)]
struct ImportReq {
    /// The uploaded object, `<repo>/<id>`, read through GET /internal/imports/<object>.
    object: String,
    /// Key to store the imported pack under.
    key: String,
    packs: Vec<String>,
    /// Ref values the import must provide (besides a bundle's own refs).
    tips: Vec<String>,
    /// The updates asked for, (ref, old, new) with old resolved (zeros: a creation); absent: the
    /// bundle's own refs are the updates, their old values from `current`.
    #[serde(default)]
    updates: Option<Vec<(String, String, String)>>,
    /// Current values (ref, oid) of the refs a bundle's own updates may move, as far as the checks
    /// below need them; a ref not here is a creation.
    #[serde(default)]
    current: Vec<(String, String)>,
    /// A path-limited writer's scopes, as `x-githost-paths` carries them for a push (pathgrant.rs).
    #[serde(default)]
    paths: Option<String>,
    /// "<default branch ref> <tip>", as `x-githost-head` carries it: what new branches' paths are
    /// compared against.
    #[serde(default)]
    head: Option<String>,
}

/// An import's updates, as a push's command list would be: the ones asked for, else the bundle's
/// own refs from their current values.
fn import_updates(asked: Option<Vec<(String, String, String)>>, current: &[(String, String)], bundle: &[(String, String)]) -> Vec<(String, String, String)> {
    asked.unwrap_or_else(|| {
        let now: std::collections::HashMap<&str, &str> = current.iter().map(|(r, o)| (r.as_str(), o.as_str())).collect();
        bundle
            .iter()
            .map(|(name, oid)| (name.clone(), now.get(name.as_str()).map_or_else(|| "0".repeat(40), |o| (*o).to_owned()), oid.clone()))
            .collect()
    })
}

/// Ingest an uploaded pack or git bundle (v2 or v3) like a push: stage, index, check
/// connectivity, store the pack in R2. A bundle's refs come back as `refs` for the gateway's
/// CAS. → ReceiveRes fields plus `refs: [{ref, oid}]`.
fn import(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: ImportReq = serde_json::from_slice(body)?;
    if !r.object.strip_prefix(repo).is_some_and(|o| o.starts_with('/')) {
        return Err("invalid import object".into());
    }
    let resp = gateway_http().get(format!("{}/internal/imports/{}", cfg.gateway, r.object))
        .header("x-githost-egress", &cfg.egress)
        .call()?;
    let mut reader = BufReader::with_capacity(1 << 20, resp.into_body().into_reader());
    // The checks a push gets that need the objects: force pushes and merges on protected refs
    // (protect.rs) and a path-limited writer's scopes (pathgrant.rs). A bad spec is the gateway's
    // bug: refused, never ignored (ignoring it would pass the import).
    let grant_spec = r.paths.as_deref().map(pathgrant::Spec::parse).transpose()?;
    let head = r.head.as_deref().and_then(|v| {
        let (name, tip) = v.split_once(' ')?;
        Some((name.to_owned(), ObjectId::from_hex(tip.as_bytes()).ok()?))
    });
    let mut refs = Vec::new();
    let mut named = Vec::new();
    let mut tips = r.tips.clone();
    if reader.fill_buf()?.starts_with(b"# v") {
        // Each header line is bounded (an id, a space and a ref name), and so is their count: a
        // bundle names at most MAX_REF_UPDATES refs, as a push updates at most that many.
        let mut line = String::new();
        read_header_line(&mut reader, &mut line)?;
        if line != "# v2 git bundle\n" && line != "# v3 git bundle\n" {
            return Err(format!("unsupported bundle: {}", line.trim()).into());
        }
        loop {
            line.clear();
            if read_header_line(&mut reader, &mut line)? == 0 {
                return Err("truncated bundle header".into());
            }
            let l = line.trim_end_matches('\n');
            if l.is_empty() {
                break;
            }
            if l.starts_with('@') || l.starts_with('-') {
                continue; // capabilities; prerequisites are checked with the pack's connectivity
            }
            let (oid, name) = l.split_once(' ').ok_or("bad bundle ref line")?;
            ObjectId::from_hex(oid.as_bytes())?;
            if name != "HEAD" {
                if refs.len() == MAX_REF_UPDATES {
                    return Err(format!("this host accepts at most {MAX_REF_UPDATES} ref updates in one import").into());
                }
                tips.push(oid.to_owned());
                named.push((name.to_owned(), oid.to_owned()));
                refs.push(serde_json::json!({"ref": name, "oid": oid}));
            }
        }
    }
    let all = import_updates(r.updates, &r.current, &named);
    let zero = |s: &str| s.bytes().all(|b| b == b'0');
    let protect = all.iter().filter(|(_, o, n)| !zero(o) && !zero(n)).take(protect::MAX_REFS).cloned().collect();
    let head_ref = head.as_ref().map(|(n, t)| (n.as_str(), *t));
    let grant = grant_spec.map(|spec| (spec, pathgrant::wants(&all, head_ref)));
    let res = receive(cfg, repo, ReceiveReq { tokens_allow: Vec::new(), tokens_report: false, body_len: None, skip_parsed: 0, key: r.key, skip: 0, packs: r.packs, tips, protect, paths: Vec::new(), objects: 0, max_objects: None, hooks: None, grant, default_update: None, updates: Vec::new(), stored: false }, &mut reader)?;
    let mut v = serde_json::to_value(&res)?;
    v["refs"] = serde_json::Value::Array(refs);
    Ok(v)
}

#[derive(serde::Deserialize)]
struct RepackReq {
    /// Every live pack, in order.
    packs: Vec<String>,
    /// The packs to merge (the rest are kept).
    merge: Vec<String>,
    /// Key for the merged pack.
    key: String,
}

/// The repack merge cap R_max in bytes: GITHOST_REPACK_MAX_BYTES, else 4 GiB, the gateway's
/// default (apps/gateway/src/packstore.ts REPACK_MAX_BYTES). A merge is copied an entry at a time
/// (write_counts), so the cap bounds the disk a merge needs (its inputs and its output) and its
/// time, not its memory.
fn repack_max() -> u64 {
    std::env::var("GITHOST_REPACK_MAX_BYTES").ok().and_then(|v| v.parse().ok()).filter(|&v| v > 0).unwrap_or(4 << 30)
}

/// Geometric repack step: merge `merge` into one pack under `key`, holding each object once
/// and none that a kept pack holds, so the live packs never overlap. Stored in R2 through the
/// gateway (never in this response) and recorded in the cache. → `{key, objects, bytes}`
/// (`objects: 0` when every object is already in a kept pack: nothing is stored).
fn repack(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    use gix_pack::data::output::count::objects::ObjectExpansion::AsIs;
    let r: RepackReq = serde_json::from_slice(body)?;
    if !valid_key(&r.key, repo) || r.merge.iter().any(|k| !r.packs.contains(k)) {
        return Err("invalid repack request".into());
    }
    let t = std::time::Instant::now();
    let mut filled = Filled::default();
    // What's merged is needed whole; of a kept pack, only its index, to leave out what it holds
    // (every pack is self-contained, so no merged object is read from one). So a small merge on a
    // cold engine doesn't download the repository.
    let _using = ensure_packs_counted(cfg, repo, &r.merge, &mut filled)?;
    verify_filled(cfg, repo, &r.merge)?;
    let keep: Vec<String> = r.packs.iter().filter(|k| !r.merge.contains(k)).cloned().collect();
    adopt_local(cfg, repo, &keep)?;
    let kept = ranged::open(cfg, repo, &keep)?;
    let work = std::time::Instant::now();
    let pack_dir = objects_dir(cfg, repo).join("pack");
    // The merge cap (LANDING #124): the gateway's plan never merges more than it, so this
    // refuses only a misconfiguration (the gateway's cap above the engine's), before any work.
    let cap = repack_max();
    let merged: u64 = r.merge.iter().map(|k| Ok(std::fs::metadata(pack_dir.join(format!("pack-{}.pack", std::fs::read_to_string(marker(cfg, repo, k))?.trim())))?.len())).sum::<Res<u64>>()?;
    if merged > cap {
        return Err(format!("repack of {merged} bytes is over the engine's merge cap of {cap} (GITHOST_REPACK_MAX_BYTES)").into());
    }
    let idx = |k: &String| -> Res<gix_pack::index::File> {
        let name = std::fs::read_to_string(marker(cfg, repo, k))?;
        Ok(gix_pack::index::File::at(pack_dir.join(format!("pack-{}.idx", name.trim())), gix::hash::Kind::Sha1)?)
    };
    // The gate (flight.rs), once the fill above has given its permit back: what's merged is counted
    // and written whole, so its objects are the weight. A job, so it waits as long as it takes; a
    // small merge (a duplicate pack's few objects) in turn with requests (flight::SMALL_MERGE_BYTES).
    let mut merging = 0u64;
    for k in &r.merge {
        merging += u64::from(idx(k)?.num_objects());
    }
    let permit = flight::builds().admit_merge(merged, merging)?;
    let mut ids = HashSet::new();
    for k in &r.merge {
        for e in idx(k)?.iter() {
            if !kept.iter().any(|p| p.idx.lookup(e.oid).is_some()) {
                ids.insert(e.oid);
            }
        }
    }
    if ids.is_empty() {
        drop_merged(cfg, repo, &r, None);
        return Ok(serde_json::json!({"key": r.key, "objects": 0, "bytes": 0}));
    }
    let selected = work.elapsed();
    let db = odb(cfg, repo)?;
    let at = std::time::Instant::now();
    let counts = count(&db, ids.into_iter().collect(), AsIs)?;
    let counted = at.elapsed();
    let (o, bytes, stored) = store_counts(cfg, repo, &r.key, &db, counts)?;
    let new_name = o.index.data_hash.to_string();
    let freed = drop_merged(cfg, repo, &r, Some(&new_name));
    // A finished flight built from the merged packs is never joined again (its key names them).
    flight::forget(repo);
    eprintln!(
        "repack {repo}: {} packs into {} objects, {bytes} bytes, in {:?} ({filled}; {permit:?}; select {selected:?}, count {counted:?}, {stored}); {freed} cache bytes freed; {}",
        r.merge.len(),
        o.index.num_objects,
        t.elapsed(),
        flight::line()
    );
    Ok(serde_json::json!({"key": r.key, "objects": o.index.num_objects, "bytes": bytes}))
}

/// Write the pack of `counts`, store it in R2 under `key`, and put it in the cache, marked: a
/// repack's output and a rewritten pack (reclaim.rs) alike.
/// The pack is written once, and its index from the entries as they were written (write_idx):
/// every object came from an indexed pack or was encoded here from its id, so decoding the pack
/// again to index it, which took about half a repack's time, would find nothing new. Writing it
/// needs room for it once (engine-size.ts sizes each class's disk by that).
///
/// It's built and stored out of the cache's sight (`data/tmp`, the same disk), and only then moved
/// into objects/pack and marked, under `pack_files`, pack before index. Built in objects/pack, a
/// failed upload deleted its files from under any request that had opened the directory meanwhile
/// (a receive's object database lists every index there): the push failed "unpack failed: No such
/// file or directory" (githost.ai, 2026-12-16 21:38). Now a failed store never touches the cache.
/// → the index outcome and the pack's bytes.
fn store_counts(cfg: &Cfg, repo: &str, key: &str, db: &gix::odb::Handle, counts: Vec<gix_pack::data::output::Count>) -> Res<(gix_pack::bundle::write::Outcome, u64, Stored)> {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let pack_dir = objects_dir(cfg, repo).join("pack");
    std::fs::create_dir_all(&pack_dir).at(&pack_dir)?;
    let building = cfg.data.join("tmp");
    std::fs::create_dir_all(&building).at(&building)?;
    let at = std::time::Instant::now();
    let mut entries = Written::default();
    let tmp = |ext: &str| building.join(format!("store-{}-{}.{ext}", std::process::id(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
    let (tmp_pack, tmp_idx) = (RemoveOnDrop(tmp("pack")), RemoveOnDrop(tmp("idx")));
    let mut index = Vec::with_capacity(counts.len());
    let mut file = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&tmp_pack.0).at(&tmp_pack.0)?);
    let data_hash = write_counts(db, counts, &mut file, &mut entries, Some(&mut index))?;
    file.flush().at(&tmp_pack.0)?;
    drop(file);
    let mut file = std::io::BufWriter::new(std::fs::File::create(&tmp_idx.0).at(&tmp_idx.0)?);
    let index_hash = write_idx(&mut file, &mut index, &data_hash)?;
    file.flush().at(&tmp_idx.0)?;
    drop(file);
    let written = at.elapsed();
    let at = std::time::Instant::now();
    let bytes = std::fs::metadata(&tmp_pack.0).at(&tmp_pack.0)?.len();
    // Stored with its index, or not at all: a failed index takes the pack back (the delete takes both).
    upload(cfg, key, &tmp_pack.0).and_then(|()| ranged::store_index(cfg, key, &tmp_idx.0).inspect_err(|_| delete_object(cfg, key)))?;
    let name = data_hash.to_string();
    let (data_path, index_path) = (pack_dir.join(format!("pack-{name}.pack")), pack_dir.join(format!("pack-{name}.idx")));
    {
        let _files = pack_files();
        // The same bytes under another key's marker are already there (a pack's name is its
        // checksum): left as they are, under any request that has them open.
        if !(data_path.exists() && index_path.exists()) {
            std::fs::rename(&tmp_pack.0, &data_path).at(&data_path)?;
            std::fs::rename(&tmp_idx.0, &index_path).at(&index_path)?;
        }
    }
    let o = gix_pack::bundle::write::Outcome {
        index: gix_pack::index::write::Outcome {
            index_version: gix_pack::index::Version::V2,
            index_hash,
            data_hash,
            num_objects: u32::try_from(index.len())?,
        },
        pack_version: gix_pack::data::Version::V2,
        object_hash: gix::hash::Kind::Sha1,
        index_path: Some(index_path),
        data_path: Some(data_path),
        keep_path: None,
    };
    record(cfg, repo, key, &o)?;
    Ok((o, bytes, Stored { written, uploaded: at.elapsed(), entries }))
}

/// A stored pack's time: written and indexed in the cache, then uploaded to R2.
pub(crate) struct Stored {
    written: std::time::Duration,
    uploaded: std::time::Duration,
    pub(crate) entries: Written,
}

impl std::fmt::Display for Stored {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let e = self.entries;
        write!(f, "write and index {:?} ({} copied, {} as deltas, {} whole), upload {:?}", self.written, e.copied, e.deltas, e.whole, self.uploaded)
    }
}

/// Drop the merged packs from this repository's cache once the repack output holds their
/// objects (LANDING #108): without it the cache grows to Σ pushed + Σ repack outputs while R2
/// holds only the live packs. Marker first, so a request that still lists a merged key refills
/// it from R2 (kept there for the gateway's grace period) instead of trusting missing files;
/// then .idx before .pack, so a reader never sees an index without its pack. Open readers keep
/// their mappings. A file a kept pack or the output still names (same checksum) is left alone;
/// a fork's copy is its own hard link (forks::link_from_owner). Also swept: any other key not
/// in the live list whose marker is over a minute old (a fetch that raced an earlier swap
/// refilled it). Whatever is dropped wrongly is refilled from R2 on the next request that lists
/// it. Best-effort: a failure leaves the files in the cache, as before. → bytes freed.
fn drop_merged(cfg: &Cfg, repo: &str, r: &RepackReq, new_name: Option<&str>) -> u64 {
    let name_of = |k: &String| std::fs::read_to_string(marker(cfg, repo, k)).ok().map(|n| n.trim().to_owned());
    let mut keep: HashSet<String> = r.packs.iter().filter(|k| !r.merge.contains(k)).filter_map(name_of).collect();
    keep.extend(new_name.map(str::to_owned));
    // The merged keys, plus any other key no longer live: a fetch that raced an earlier swap
    // refilled it. A marker younger than a minute may be a push not yet in the pack list.
    // Invariant the sweep relies on: a key gets a marker only once its pack is stored in R2
    // (adopt_staged once a live pack list names it, record after fetch_and_index, repack and forks::adopt, link_from_owner from the
    // owner's), so a marker not in the live list is either garbage or refillable from R2.
    let live: HashSet<String> = r.packs.iter().chain([&r.key]).map(|k| k.replace('/', "_")).collect();
    let mut doomed: Vec<PathBuf> = r.merge.iter().map(|k| marker(cfg, repo, k)).collect();
    if let Ok(dir) = std::fs::read_dir(cfg.data.join(repo).join("keys")) {
        let old = |e: &std::fs::DirEntry| e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|a| a.as_secs() > 60));
        doomed.extend(dir.flatten().filter(|e| !live.contains(&*e.file_name().to_string_lossy()) && old(e)).map(|e| e.path()));
    }
    let mut freed = 0;
    for m in doomed {
        let Some(name) = std::fs::read_to_string(&m).ok().map(|n| n.trim().to_owned()) else { continue };
        if !unmark(cfg, repo, &m, &name) || !keep.insert(name.clone()) {
            continue;
        }
        freed += retire_pack(cfg, repo, &name);
    }
    freed
}

fn parse_oids(list: &[String]) -> Vec<ObjectId> {
    list.iter().filter_map(|h| ObjectId::from_hex(h.as_bytes()).ok()).collect()
}

/// The client's shallow commits that are here. upload-pack.c's receive_needs skips a shallow line
/// for an object it doesn't have, never an error: a clone made before a rewrite whose old commits
/// this request's packs don't list (the hidden ones, unless a want or a shallow may need them).
/// The ones skipped are logged: the have walk can't stop at a boundary it can't see, so it walks
/// on below it (bounded by SHALLOW_HISTORY_MAX) and may send what the client already holds.
fn client_shallows(db: &impl Odb, lines: &[String]) -> HashSet<ObjectId> {
    let (here, gone): (Vec<ObjectId>, Vec<ObjectId>) = parse_oids(lines).into_iter().partition(|id| db.exists(id));
    if let Some(first) = gone.first() {
        eprintln!("upload-pack: {} of the client's shallow commits aren't in this view, skipped (first {first})", gone.len());
    }
    here.into_iter().collect()
}

/// How long a cover's follow waits for its flight to be known before ending, to be opened again.
#[cfg(not(test))]
const COVER_FOLLOW_WAIT: std::time::Duration = std::time::Duration::from_secs(60);
#[cfg(test)]
const COVER_FOLLOW_WAIT: std::time::Duration = std::time::Duration::from_millis(400);

/// A cover's flight once it's known, saying `{}` while it isn't (the follow's silence is a cut), or
/// None after COVER_FOLLOW_WAIT, once the follower has gone, or once it's said the flight's job
/// failed before it began (`{"failed"}`).
fn awaited_flight(repo: &str, hash: &str, out: &mut dyn Write) -> Option<Arc<flight::Flight>> {
    use std::time::Instant;
    let t = Instant::now();
    let mut said = Instant::now();
    loop {
        if let Some(f) = flight::find(repo, hash) {
            return Some(f);
        }
        // Its job failed before the flight began: said as the flight's own failure would be.
        if let Some(why) = flight::unflown_why(repo, hash) {
            let line = serde_json::json!({"failed": true, "reason": why});
            out.write_all(format!("{line}\n").as_bytes()).and_then(|()| out.flush()).ok();
            return None;
        }
        if t.elapsed() >= COVER_FOLLOW_WAIT {
            return None;
        }
        if said.elapsed() >= flight::KEEPALIVE {
            if out.write_all(b"{}\n").and_then(|()| out.flush()).is_err() {
                return None;
            }
            said = Instant::now();
        }
        std::thread::sleep(std::time::Duration::from_millis(if cfg!(test) { 10 } else { 200 }));
    }
}

/// Serve one stateless upload-pack round, protocol v0/v1 or v2 (`v2`: the request is the
/// arguments of a v2 `fetch`). `tags` lists the server's annotated tags for `include-tag`;
/// `not`, the oids the request's `deepen-not` refs name (the gateway resolves them), in order.
/// `judge`: the wants the Repo DO couldn't vouch for, and the check they must pass (readable.rs);
/// one that fails is refused as one no pack holds.
#[allow(clippy::too_many_arguments)]
fn upload_pack(cfg: &Cfg, view: &View, repo: &str, body: &[u8], v2: bool, tags: &str, not: Option<&str>, judge: Option<&(readable::Judge, Vec<String>)>, follow: bool, req: tiny_http::Request) {
    let db = match view.odb() {
        Ok(db) => db,
        Err(e) => return respond_json(req, 500, &serde_json::json!({"error": e.to_string()})),
    };
    // The cache answers everything it's asked.
    if let Some(req) = upload_pack_from(cfg, db, &Objects::Cache(view), repo, body, v2, tags, not, judge, follow, req) {
        respond_json(req, 500, &serde_json::json!({"error": "upload-pack left a request from the cache unanswered"}));
    }
}

/// Where an upload-pack's objects are read from.
pub(crate) enum Objects<'a> {
    /// The view's packs, in the cache.
    Cache(&'a View),
    /// The listed packs, by range (by_range.rs `upload_pack`): the cache doesn't hold them all, and
    /// a fetch with haves reads far less than they hold. How long opening their indexes took.
    Range(&'a ranged::Store<'a>, std::time::Duration),
}

impl Objects<'_> {
    /// How long the objects took to be ready: the fill, or the indexes' opening.
    fn took(&self) -> std::time::Duration {
        match self {
            Objects::Cache(v) => v.took,
            Objects::Range(_, opened) => *opened,
        }
    }

    /// What a side-band client is told of the cache.
    fn said(&self) -> String {
        match self {
            Objects::Cache(v) => {
                let took = v.took.as_secs_f64();
                match v.fetched {
                    // Waited on another request's fill of the same packs (their fill locks).
                    0 if took >= 0.5 => format!("filled by another request, waited {took:.1} s"),
                    0 => "warm".to_owned(),
                    n => format!("filled {n} of its packs in {took:.1} s"),
                }
            }
            Objects::Range(store, opened) => {
                let (gets, bytes) = store.cost();
                format!("cold, read by range ({gets} gets of {} KiB, indexes in {:.1} s)", bytes >> 10, opened.as_secs_f64())
            }
        }
    }
}

/// upload-pack from `objects` → the request, unanswered, when the objects are read by range and
/// this request is one the fill answers instead (anything but a fetch with haves, a build past its
/// bounds, a read that failed), before any byte of it is sent.
#[allow(clippy::too_many_arguments)]
pub(crate) fn upload_pack_from(cfg: &Cfg, db: impl Odb, objects: &Objects, repo: &str, body: &[u8], v2: bool, tags: &str, not: Option<&str>, judge: Option<&(readable::Judge, Vec<String>)>, follow: bool, req: tiny_http::Request) -> Option<tiny_http::Request> {
    // Timed from here, after the view's fill (logged by ensure_packs when it cost anything).
    let timer = std::time::Instant::now();
    let fail = |req: tiny_http::Request, status: u16, e: String| {
        respond_json(req, status, &serde_json::json!({"error": e}));
        None
    };
    // A request git's own server refuses gets its `ERR` line, which git prints as
    // "remote error: <msg>".
    let refuse = |req: tiny_http::Request, msg: &str| {
        let ctype = tiny_http::Header::from_bytes("content-type", "application/x-git-upload-pack-result").unwrap();
        answer(req, tiny_http::Response::from_data(githost_wire::pkt(format!("ERR {msg}\n").as_bytes())).with_header(ctype));
        None
    };
    let parsed = if v2 {
        githost_wire::v2_request(body).and_then(|r| githost_wire::upload_request_v2(&r.args))
    } else {
        githost_wire::upload_request(body)
    };
    let parsed = match parsed {
        Ok(p) => p,
        Err(e) => return fail(req, 400, e.to_string()),
    };
    let caps: HashSet<&str> = parsed.capabilities.iter().map(String::as_str).collect();
    let detailed = caps.contains("multi_ack_detailed");
    let multi = detailed || caps.contains("multi_ack");
    let max = if v2 || caps.contains("side-band-64k") {
        githost_wire::SIDEBAND_64K_MAX
    } else if caps.contains("side-band") {
        githost_wire::SIDEBAND_MAX
    } else {
        0
    };
    let relative = parsed.deepen_relative || caps.contains("deepen-relative");
    let mut deepen = match parsed.deepen.as_deref() {
        None => None,
        Some(d) => {
            let n = d.strip_prefix("deepen ").and_then(|n| n.parse::<u32>().ok()).filter(|&n| n > 0);
            let t = d.strip_prefix("deepen-since ").and_then(|t| t.parse::<i64>().ok());
            match (n, t) {
                (Some(n), _) if relative => Some(Deepen::Relative(n)),
                (Some(n), _) => Some(Deepen::Depth(n)),
                (_, Some(t)) => Some(Deepen::Since(t)),
                _ => return fail(req, 400, format!("unsupported {d:?}")),
            }
        }
    };
    if !parsed.deepen_not.is_empty() {
        let oids = parse_oids(&not.unwrap_or("").split(',').filter(|o| !o.is_empty()).map(str::to_owned).collect::<Vec<_>>());
        if oids.len() != parsed.deepen_not.len() {
            return fail(req, 400, "deepen-not without its resolved refs (x-githost-deepen-not)".into());
        }
        deepen = match deepen {
            None => Some(Deepen::Not { not: oids, since: None }),
            Some(Deepen::Since(t)) => Some(Deepen::Not { not: oids, since: Some(t) }),
            // upload-pack.c: a depth and a rev-list deepening can't be asked for together.
            Some(_) => return refuse(req, "git upload-pack: deepen and deepen-since (or deepen-not) cannot be used together"),
        };
    }
    let filter = match filter::parse(parsed.filter.as_deref()) {
        Ok(f) => f,
        Err(filter::Refused(msg)) => return refuse(req, &msg),
    };
    let tags = if caps.contains("include-tag") {
        tags.split(',')
            .filter_map(|p| p.split_once(':'))
            .filter_map(|(t, p)| Some((ObjectId::from_hex(t.as_bytes()).ok()?, ObjectId::from_hex(p.as_bytes()).ok()?)))
            .collect()
    } else {
        Vec::new()
    };
    let wants = parse_oids(&parsed.wants);
    // git's own refusal, while it can still be one: past the headers a failure only cuts the body.
    // Every pack the request lists is here (View::of), so what isn't found isn't stored.
    if let Some(id) = wants.iter().find(|id| !db.exists(id)) {
        return refuse(req, &format!("upload-pack: not our ref {id}"));
    }
    if let Some(id) = judge.and_then(|(j, ids)| j.refused(ids)) {
        return refuse(req, &format!("upload-pack: not our ref {id}"));
    }
    let spec = FetchSpec {
        wants,
        common: parse_oids(&parsed.haves).into_iter().filter(|id| db.exists(id)).collect(),
        client_shallow: client_shallows(&db, &parsed.shallow),
        deepen,
        filter,
        tags,
    };
    // By range, a fetch with haves and nothing narrower: it reads what the client lacks, mostly a few
    // commits'. A clone reads every object (stored packs and covers serve those), and a deepening,
    // a filter or a shallow client's history walk reads further than its haves suggest.
    let ranged = match objects {
        Objects::Cache(_) => None,
        Objects::Range(store, _) => Some(*store),
    };
    if ranged.is_some() && (spec.common.is_empty() || spec.deepen.is_some() || !spec.filter.is_none() || !spec.client_shallow.is_empty()) {
        return Some(req);
    }
    let mut built = Built::default();
    let walking = std::time::Instant::now();
    let shallow = match &spec.deepen {
        Some(d) => match shallow_walk(&db, &spec, d) {
            Ok(s) => Some(s),
            Err(e) => return fail(req, 500, e.to_string()),
        },
        None => None,
    };
    let shallow_walked = walking.elapsed();
    let shallow_lines = |out: &mut Vec<u8>| {
        if let Some(sh) = &shallow {
            for id in &sh.shallow {
                githost_wire::push_pkt(out, format!("shallow {id}\n").as_bytes());
            }
            for id in &sh.unshallow {
                githost_wire::push_pkt(out, format!("unshallow {id}\n").as_bytes());
            }
        }
    };

    let mut head = Vec::new();
    let send_pack;
    if v2 {
        if !parsed.done {
            githost_wire::push_pkt(&mut head, b"acknowledgments\n");
            for id in &spec.common {
                githost_wire::push_pkt(&mut head, format!("ACK {id}\n").as_bytes());
            }
            if spec.common.is_empty() {
                githost_wire::push_pkt(&mut head, b"NAK\n");
                head.extend_from_slice(githost_wire::FLUSH);
            } else {
                githost_wire::push_pkt(&mut head, b"ready\n");
                head.extend_from_slice(b"0001");
            }
        }
        send_pack = parsed.done || !spec.common.is_empty();
        if send_pack {
            if shallow.is_some() {
                githost_wire::push_pkt(&mut head, b"shallow-info\n");
                shallow_lines(&mut head);
                head.extend_from_slice(b"0001");
            }
            githost_wire::push_pkt(&mut head, b"packfile\n");
        }
    } else {
        // Stateless v0: every round repeats the shallow section when deepening, and a request
        // without a negotiation section (wants and deepen only) gets nothing else.
        if shallow.is_some() {
            shallow_lines(&mut head);
            head.extend_from_slice(githost_wire::FLUSH);
        }
        if !parsed.negotiating {
            let ctype = tiny_http::Header::from_bytes("content-type", "application/x-git-upload-pack-result").unwrap();
            answer(req, tiny_http::Response::from_data(head).with_header(ctype));
            return None;
        }
        for (i, id) in spec.common.iter().enumerate() {
            if detailed {
                githost_wire::push_pkt(&mut head, format!("ACK {id} common\n").as_bytes());
            } else if multi {
                githost_wire::push_pkt(&mut head, format!("ACK {id} continue\n").as_bytes());
            } else if i == 0 {
                githost_wire::push_pkt(&mut head, format!("ACK {id}\n").as_bytes());
            }
        }
        send_pack = parsed.done;
        if !parsed.done {
            if spec.common.is_empty() || multi {
                githost_wire::push_pkt(&mut head, b"NAK\n");
            }
        } else {
            match spec.common.last() {
                Some(last) if multi => githost_wire::push_pkt(&mut head, format!("ACK {last}\n").as_bytes()),
                Some(_) => {}
                None => githost_wire::push_pkt(&mut head, b"NAK\n"),
            }
        }
    }
    let ctype = tiny_http::Header::from_bytes("content-type", "application/x-git-upload-pack-result").unwrap();
    if !send_pack {
        answer(req, tiny_http::Response::from_data(head).with_header(ctype));
        return None;
    }
    // By range, the pack is built whole before anything is answered, under a fetch's permit, so that
    // one that can't be (past FETCH_BYTES, past its store's gets, a get that failed) is still the
    // fill's to answer. It's a few commits' objects: a fetch's own memory, and its weight in the
    // permit.
    let mut prebuilt: Option<(Vec<u8>, flight::Permit)> = None;
    if let Some(store) = ranged {
        let permit = match flight::fetches().admit(flight::FETCH_WEIGHT, cfg.wait) {
            Ok(p) => p,
            Err(busy) => {
                eprintln!("engine: upload-pack {repo}: {busy}; {}", flight::line());
                return refuse(req, &busy.to_string());
            }
        };
        let mut out = Capped(Vec::new(), FETCH_BYTES_BY_RANGE);
        let made = write_pack(&db, &spec, None, &mut out, &mut built);
        match (made, store.failure()) {
            (Ok(()), None) => prebuilt = Some((out.0, permit)),
            (made, failed) => {
                let why = failed.map(str::to_owned).or_else(|| made.err().map(|e| e.to_string())).unwrap_or_default();
                let (gets, bytes) = store.cost();
                eprintln!("upload-pack {repo}: not by range ({why}; {gets} gets of {bytes} bytes, {:?}): filled instead", timer.elapsed());
                return Some(req);
            }
        }
    }
    // The gate and the flights (flight.rs), before any byte of the answer: a request the gate turns
    // away still gets git's own refusal. A whole clone that no path-restricted reader asks for
    // shares its build with every other of the same wants from the same packs (the view's names:
    // what the pack holds). Anything that narrows or thins the pack builds alone.
    let pack_dir = match objects {
        Objects::Cache(v) => Some(v.objects().join("pack")),
        Objects::Range(..) => None,
    };
    let clone = spec.common.is_empty();
    // Borrowed grants (a fork's base's packs) read under this request's own grant: never shared.
    let whole = shares_a_flight(&spec, judge.is_some() || !cfg.grants.is_empty());
    let plan = flight::Plan {
        repo: repo.to_owned(),
        r2: follow,
        key: pack_dir.as_deref().filter(|_| whole).map(|d| flight::key(repo, &view_packs(d), &spec.wants, &spec.tags)),
        // Built already, its memory held by its own permit: the pack, its size known.
        weight: match (&prebuilt, &pack_dir) {
            (Some(_), _) => 0,
            (None, Some(d)) if clone => flight::build_weight(flight::objects_in(d)),
            _ => flight::FETCH_WEIGHT,
        },
        bytes: match (&prebuilt, &pack_dir) {
            (Some((p, _)), _) => p.len() as u64,
            (None, Some(d)) if clone => flight::pack_bytes(d),
            _ => flight::FETCH_BYTES,
        },
        cap: cfg.wait,
        fetch: !clone,
    };
    if plan.fetch && prebuilt.is_none() {
        built.admitted = Some((plan.weight, cfg.wait));
    }
    // Followed from R2 (program clone-via-r2.md): the parts are planned from the estimate, with no
    // ceiling (flight.rs part_size): a pack of any size is 40 parts at most.
    let size = flight::part_size(plan.bytes);
    // A flight's file needs its pack's bytes on the disk beside the cache: other repositories'
    // folders go first (least recently used), so it needn't be built in memory (an R2 flight, at
    // its uploads' pace) or alone (a local one, its permit held at its client's pace).
    // One that will join a flight already held needs none (eng-load).
    if (plan.r2 || plan.key.is_some()) && !plan.key.as_deref().is_some_and(|k| flight::held(k, plan.r2)) {
        evict::make_room_to(cfg, repo, Some(flight::room_for(plan.bytes)));
    }
    let waiting = std::time::Instant::now();
    let start = match flight::begin(plan) {
        Ok(s) => s,
        Err(busy) => {
            eprintln!("engine: upload-pack {repo}: {busy}; {}", flight::line());
            return refuse(req, &busy.to_string());
        }
    };
    let waited = waiting.elapsed();
    let how = format!("{start:?}");
    // Built alone (no room for a flight's file, even after eviction): streamed in the answer as
    // before flights, with no flight header, which RepoService reads as a stream.
    if follow && !matches!(start, flight::Start::Alone(..)) {
        // A side-band client is told where the time went before the pack, as a streamed answer's
        // Opening tells it; the first byte's time is RepoService's to say, as it follows the parts.
        let mut head = head;
        if max > 0 {
            let mut band = vec![2u8];
            band.extend_from_slice(format!("{}; pack followed from storage\n", engine_line(&start, &objects.said(), waited, "")).as_bytes());
            githost_wire::push_pkt(&mut head, &band);
        }
        let said = objects.said();
        fly(
            cfg,
            start,
            &head,
            max,
            size,
            req,
            |w| match &prebuilt {
                Some((pack, _)) => Ok(w.write_all(pack)?),
                None => write_pack(&db, &spec, shallow.as_ref(), w, &mut built),
            },
            |built_line| {
                let (wants, common) = (spec.wants.len(), spec.common.len());
                eprintln!("upload-pack {repo}: {built_line}, {wants} wants, {common} common, in {:?}: view {:?} ({said}), gate {waited:?}, {how}, shallow {shallow_walked:?}; {}", timer.elapsed(), objects.took(), flight::line());
            },
        );
        return None;
    }

    // The pack streams back in this response as it is written, after the protocol lines before it
    // (`x-githost-pack-stream`: their length; the gateway frames the rest in side-band). Writing it
    // to R2 first and answering only once it was all stored left git with no byte for as long as a
    // large clone took to build: minutes, and a client that looked hung. The response is written
    // here, chunk by chunk, and memory holds one 64 KiB chunk. Its head waits for the pack's first
    // byte (the count, a second or two, or a flight's leader's), so that a side-band client is told,
    // before the pack, where this request's time went (`Opening`).
    let line = (max > 0).then(|| engine_line(&start, &objects.said(), waited, unshared_because(&spec, judge.is_some(), !cfg.grants.is_empty())));
    let opening = Opening::new(writer(req), head, max, line, waiting + waited);
    let (ran, bytes) = std::thread::scope(|s| {
        // Past OPEN_AFTER with no pack byte (a long count, a leader still in the gate), the answer
        // opens anyway: nothing between git and here waits on a head that waits on the count.
        s.spawn(|| opening.open_after(OPEN_AFTER));
        let mut out = Tally(&opening, 0);
        // Run even when the answer can't be written: a flight this request leads has readers of its own.
        let ran = start
            .run(&mut out, |w| match &prebuilt {
                Some((pack, _)) => Ok(w.write_all(pack)?),
                None => write_pack(&db, &spec, shallow.as_ref(), w, &mut built),
            })
            .and_then(|()| Ok(out.flush()?));
        opening.finish();
        (ran, out.1)
    });
    let sent = ran.and_then(|()| Ok(opening.open(false)?));
    // One line a pack, sent or not, with where its time went: the view (the fill, on a cold
    // engine), the walk, the count and the write. A clone that stalls is otherwise silent until it
    // fails (githost.ai, 2026-12-16: githost/program's clones queued for minutes with no line at
    // all), and a slow one says which part was slow.
    let (wants, common) = (spec.wants.len(), spec.common.len());
    let phases = format!("view {:?} ({}), gate {waited:?}, {how}, shallow {shallow_walked:?}, {built}, {bytes} bytes; {}", objects.took(), objects.said(), flight::line());
    match sent {
        Ok(()) => {
            eprintln!("upload-pack {repo}: sent, {wants} wants, {common} common, in {:?}: {phases}", timer.elapsed());
            opening.end(true);
        }
        Err(e) => {
            eprintln!("engine: upload-pack {repo}: {e} ({wants} wants, {common} common, after {:?}: {phases})", timer.elapsed());
            opening.end(false);
        }
    }
    None
}

/// The most a fetch built by range may be: past it, the fill answers (the pack is held whole in
/// memory before it's answered, under a fetch's weight).
const FETCH_BYTES_BY_RANGE: usize = flight::FETCH_BYTES as usize;

/// A pack built in memory, at most its bound: a write past it fails.
struct Capped(Vec<u8>, usize);

impl Write for Capped {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        if self.0.len() + b.len() > self.1 {
            return Err(std::io::Error::other(format!("a pack past {} bytes", self.1)));
        }
        self.0.extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// What a side-band client is told of where its request's time went before the pack: the cache's
/// fill, the gate, and the flight (`unshared`: why an unshared build is alone).
fn engine_line(start: &flight::Start, cache: &str, waited: std::time::Duration, unshared: &str) -> String {
    let alone = match start {
        flight::Start::Alone(_, flight::Alone::Unshared) => format!("alone ({unshared})"),
        flight::Start::Alone(_, why) => format!("alone ({why})"),
        flight::Start::Lead(..) => "led".to_owned(),
        flight::Start::Follow(_) => "joined".to_owned(),
    };
    format!("githost engine {}: cache {cache}; gate {:.1} s; flight {alone}", engine_label(), waited.as_secs_f64())
}

/// Why a pack isn't one a flight shares (`shares_a_flight`), in the progress line's words.
fn unshared_because(spec: &FetchSpec, restricted: bool, borrowed: bool) -> &'static str {
    if restricted {
        "a restricted reader"
    } else if borrowed {
        "a fork's borrowed packs"
    } else if !spec.common.is_empty() {
        "a fetch with haves"
    } else if !spec.client_shallow.is_empty() || spec.deepen.is_some() {
        "shallow"
    } else if !spec.filter.is_none() {
        "a filter"
    } else {
        "not shared"
    }
}

/// How long an answer waits for its pack's first byte before it opens without it (`Opening`).
const OPEN_AFTER: std::time::Duration = std::time::Duration::from_secs(10);

/// An upload-pack's answer, opened at the pack's first byte, or at OPEN_AFTER without one: the
/// status and headers, the protocol lines (`head`), and with side-band (`max` > 0) one progress
/// line (band 2, which git prints as "remote: ...") saying where this request's time went: the
/// fill, the gate, the flight, and the build to the first byte. Only this request's own: anyone
/// cloning a public repository reads it.
struct Opening {
    state: Mutex<OpeningState>,
    /// Told when the pack is done (`finish`), so `open_after` stops waiting.
    done: std::sync::Condvar,
}

struct OpeningState {
    socket: Option<Box<dyn Write + Send>>,
    out: Option<std::io::BufWriter<Chunked<Box<dyn Write + Send>>>>,
    head: Vec<u8>,
    max: usize,
    line: Option<String>,
    /// When the gate let the build (or the flight) go.
    admitted: std::time::Instant,
    finished: bool,
}

impl OpeningState {
    /// Write the status, headers and head, once; `early`: before the pack's first byte.
    fn open(&mut self, early: bool) -> std::io::Result<()> {
        let Some(mut socket) = self.socket.take() else { return Ok(()) };
        let mut head = std::mem::take(&mut self.head);
        if let Some(line) = self.line.take() {
            let after = self.admitted.elapsed().as_secs_f64();
            let first = if early { format!("no pack byte yet {after:.1} s after it") } else { format!("first pack byte {after:.1} s after it") };
            let mut band = vec![2u8];
            band.extend_from_slice(format!("{line}; {first}\n").as_bytes());
            githost_wire::push_pkt(&mut head, &band);
        }
        let max = self.max;
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Type: application/x-git-upload-pack-result\r\nx-githost-pack-stream: {}\r\nx-githost-sideband: {max}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            head.len()
        )?;
        let mut out = Chunked::buffered(socket);
        let wrote = out.write_all(&head).and_then(|()| out.flush());
        self.out = Some(out);
        wrote
    }
}

impl Opening {
    fn new(socket: Box<dyn Write + Send>, head: Vec<u8>, max: usize, line: Option<String>, admitted: std::time::Instant) -> Opening {
        let state = OpeningState { socket: Some(socket), out: None, head, max, line, admitted, finished: false };
        Opening { state: Mutex::new(state), done: std::sync::Condvar::new() }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, OpeningState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Open it, if it isn't yet.
    fn open(&self, early: bool) -> std::io::Result<()> {
        self.lock().open(early)
    }

    /// Wait until the pack is done or `after` has passed; then, if no pack byte has opened it, open.
    fn open_after(&self, after: std::time::Duration) {
        let t = std::time::Instant::now();
        let mut s = self.lock();
        while !s.finished && t.elapsed() < after {
            s = self.done.wait_timeout(s, after.saturating_sub(t.elapsed())).unwrap_or_else(|e| e.into_inner()).0;
        }
        if !s.finished {
            // A failed write is the pack's to find: its next write fails the same way.
            s.open(true).ok();
        }
    }

    /// The pack is done, sent or not: `open_after` stops waiting.
    fn finish(&self) {
        self.lock().finished = true;
        self.done.notify_all();
    }

    /// End the body (`Chunked::end`), opened first if nothing was written.
    fn end(&self, whole: bool) {
        let mut s = self.lock();
        let opened = s.open(false).is_ok();
        if let Some(out) = s.out.take() {
            Chunked::end(out, whole && opened);
        }
    }
}

impl Write for &Opening {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        let mut s = self.lock();
        s.open(false)?;
        s.out.as_mut().map_or(Ok(0), |o| o.write(b))
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self.lock().out.as_mut() {
            Some(o) => o.flush(),
            None => Ok(()),
        }
    }
}

/// A short label of this engine, the same for its life and across its restarts on one host: which
/// reader served a request, said without naming it (a hash of the host name, 4 hex digits).
fn engine_label() -> &'static str {
    static LABEL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    LABEL.get_or_init(|| {
        use std::hash::{Hash, Hasher};
        let host = std::env::var("HOSTNAME").ok().or_else(|| std::fs::read_to_string("/etc/hostname").ok()).unwrap_or_default();
        let mut h = std::collections::hash_map::DefaultHasher::new();
        host.trim().hash(&mut h);
        format!("{:04x}", h.finish() & 0xffff)
    })
}

/// Whether a fetch's pack is the same for every request of its wants (flight.rs): a whole clone,
/// with nothing in common, nothing shallow, no filter, and no path-restricted reader (`restricted`,
/// a `judge`), whose pack mustn't be one built for, or read by, anyone else.
fn shares_a_flight(spec: &FetchSpec, restricted: bool) -> bool {
    spec.common.is_empty() && spec.client_shallow.is_empty() && spec.deepen.is_none() && spec.filter.is_none() && !restricted
}

/// The packs a view holds, by name (`pack-<checksum>`): what a pack built from it can hold.
fn view_packs(pack_dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(pack_dir) else { return Vec::new() };
    entries.flatten().filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".pack")).map(str::to_owned)).collect()
}

/// An R2 flight's answer (flight.rs, program clone-via-r2.md): the protocol lines, with the flight's
/// hash and part plan in headers, then the response ends; the pack is read from R2. Leading, this
/// request's thread then builds it into the flight's file while its part writer stores the parts.
#[allow(clippy::too_many_arguments)]
fn fly(cfg: &Cfg, start: flight::Start, head: &[u8], max: usize, size: u64, req: tiny_http::Request, build: impl FnOnce(&mut dyn Write) -> Res<()>, log: impl FnOnce(&str)) {
    let hash = start.hash().to_owned();
    let mut socket = writer(req);
    let headed = write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Type: application/x-git-upload-pack-result\r\nx-githost-pack-stream: {}\r\nx-githost-sideband: {max}\r\nx-githost-flight: {hash}\r\nx-githost-flight-plan: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        head.len(),
        flight::plan_header(size),
        head.len()
    )
    .and_then(|()| socket.write_all(head))
    .and_then(|()| socket.flush());
    drop(socket);
    // Built whether or not the head reached its client: a retried head joins this flight.
    let flown = start.fly(&GatewayParts(cfg, None), size, build);
    match (headed, flown) {
        (_, Err(e)) => log(&format!("flight {hash} failed: {e}")),
        (Err(e), Ok(())) => log(&format!("flight {hash} stored, its head not sent ({e})")),
        (Ok(()), Ok(())) => log(&format!("flight {hash} answered")),
    }
}

/// An R2 flight's parts through the gateway's egress: `/internal/flights/<repo>/<hash>/<n>`, one put
/// each, or past PART a multipart upload of PART pieces (`…/<n>/uploads`), streamed from the
/// flight's file; the last says the pack's total and trailer.
/// A cover's (`cover`, its prefix `<repo>/cover-<name>`) go to `/internal/packs/<prefix>/<n>`
/// instead, lasting: never deleted here, nor failed-marked, since its job reports how it ended and
/// RepoDomain owns its parts (program cover-flight.md).
pub(crate) struct GatewayParts<'a>(pub(crate) &'a Cfg, pub(crate) Option<&'a str>);

impl GatewayParts<'_> {
    fn url(&self, repo: &str, hash: &str, name: &str) -> String {
        match self.1 {
            Some(prefix) => format!("{}/internal/packs/{prefix}/{name}", self.0.gateway),
            None => format!("{}/internal/flights/{repo}/{hash}/{name}", self.0.gateway),
        }
    }
}

impl flight::Parts for GatewayParts<'_> {
    fn put(&self, repo: &str, hash: &str, part: flight::Part<'_>) -> Res<u64> {
        let flight::Part { n, body: src, start, len, last, growing } = part;
        let base = self.url(repo, hash, &n.to_string());
        let egress = |r: ureq::RequestBuilder<ureq::typestate::WithBody>| r.header("x-githost-egress", &self.0.egress);
        // The last part says the pack's total and trailer, for its followers: on its put, or on the
        // start of its multipart upload, whose metadata the object keeps.
        let finish = |r: ureq::RequestBuilder<ureq::typestate::WithBody>| match last {
            Some(f) => r.header("x-githost-flight-total", &f.total.to_string()).header("x-githost-flight-trailer", &f.trailer),
            None => r,
        };
        /// The pack from `at`, `left` bytes of it: a part's or a piece's range, streamed from the
        /// flight's file or (fileless) its spool.
        struct At<'f> {
            src: &'f flight::Body<'f>,
            at: u64,
            left: u64,
        }
        impl Read for At<'_> {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let take = (buf.len() as u64).min(self.left) as usize;
                if take == 0 {
                    return Ok(0);
                }
                let n = self.src.read_at(&mut buf[..take], self.at)?;
                if n == 0 {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                self.at += n as u64;
                self.left -= n as u64;
                Ok(n)
            }
        }
        // Once more, after a pause, on a failure that may pass: one put in forty shouldn't cost the
        // clone. A fileless flight's piece is still held for it: let go only once it's stored.
        fn once_more<T>(send: impl Fn() -> Res<T>) -> Res<T> {
            match send() {
                Err(e) if e.downcast_ref::<ureq::Error>().is_some_and(|u| matches!(u, ureq::Error::StatusCode(s) if *s < 500)) => Err(e),
                Err(_) => {
                    thread::sleep(std::time::Duration::from_secs(1));
                    send()
                }
                Ok(t) => Ok(t),
            }
        }
        let put = |url: &str, at: u64, left: u64| -> Res<String> {
            let r = egress(gateway_http().put(url)).header("content-length", &left.to_string());
            let r = if url == base { finish(r) } else { r };
            Ok(r.send(ureq::SendBody::from_reader(&mut At { src, at, left }))?.body_mut().read_to_string()?)
        };
        if !growing && len <= flight::PIECE {
            return once_more(|| put(&base, start, len)).map(|_| len);
        }
        // Past one request's body: one object still, a multipart upload of PIECE pieces, each read
        // from the file as it goes up (flight.rs PIECE). Aborted on a failure; R2's lifecycle rule
        // takes one a crash left.
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Started {
            upload_id: String,
        }
        let started: Started = serde_json::from_str(&once_more(|| Ok(finish(egress(gateway_http().post(format!("{base}/uploads")))).send_empty()?.body_mut().read_to_string()?))?)?;
        let up = format!("{base}/uploads/{}", started.upload_id);
        let stored = (|| -> Res<u64> {
            let (mut pieces, mut off): (Vec<serde_json::Value>, u64) = (Vec::new(), 0);
            // PIECE each, the rest last (R2's rule). Growing, each once it's built: the build's end
            // makes the piece it's in the last, and the part that long.
            while off < len {
                let want = flight::PIECE.min(len - off);
                let have = if growing { src.wait(start + off + want)? - (start + off) } else { want };
                if have == 0 {
                    break;
                }
                let url = format!("{up}/{}", pieces.len() + 1);
                pieces.push(serde_json::from_str(&once_more(|| put(&url, start + off, have))?)?);
                src.release(start + off + have);
                off += have;
                if have < want {
                    break;
                }
            }
            if off == 0 {
                return Err(format!("part {n} is empty").into());
            }
            let len = off;
            // With the part's length, so a retry whose first try completed but lost its answer
            // finds the stored object and succeeds (egress.ts objectCall).
            let body = serde_json::to_vec(&pieces)?;
            once_more(|| {
                let r = egress(gateway_http().post(format!("{up}/complete"))).header("content-type", "application/json");
                Ok(r.header("x-githost-length", &len.to_string()).send(&body[..])?)
            })?;
            Ok(len)
        })();
        if stored.is_err() {
            gateway_http().delete(&up).header("x-githost-egress", &self.0.egress).call().ok();
        }
        stored
    }

    fn failed(&self, repo: &str, hash: &str, reason: &str) -> Res<()> {
        if self.1.is_some() {
            return Ok(());
        }
        gateway_http().put(self.url(repo, hash, "failed")).header("x-githost-egress", &self.0.egress).send(reason.as_bytes())?;
        Ok(())
    }

    fn end(&self, repo: &str, hash: &str, f: &flight::Finish) -> Res<()> {
        // A cover's clones take its end from its report (RepoDomain), never from R2.
        if self.1.is_some() {
            return Ok(());
        }
        let body = serde_json::json!({"total": f.total, "trailer": f.trailer, "parts": f.parts}).to_string();
        let put = || -> Res<()> {
            let r = gateway_http().put(self.url(repo, hash, "end")).header("x-githost-egress", &self.0.egress);
            r.header("x-githost-flight-total", &f.total.to_string()).header("x-githost-flight-trailer", &f.trailer).send(body.as_bytes())?;
            Ok(())
        };
        put().or_else(|_| {
            thread::sleep(std::time::Duration::from_secs(1));
            put()
        })
    }

    fn delete(&self, repo: &str, hash: &str, parts: u32) -> Res<()> {
        if self.1.is_some() {
            return Ok(());
        }
        for name in (0..parts).map(|n| n.to_string()).chain(["failed".to_owned(), "end".to_owned()]) {
            match gateway_http().delete(self.url(repo, hash, &name)).header("x-githost-egress", &self.0.egress).call() {
                Ok(_) | Err(ureq::Error::StatusCode(404)) => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }
}

/// A writer that counts the bytes written through it.
struct Tally<W: Write>(W, u64);

impl<W: Write> Write for Tally<W> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        let n = self.0.write(b)?;
        self.1 += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}

/// HTTP/1.1 chunked transfer, each write one chunk, sent at once.
struct Chunked<W: Write>(W);

impl<W: Write> Chunked<W> {
    fn buffered(w: W) -> std::io::BufWriter<Self> {
        std::io::BufWriter::with_capacity(1 << 16, Chunked(w))
    }

    /// End the body: `whole`, with the last chunk; else with a line that is no chunk's size, which
    /// the reader takes as a broken body at once. tiny_http keeps the connection open after its
    /// writer is dropped, so a body that just stopped would leave the reader waiting for ever.
    fn end(out: std::io::BufWriter<Self>, whole: bool) {
        if let Ok(mut c) = out.into_inner() {
            let last: &[u8] = if whole { b"0\r\n\r\n" } else { b"!cut short\r\n\r\n" };
            c.0.write_all(last).and_then(|()| c.0.flush()).ok();
        }
    }
}

impl<W: Write> Write for Chunked<W> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        if b.is_empty() {
            return Ok(0);
        }
        write!(self.0, "{:x}\r\n", b.len())?;
        self.0.write_all(b)?;
        self.0.write_all(b"\r\n")?;
        self.0.flush()?;
        Ok(b.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}

/// A process-unique id for temporary keys: time, pid and a counter.
pub(crate) fn unique_id() -> String {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("{t:x}-{:x}-{:x}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}


#[cfg(test)]
mod read_commands_tests {
    use super::{read_commands, TooManyCommands, MAX_REF_UPDATES};

    fn body(n: usize, name_pad: usize, options: &[&str]) -> Vec<u8> {
        let z = "0".repeat(40);
        let mut b = Vec::new();
        let mut pkt = |s: &str| {
            b.extend_from_slice(format!("{:04x}", s.len() + 4).as_bytes());
            b.extend_from_slice(s.as_bytes());
        };
        for i in 0..n {
            let caps = if i > 0 { "" } else if options.is_empty() { "\0report-status side-band-64k" } else { "\0report-status push-options" };
            pkt(&format!("{z} b9ef8041c5e2539355464ed67e151904f836981a refs/heads/{}{i:06}{caps}\n", "x".repeat(name_pad)));
        }
        let mut b = { b.extend_from_slice(b"0000"); b };
        for o in options {
            b.extend_from_slice(format!("{:04x}{o}\n", o.len() + 5).as_bytes());
        }
        if !options.is_empty() {
            b.extend_from_slice(b"0000");
        }
        b.extend_from_slice(b"PACK");
        b
    }

    #[test]
    fn reads_the_cap_in_linear_time() {
        // Parsed only at the flush: 5,000 commands used to take minutes (a full parse per line).
        let b = body(MAX_REF_UPDATES, 0, &[]);
        let t = std::time::Instant::now();
        let c = read_commands(&mut &b[..]).unwrap();
        assert_eq!(c.commands.len(), MAX_REF_UPDATES);
        assert_eq!(c.capabilities, ["report-status", "side-band-64k"]);
        assert_eq!(&b[c.consumed..], b"PACK");
        assert!(t.elapsed() < std::time::Duration::from_secs(5), "{:?}", t.elapsed());
    }

    #[test]
    fn push_options_follow_the_first_flush() {
        let b = body(3, 0, &["title=x", "topic=y"]);
        let c = read_commands(&mut &b[..]).unwrap();
        assert_eq!(c.commands.len(), 3);
        assert_eq!(c.options, ["title=x", "topic=y"]);
        assert_eq!(&b[c.consumed..], b"PACK");
    }

    #[test]
    fn refuses_one_update_past_the_cap_with_its_capabilities() {
        let b = body(MAX_REF_UPDATES + 1, 0, &[]);
        let e = read_commands(&mut &b[..]).unwrap_err();
        let t = e.downcast_ref::<TooManyCommands>().expect("TooManyCommands");
        assert_eq!(t.capabilities, ["report-status", "side-band-64k"]);
        assert_eq!(e.to_string(), "this host accepts at most 5000 ref updates in one push");
    }

    #[test]
    fn refuses_a_list_over_1_mib() {
        // 4,000 commands with 200-byte names: under the count, over the bytes.
        let b = body(4_000, 200, &[]);
        let e = read_commands(&mut &b[..]).unwrap_err();
        assert_eq!(e.to_string(), "this host accepts at most 1024 KiB of ref update commands in one push");
        assert!(!e.downcast_ref::<TooManyCommands>().unwrap().capabilities.is_empty());
    }
}

#[cfg(test)]
mod drop_merged_tests {
    use super::*;

    /// A reader that connects, asks for a large response and never reads it: once its connection
    /// has upload-pack's send timeout, the write fails after making no progress for SEND_STALL, the
    /// request's thread ends, and a pack retired while it was streaming goes with it.
    #[test]
    fn a_stalled_reader_releases_its_thread_and_the_retires_it_held() {
        let data = std::env::temp_dir().join(format!("stalled-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        put(&cfg, r, &k("old"), "abab");
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let mut client = std::net::TcpStream::connect(addr).unwrap();
        client.write_all(b"POST /repos/r/upload-pack HTTP/1.1\r\nHost: e\r\nContent-Length: 0\r\n\r\n").unwrap();
        let (serve_cfg, done) = (cfg.clone(), std::sync::mpsc::channel());
        let serving = thread::spawn(move || {
            let req = server.recv().unwrap();
            // As upload-pack: the send timeout set, the packs held while the response streams.
            let set = send_stall_timeout(*req.remote_addr().unwrap(), SEND_STALL);
            let using = Using::new(&serve_cfg, r);
            let mut socket = req.into_writer();
            let chunk = vec![0u8; 1 << 16];
            let started = std::time::Instant::now();
            let failed = (0..(1 << 14)).find_map(|_| socket.write_all(&chunk).and_then(|()| socket.flush()).err());
            drop(using);
            done.0.send((set, failed.is_some(), started.elapsed())).unwrap();
        });
        // The response is streaming, and the pack is retired under it: held, not deleted.
        thread::sleep(std::time::Duration::from_millis(300));
        assert!(unmark(&cfg, r, &marker(&cfg, r, &k("old")), "abab"));
        retire_pack(&cfg, r, "abab");
        let pack = objects_dir(&cfg, r).join("pack/pack-abab.pack");
        assert!(pack.exists(), "held while the response streams");
        let (set, failed, took) = done.1.recv_timeout(std::time::Duration::from_secs(30)).expect("the stalled write never failed");
        assert!(set, "the connection's send timeout was set");
        assert!(failed, "the stalled write fails");
        assert!(took < std::time::Duration::from_secs(20), "within a few stall timeouts: {took:?}");
        serving.join().unwrap();
        assert!(!pack.exists(), "the retire it held goes once the request ends");
        drop(client);
        std::fs::remove_dir_all(data).ok();
    }

    /// One request to upload-pack's port, answered by `serve`: its status, and its body or why
    /// reading it failed. A body nobody ends would fail the test by the client's own timeout.
    fn asked(body: &str, serve: impl FnOnce(tiny_http::Request) + Send + 'static) -> (u16, Result<String, String>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/repos/r/upload-pack", server.server_addr().to_ip().unwrap());
        let (over, until) = std::sync::mpsc::channel::<()>();
        let serving = thread::spawn(move || {
            serve(server.recv().unwrap());
            // As the engine does: the server, and so the connection, outlives the answer.
            until.recv().ok();
        });
        let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(std::time::Duration::from_secs(20))).build().into();
        let started = std::time::Instant::now();
        let mut res = agent.post(url).send(body.as_bytes()).unwrap();
        // Lossy: a pack's bytes aren't text, and the tests read only the lines around them.
        let read = res.body_mut().read_to_vec().map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|e| e.to_string());
        assert!(started.elapsed() < std::time::Duration::from_secs(10), "the answer never ended");
        over.send(()).unwrap();
        serving.join().unwrap();
        (res.status().as_u16(), read)
    }

    /// A want that isn't stored is refused as git does, before the answer's headers: after them, the
    /// client could only be cut off.
    #[test]
    fn a_want_that_isnt_stored_is_refused_before_the_answer_starts() {
        let data = std::env::temp_dir().join(format!("not-our-ref-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let want = "1".repeat(40);
        let pkt = |s: &str| format!("{:04x}{s}", s.len() + 4);
        let body = pkt(&format!("want {want} side-band-64k ofs-delta\n")) + "0000" + &pkt("done\n");
        let asks = body.clone();
        let (status, read) = asked(&body, move |req| upload_pack(&cfg, &View::of(&cfg, "r", &[]).unwrap(), "r", asks.as_bytes(), false, "", None, None, false, req));
        assert_eq!((status, read), (200, Ok(pkt(&format!("ERR upload-pack: not our ref {want}\n")))));
        std::fs::remove_dir_all(data).ok();
    }

    /// A side-band client is told, before the pack, where its request's time went: the cache, the
    /// gate, the flight, and the build to the first byte; a client without side-band gets the pack
    /// as before.
    #[test]
    fn a_pack_opens_with_a_progress_line_saying_where_its_time_went() {
        let data = std::env::temp_dir().join(format!("opening-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let src = data.join("src");
        std::fs::create_dir_all(&src).unwrap();
        ref_delta_tests::git(&src, &["init", "-q"], "");
        std::fs::write(src.join("a.txt"), "a\n").unwrap();
        ref_delta_tests::git(&src, &["add", "."], "");
        ref_delta_tests::git(&src, &["-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-qm", "a"], "");
        ref_delta_tests::git(&src, &["repack", "-adq"], "");
        let tip = ref_delta_tests::git(&src, &["rev-parse", "HEAD"], "");
        let packs = src.join(".git/objects/pack");
        let name = std::fs::read_dir(&packs).unwrap().flatten().find_map(|e| e.file_name().to_str()?.strip_prefix("pack-")?.strip_suffix(".pack").map(str::to_owned)).unwrap();
        let cache = objects_dir(&cfg, "r").join("pack");
        std::fs::create_dir_all(&cache).unwrap();
        for e in ["pack", "idx"] {
            std::fs::copy(packs.join(format!("pack-{name}.{e}")), cache.join(format!("pack-{name}.{e}"))).unwrap();
        }
        let m = marker(&cfg, "r", "r/a.pack");
        std::fs::create_dir_all(m.parent().unwrap()).unwrap();
        std::fs::write(m, &name).unwrap();
        let pkt = |s: &str| format!("{:04x}{s}", s.len() + 4);
        for caps in [" side-band-64k ofs-delta", " ofs-delta"] {
            let body = pkt(&format!("want {tip}{caps}\n")) + "0000" + &pkt("done\n");
            let (status, read) = asked(&body.clone(), {
                let cfg = cfg.clone();
                move |req| upload_pack(&cfg, &View::of(&cfg, "r", &["r/a.pack".into()]).unwrap(), "r", body.as_bytes(), false, "", None, None, false, req)
            });
            let read = read.unwrap();
            assert_eq!(status, 200);
            assert!(read.starts_with("0008NAK\n"), "{read:?}");
            let pack = read.find("PACK").expect("a pack");
            match read.find("\u{2}githost engine ") {
                Some(at) => {
                    assert!(caps.contains("side-band") && at < pack, "{read:?}");
                    let line = &read[at..pack];
                    assert!(line.contains("cache warm; gate ") && line.contains("; flight ") && line.contains("first pack byte "), "{line:?}");
                }
                None => assert!(!caps.contains("side-band"), "no line: {read:?}"),
            }
        }
        std::fs::remove_dir_all(data).ok();
    }

    /// An answer whose pack has no byte by its deadline opens without it, its line saying so, and
    /// the pack follows; one whose pack comes first opens at that byte, once.
    #[test]
    fn an_answer_opens_by_its_deadline_whatever_the_count_takes() {
        #[derive(Clone, Default)]
        struct Shared(Arc<Mutex<Vec<u8>>>);
        impl Write for Shared {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(b);
                Ok(b.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        for late in [true, false] {
            let wire = Shared::default();
            let opening = Opening::new(Box::new(wire.clone()), b"0008NAK\n".to_vec(), 65515, Some("githost engine t: cache warm".into()), std::time::Instant::now());
            std::thread::scope(|s| {
                s.spawn(|| opening.open_after(std::time::Duration::from_millis(if late { 50 } else { 5000 })));
                if late {
                    std::thread::sleep(std::time::Duration::from_millis(300));
                    let text = String::from_utf8_lossy(&wire.0.lock().unwrap()).into_owned();
                    assert!(text.contains("no pack byte yet") && text.contains("0008NAK"), "opened by its deadline: {text:?}");
                }
                (&opening).write_all(b"PACK").unwrap();
                opening.finish();
            });
            opening.end(true);
            let text = String::from_utf8_lossy(&wire.0.lock().unwrap()).into_owned();
            assert_eq!(text.matches("HTTP/1.1 200").count(), 1, "{text:?}");
            assert_eq!(text.contains("no pack byte yet"), late, "{text:?}");
            assert!(text.find("githost engine t").unwrap() < text.find("PACK").unwrap() && text.ends_with("0\r\n\r\n"), "{text:?}");
        }
    }

    /// A pack that fails while it streams breaks the body, so its reader knows at once; one written
    /// whole ends it.
    #[test]
    fn a_body_cut_short_reads_as_broken_and_never_waits() {
        for whole in [true, false] {
            let (status, read) = asked("", move |req| {
                let mut socket = writer(req);
                write!(socket, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n").unwrap();
                let mut out = Chunked::buffered(socket);
                out.write_all(b"half a pack").unwrap();
                Chunked::end(out, whole);
            });
            assert_eq!(status, 200);
            assert_eq!(read.ok(), whole.then(|| "half a pack".to_owned()));
        }
    }

    /// A commit removed for good, whose first pack this engine still has: a repack merged that pack,
    /// a request that had read the list before the swap fetched it again, and the rewrite then dropped
    /// the commit from what the repack made. A read that lists what's left finds none of it; and a
    /// read under way keeps every pack it listed, however much is retired meanwhile.
    #[test]
    fn a_read_sees_the_packs_it_lists_and_nothing_else_on_the_disk() {
        let data = std::env::temp_dir().join(format!("view-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        let id = |text: &str| gix::objs::compute_hash(gix::hash::Kind::Sha1, Kind::Blob, text.as_bytes()).unwrap();
        let first = put_real(&cfg, r, &k("first"), "removed\n");
        put_real(&cfg, r, &k("left"), "still listed\n");
        let (removed, kept) = (id("removed\n"), id("still listed\n"));
        assert!(odb(&cfg, r).unwrap().exists(&removed), "the engine has it on disk");

        let before = View::of(&cfg, r, &[k("first"), k("left")]).unwrap();
        let after = View::of(&cfg, r, &[k("left")]).unwrap();
        let has = |v: &View, id: &ObjectId| v.odb().unwrap().exists(id);
        assert!(has(&before, &removed) && has(&before, &kept));
        assert!(has(&after, &kept) && !has(&after, &removed), "git's reads");
        let g = api::open(after.dir()).unwrap();
        assert!(g.find_object(kept).is_ok() && g.find_object(removed).is_err(), "the API's and the pages'");
        // By git, as a client asks.
        let body = format!("0032want {removed}\n00000009done\n");
        let (_, read) = asked(&body.clone(), {
            let cfg = cfg.clone();
            move |req| upload_pack(&cfg, &View::of(&cfg, "r", &["r/left.pack".into()]).unwrap(), "r", body.as_bytes(), false, "", None, None, false, req)
        });
        assert!(read.unwrap().contains(&format!("not our ref {removed}")));

        // Retired under the one that listed it: still readable there, until it ends.
        assert!(unmark(&cfg, r, &marker(&cfg, r, &k("first")), &first));
        retire_pack(&cfg, r, &first);
        let late = before.odb().unwrap();
        assert_eq!(late.find(&removed, &mut Vec::new()).unwrap().data, b"removed\n");
        let dirs = [before.dir().to_owned(), after.dir().to_owned()];
        drop((late, before, after, g));
        assert!(dirs.iter().all(|d| !d.exists()), "a view goes with its read");
        std::fs::remove_dir_all(data).ok();
    }

    /// A pack listed after a call's packs were is in the check's list and not in the call's view: the
    /// call is judged by the packs it has, and what only the later one holds isn't vouched for.
    #[test]
    fn a_pack_listed_after_the_view_fails_no_read() {
        let data = std::env::temp_dir().join(format!("later-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let id = |text: &str| gix::objs::compute_hash(gix::hash::Kind::Sha1, Kind::Blob, text.as_bytes()).unwrap();
        put_real(&cfg, "r", "r/first.pack", "as read\n");
        let view = View::of(&cfg, "r", &["r/first.pack".into()]).unwrap();
        put_real(&cfg, "r", "r/later.pack", "pushed since\n");
        let readable = readable::Readable { reach: None, fresh: vec!["r/first.pack".into(), "r/later.pack".into()], ids: Vec::new() };
        let judge = readable::Judge::of(&cfg, "r", &view, &readable).unwrap();
        assert!(judge.holds(&id("as read\n")));
        assert!(!judge.holds(&id("pushed since\n")));
        drop(view);
        std::fs::remove_dir_all(data).ok();
    }

    /// A fork pull's head fetched from its base, with the fork's packs lent for the call: what the
    /// lent packs hold is served only by what vouches for it. The head is the pull's, so it's served;
    /// another of the fork's objects is judged by the base's own readable set, which no lent pack is
    /// part of, and is refused.
    #[test]
    fn a_lent_pack_serves_the_head_it_was_lent_for_and_nothing_else_by_its_id() {
        let data = std::env::temp_dir().join(format!("lent-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let r = "r";
        let id = |text: &str| gix::objs::compute_hash(gix::hash::Kind::Sha1, Kind::Blob, text.as_bytes()).unwrap();
        put_real(&cfg, r, "r/own.pack", "the base's\n");
        put_real(&cfg, r, "r/lent-head.pack", "the pull's head\n");
        put_real(&cfg, r, "r/lent-other.pack", "another fork branch\n");
        let (head, other) = (id("the pull's head\n"), id("another fork branch\n"));
        let keys: Vec<String> = ["r/own.pack", "r/lent-head.pack", "r/lent-other.pack"].map(String::from).to_vec();
        // As the Repo DO grants it: the base's packs fresh, the lent ones in the view alone.
        let readable = readable::Readable { reach: None, fresh: vec!["r/own.pack".into()], ids: Vec::new() };
        let fetch = |wants: &[ObjectId], ids: Vec<String>| {
            let body = wants.iter().map(|w| format!("0032want {w}\n")).collect::<String>() + "00000009done\n";
            let (cfg, keys, readable) = (cfg.clone(), keys.clone(), readable.clone());
            asked(&body.clone(), move |req| {
                let view = View::of(&cfg, "r", &keys).unwrap();
                let judge = (readable::Judge::of(&cfg, "r", &view, &readable).unwrap(), ids);
                upload_pack(&cfg, &view, "r", body.as_bytes(), false, "", None, Some(&judge), false, req)
            })
        };
        // The head alone: vouched for by the pull, so nothing to judge, and served: a pack, and no
        // refusal.
        let (status, read) = fetch(&[head], Vec::new());
        assert_eq!(status, 200);
        assert!(read.as_ref().is_ok_and(|t| t.contains("PACK") && !t.contains("ERR")), "{read:?}");
        // Beside it, another of the fork's: in a lent pack, but not the base's to serve.
        let (_, read) = fetch(&[head, other], vec![other.to_string()]);
        assert!(read.unwrap().contains(&format!("not our ref {other}")));
        std::fs::remove_dir_all(data).ok();
    }

    /// Back-date a file, as one an earlier process left.
    fn age(p: &Path) {
        let t = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 3600);
        std::fs::File::options().write(true).open(p).unwrap().set_modified(t).unwrap();
    }

    fn files(cfg: &Cfg, repo: &str, name: &str) -> [PathBuf; 3] {
        let pack = objects_dir(cfg, repo).join("pack");
        ["pack", "idx", "idx.retired"].map(|e| pack.join(format!("pack-{name}.{e}")))
    }

    /// A repository's first use in a process sweeps what an earlier one left: a retired pack it
    /// didn't live to delete, and an old pack no marker names. A marked pack stays, and so does an
    /// unmarked one younger than an hour: another process may be indexing it before its marker.
    #[test]
    fn first_use_sweeps_an_earlier_process_leftovers_only() {
        let data = std::env::temp_dir().join(format!("leftovers-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        put(&cfg, r, &k("live"), "aaaa");
        put(&cfg, r, &k("gone"), "bbbb");
        put(&cfg, r, &k("indexing"), "cccc");
        put(&cfg, r, &k("retired"), "dddd");
        for n in ["gone", "indexing", "retired"] {
            std::fs::remove_file(marker(&cfg, r, &k(n))).unwrap();
        }
        let [_, d_idx, d_retired] = files(&cfg, r, "dddd");
        std::fs::rename(&d_idx, &d_retired).unwrap();
        for n in ["aaaa", "bbbb", "dddd"] {
            for f in files(&cfg, r, n) {
                if f.exists() {
                    age(&f);
                }
            }
        }
        let using = Using::new(&cfg, r);
        let exists = |n: &str| files(&cfg, r, n).map(|f| f.exists());
        assert_eq!(exists("aaaa"), [true, true, false], "a marked pack stays, however old");
        assert_eq!(exists("bbbb"), [false, false, false], "an old pack no marker names goes");
        assert_eq!(exists("cccc"), [true, true, false], "a fresh unmarked pack may be mid-index: it stays");
        assert_eq!(exists("dddd"), [false, false, false], "an earlier process's retired pack goes");
        // Only the first use sweeps: a later one lists nothing.
        put(&cfg, r, &k("later"), "eeee");
        std::fs::remove_file(marker(&cfg, r, &k("later"))).unwrap();
        for f in files(&cfg, r, "eeee").into_iter().filter(|f| f.exists()) {
            age(&f);
        }
        drop(Using::new(&cfg, r));
        assert_eq!(exists("eeee"), [true, true, false], "a later use doesn't sweep");
        drop(using);
        std::fs::remove_dir_all(data).ok();
    }

    /// The sweep never takes a pack this process retired and still waits on: a request that began
    /// before the retire may read it.
    #[test]
    fn the_sweep_spares_what_a_live_request_holds() {
        let data = std::env::temp_dir().join(format!("leftovers-live-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        let first = Using::new(&cfg, r);
        put(&cfg, r, &k("held"), "ffff");
        let reader = Using::new(&cfg, r);
        assert!(unmark(&cfg, r, &marker(&cfg, r, &k("held")), "ffff"));
        retire_pack(&cfg, r, "ffff");
        for f in files(&cfg, r, "ffff").into_iter().filter(|f| f.exists()) {
            age(&f);
        }
        let freed = {
            let m = in_use().lock().unwrap();
            sweep_leftovers(&data.join(r), m.get(&data.join(r)).unwrap())
        };
        assert_eq!(freed, 0);
        assert_eq!(files(&cfg, r, "ffff").map(|f| f.exists()), [true, false, true], "held while the reader lives");
        drop(reader);
        drop(first);
        assert_eq!(files(&cfg, r, "ffff").map(|f| f.exists()), [false, false, false], "gone once it ends");
        std::fs::remove_dir_all(data).ok();
    }

    /// At startup, `<data>/tmp` loses what an earlier process left an hour ago or more.
    #[test]
    fn startup_sweeps_old_tmp_only() {
        let data = std::env::temp_dir().join(format!("leftovers-tmp-{}", std::process::id()));
        let tmp = data.join("tmp");
        std::fs::create_dir_all(tmp.join("segw-old")).unwrap();
        for f in ["new-old.pack", "segw-old/run-0", "new-fresh.pack"] {
            std::fs::write(tmp.join(f), "x").unwrap();
        }
        age(&tmp.join("new-old.pack"));
        let t = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 3600);
        std::fs::File::open(tmp.join("segw-old")).unwrap().set_modified(t).unwrap();
        sweep_tmp(&data);
        assert!(!tmp.join("new-old.pack").exists() && !tmp.join("segw-old").exists(), "old leftovers go");
        assert!(tmp.join("new-fresh.pack").exists(), "a file being written stays");
        std::fs::remove_dir_all(data).ok();
    }

    fn put(cfg: &Cfg, repo: &str, key: &str, name: &str) {
        let pack = objects_dir(cfg, repo).join("pack");
        std::fs::create_dir_all(&pack).unwrap();
        for ext in ["pack", "idx"] {
            std::fs::write(pack.join(format!("pack-{name}.{ext}")), name).unwrap();
        }
        let m = marker(cfg, repo, key);
        std::fs::create_dir_all(m.parent().unwrap()).unwrap();
        std::fs::write(m, name).unwrap();
    }

    /// Fills lock one key each, and a forget never waits on a fill: the Repo DO holds every fetch
    /// and push while its forget runs, and one process-wide fill lock held through a rewrite's
    /// minutes-long fill stalled them all. Here the fill of `old` is in flight (its lock held, on
    /// this thread: had anything waited on it, the test would hang).
    #[test]
    fn a_forget_never_waits_on_a_fill_and_fills_of_other_keys_never_wait() {
        let data = std::env::temp_dir().join(format!("fill-locks-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        put(&cfg, r, &k("kept"), "aaaa");
        put(&cfg, r, &k("old"), "bbbb");
        let filling = fill_lock(&cfg, r, &k("old"));
        let held = filling.lock().unwrap();
        assert!(Arc::ptr_eq(&filling, &fill_lock(&cfg, r, &k("old"))), "one lock per key");
        let other = fill_lock(&cfg, r, &k("kept"));
        assert!(other.try_lock().is_ok(), "another key's fill doesn't wait");
        let forget = || reclaim::forget(&cfg, r, br#"{"keys": ["r/old.pack"], "packs": ["r/kept.pack"]}"#).unwrap();
        assert_eq!(forget()["forgotten"], 0, "the copy being filled is left to its fill");
        assert!(reclaim::tombstone(&cfg, r, &k("old")).exists(), "no later fill brings it back");
        assert!(marker(&cfg, r, &k("old")).exists());
        drop(held);
        assert_eq!(forget()["forgotten"], 1, "with no fill running, the forget retires it");
        assert!(!marker(&cfg, r, &k("old")).exists() && marker(&cfg, r, &k("kept")).exists());
        std::fs::remove_dir_all(data).ok();
    }

    /// A reader's last choice queues until its `x-githost-wait-until`, within bounds; any other
    /// request, or a writer's, waits the cap (program design/engine-reads.md).
    #[test]
    fn a_readers_last_choice_waits_until_it_is_told() {
        let now = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        let at = |s: u64| Some(format!("{}", 1_000_000 + s));
        let long = std::time::Duration::from_secs(600);
        assert_eq!(wait_of(true, true, at(600).as_deref(), now), long);
        assert_eq!(wait_of(true, false, at(600).as_deref(), now), flight::WAIT_CAP);
        assert_eq!(wait_of(false, true, at(600).as_deref(), now), flight::WAIT_CAP, "a writer has no second choice to spill to: the cap");
        assert_eq!(wait_of(true, true, None, now), flight::WAIT_CAP);
        assert_eq!(wait_of(true, true, Some("soon"), now), flight::WAIT_CAP);
        assert_eq!(wait_of(true, true, Some("5"), now), flight::WAIT_CAP, "a time past waits the cap, not nothing");
        assert_eq!(wait_of(true, true, at(86_400).as_deref(), now), LAST_CHOICE_MAX);
    }

    #[test]
    fn a_reader_serves_reads_alone() {
        let serves = |url: &str| reader_serves(&url.trim_start_matches('/').split('/').collect::<Vec<_>>());
        assert!(serves("/repos/r1/upload-pack"));
        assert!(serves("/repos/r1/forget"));
        assert!(serves(&format!("/repos/r1/flight/{}?follow&from=0", "a".repeat(64))));
        for url in ["/repos/r1/receive-pack", "/repos/r1/repack", "/repos/r1/search/index", "/engine/code/merge", "/repos/r1/warm", "/repos/r1/import"] {
            assert!(!serves(url), "{url}");
        }
    }

    /// Waiting on another request's fill of a key counts against the request's cap (flight.rs
    /// WAIT_CAP, 5 s in tests): past it the request is busy, never left waiting on a fill that may
    /// itself wait a cap for the gate.
    #[test]
    fn a_wait_on_another_fill_is_busy_past_the_cap() {
        let data = std::env::temp_dir().join(format!("fill-cap-{}", unique_id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let key = "r/cold.pack".to_owned();
        let filling = fill_lock(&cfg, "r", &key);
        let _held = filling.lock().unwrap();
        let t = std::time::Instant::now();
        let e = std::thread::scope(|s| s.spawn(|| ensure_packs(&cfg, "r", std::slice::from_ref(&key)).err()).join().unwrap()).expect("busy");
        assert!(e.downcast_ref::<flight::Busy>().is_some(), "{e}");
        assert!(t.elapsed() >= flight::WAIT_CAP && t.elapsed() < flight::WAIT_CAP * 2, "{:?}", t.elapsed());
        std::fs::remove_dir_all(data).ok();
    }

    #[test]
    fn drops_merged_packs_but_not_kept_or_output() {
        let data = std::env::temp_dir().join(format!("drop-merged-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        put(&cfg, r, &k("kept"), "aaaa");
        put(&cfg, r, &k("m1"), "bbbb");
        put(&cfg, r, &k("m2"), "cccc");
        put(&cfg, r, &k("same"), "aaaa"); // same checksum as a kept pack
        put(&cfg, r, &k("out"), "dddd");
        put(&cfg, r, &k("stray"), "eeee"); // refilled by a fetch that raced an earlier swap
        put(&cfg, r, &k("fresh"), "ffff"); // a push not yet in the pack list
        let hour_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        std::fs::File::options().write(true).open(marker(&cfg, r, &k("stray"))).unwrap().set_modified(hour_ago).unwrap();
        let req = RepackReq { packs: vec![k("kept"), k("m1"), k("m2"), k("same")], merge: vec![k("m1"), k("m2"), k("same")], key: k("out") };
        let freed = drop_merged(&cfg, r, &req, Some("dddd"));
        let pack = objects_dir(&cfg, r).join("pack");
        let has = |n: &str| pack.join(format!("pack-{n}.pack")).exists() && pack.join(format!("pack-{n}.idx")).exists();
        assert!(has("aaaa") && has("dddd") && has("ffff"), "kept, output and a fresh push stay");
        assert!(!pack.join("pack-bbbb.pack").exists() && !pack.join("pack-cccc.idx").exists() && !pack.join("pack-eeee.pack").exists(), "merged and stray go");
        assert_eq!(freed, 24);
        for m in ["m1", "m2", "same", "stray"] {
            assert!(!marker(&cfg, r, &k(m)).exists(), "{m}'s marker goes");
        }
        assert!(marker(&cfg, r, &k("kept")).exists());
        std::fs::remove_dir_all(data).ok();
    }

    /// A repack's merged packs stay on disk for the requests that may have listed them: gix opens
    /// a pack's data only when it first reads from it, so a receive that listed a merged pack
    /// before the repack swapped it failed its check with "No such file or directory" (seed-demo's
    /// pushes to atlas, a merge queue's repack racing them). Requests that begin after the retire
    /// don't list it and don't hold it, so a repository that is never idle still drains.
    #[test]
    fn merged_packs_outlive_the_requests_using_them() {
        let data = std::env::temp_dir().join(format!("drop-in-use-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        put(&cfg, r, &k("kept"), "aaaa");
        put(&cfg, r, &k("m1"), "bbbb");
        put(&cfg, r, &k("out"), "dddd");
        let pack = objects_dir(&cfg, r).join("pack");
        let file = |n: &str, e: &str| pack.join(format!("pack-{n}.{e}"));
        let listed = |n: &str| file(n, "idx").exists();
        let readable = |n: &str| file(n, "pack").exists();
        let gone = |n: &str| !file(n, "pack").exists() && !file(n, "idx").exists() && !file(n, "idx.retired").exists();
        let receive = ensure_packs(&cfg, r, &[k("kept"), k("m1")]).unwrap();
        let req = RepackReq { packs: vec![k("kept"), k("m1")], merge: vec![k("m1")], key: k("out") };
        drop_merged(&cfg, r, &req, Some("dddd"));
        assert!(!marker(&cfg, r, &k("m1")).exists(), "the merged key's marker goes at once");
        assert!(!listed("bbbb"), "a request beginning now doesn't list the merged pack");
        assert!(readable("bbbb"), "a request that may have listed it can still read it");
        // Busy: requests keep beginning and ending, overlapping, and never all at once.
        let later = ensure_packs(&cfg, r, &[k("kept"), k("out")]).unwrap();
        drop(receive);
        assert!(gone("bbbb"), "the merged pack goes once the requests older than the repack end, newer ones notwithstanding");
        // A pack fetched again before the older requests end (its marker back) stays.
        put(&cfg, r, &k("m2"), "cccc");
        let fetch = ensure_packs(&cfg, r, &[k("kept"), k("m2")]).unwrap();
        let req = RepackReq { packs: vec![k("kept"), k("m2")], merge: vec![k("m2")], key: k("out") };
        drop_merged(&cfg, r, &req, Some("dddd"));
        put(&cfg, r, &k("again"), "cccc");
        drop(later);
        assert!(readable("cccc") && file("cccc", "idx.retired").exists(), "a request older than the repack still holds it");
        drop(fetch);
        assert!(readable("cccc") && listed("cccc"), "a pack a marker names again stays");
        assert!(!file("cccc", "idx.retired").exists(), "its retired index goes");
        std::fs::remove_dir_all(data).ok();
    }

    /// What `retire_pack` relies on in gix: a handle that listed a pack but hadn't read its index
    /// yet, when the index is renamed away, skips the pack and finds its objects in the pack that
    /// replaced it.
    #[test]
    fn a_listed_pack_whose_index_is_retired_is_found_in_its_replacement() {
        use gix::prelude::FindExt;
        let dir = std::env::temp_dir().join(format!("retire-gix-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        let git = |args: &[&str], input: &str| {
            let mut c = std::process::Command::new("git").arg("-C").arg(&dir).args(args).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn().unwrap();
            std::io::Write::write_all(c.stdin.as_mut().unwrap(), input.as_bytes()).unwrap();
            let out = c.wait_with_output().unwrap();
            assert!(out.status.success(), "git {args:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        std::fs::create_dir_all(&dir).unwrap();
        git(&["init", "-q", "--bare"], "");
        let x = git(&["hash-object", "-w", "--stdin"], "the retired pack's object\n");
        let a = git(&["pack-objects", "-q", "objects/pack/pack"], &format!("{x}\n"));
        std::fs::remove_dir_all(dir.join(format!("objects/{}", &x[..2]))).unwrap();
        let pack = dir.join("objects/pack");
        // gix opens indices largest first (load_index.rs), ties in directory order: so the other
        // pack holds two objects, and its index is read first wherever this runs.
        let y = git(&["hash-object", "-w", "--stdin"], "another pack's object\n");
        let z = git(&["hash-object", "-w", "--stdin"], "and one more, so its index is the larger\n");
        git(&["pack-objects", "-q", "objects/pack/pack"], &format!("{y}\n{z}\n"));
        for o in [&y, &z] {
            std::fs::remove_dir_all(dir.join(format!("objects/{}", &o[..2]))).ok();
        }
        let odb = gix::odb::at(dir.join("objects"), gix::hash::Kind::Sha1).unwrap();
        let mut buf = Vec::new();
        odb.find_blob(&gix::ObjectId::from_hex(y.as_bytes()).unwrap(), &mut buf).unwrap();
        let m = odb.store_ref().metrics();
        assert_eq!((m.known_reachable_indices, m.open_reachable_indices), (2, 1), "the older pack is listed, its index not read");
        // The repack: a merged pack holding x, then the old pack's index retired.
        git(&["pack-objects", "-q", "objects/pack/pack"], &format!("{x}\n{y}\n"));
        std::fs::rename(pack.join(format!("pack-{a}.idx")), pack.join(format!("pack-{a}.idx.retired"))).unwrap();
        let blob = odb.find_blob(&gix::ObjectId::from_hex(x.as_bytes()).unwrap(), &mut buf).unwrap();
        assert_eq!(blob.data, b"the retired pack's object\n");
        std::fs::remove_dir_all(dir).ok();
    }

    /// A repack whose upload fails never touches the cache: its pack is built and stored out of
    /// sight, so a receive that opened objects/pack while it ran lists nothing that then goes. Built
    /// in objects/pack, the failed upload deleted the files under such a receive, which failed
    /// "unpack failed: No such file or directory" (githost.ai, 2026-12-16 21:38).
    #[test]
    fn a_repack_whose_store_fails_leaves_the_cache_as_it_found_it() {
        use gix_pack::data::output::count::objects::ObjectExpansion::AsIs;
        let data = std::env::temp_dir().join(format!("store-fails-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        // A gateway that holds the upload until told, then refuses it.
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let (release, held) = std::sync::mpsc::channel::<()>();
        let (arrived, uploading) = std::sync::mpsc::channel::<()>();
        thread::spawn(move || {
            let mut first = true;
            for req in server.incoming_requests() {
                if first {
                    first = false;
                    arrived.send(()).ok();
                    held.recv().ok();
                }
                req.respond(tiny_http::Response::empty(403)).ok();
            }
        });
        let cfg = Cfg { data: data.clone(), gateway: url, inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        put_real(&cfg, r, &k("a"), "one\n");
        put_real(&cfg, r, &k("b"), "two\n");
        let pack_dir = objects_dir(&cfg, r).join("pack");
        let listed = || {
            let mut l: Vec<String> = std::fs::read_dir(&pack_dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            l.sort();
            l
        };
        let before = listed();
        let db = odb(&cfg, r).unwrap();
        let id = |t: &str| gix::objs::compute_hash(gix::hash::Kind::Sha1, Kind::Blob, t.as_bytes()).unwrap();
        let counts = count(&db, vec![id("one\n"), id("two\n")], AsIs).unwrap();
        let storing = thread::spawn({
            let cfg = cfg.clone();
            move || store_counts(&cfg, "r", "r/merged.pack", &db, counts).map(|_| ()).map_err(|e| e.to_string())
        });
        uploading.recv().unwrap();
        // Mid-upload, as a receive opening the repository's objects would see it.
        assert_eq!(listed(), before, "nothing in objects/pack until it's stored");
        release.send(()).unwrap();
        assert!(storing.join().unwrap().is_err());
        assert_eq!(listed(), before, "a failed store leaves objects/pack as it was");
        assert!(!marker(&cfg, r, "r/merged.pack").exists());
        let left: Vec<_> = std::fs::read_dir(data.join("tmp")).map(|d| d.flatten().map(|e| e.file_name()).collect()).unwrap_or_default();
        assert!(left.is_empty(), "its private files go too: {left:?}");
        std::fs::remove_dir_all(&data).ok();
    }

    /// A real pack of one blob in the repository's cache under `key` (git writes it) → its name.
    fn put_real(cfg: &Cfg, repo: &str, key: &str, content: &str) -> String {
        let git = std::env::temp_dir().join(format!("put-real-{}-{content}", std::process::id()));
        std::fs::create_dir_all(&git).unwrap();
        let run = |args: &[&str], input: &str| {
            let mut c = std::process::Command::new("git").arg("-C").arg(&git).args(args).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn().unwrap();
            std::io::Write::write_all(c.stdin.as_mut().unwrap(), input.as_bytes()).unwrap();
            let out = c.wait_with_output().unwrap();
            assert!(out.status.success(), "git {args:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        run(&["init", "-q", "--bare"], "");
        let id = run(&["hash-object", "-w", "--stdin"], content);
        let name = run(&["pack-objects", "-q", "objects/pack/pack"], &format!("{id}\n"));
        let pack = objects_dir(cfg, repo).join("pack");
        std::fs::create_dir_all(&pack).unwrap();
        for e in ["pack", "idx"] {
            std::fs::copy(git.join(format!("objects/pack/pack-{name}.{e}")), pack.join(format!("pack-{name}.{e}"))).unwrap();
        }
        std::fs::remove_dir_all(&git).ok();
        let m = marker(cfg, repo, key);
        std::fs::create_dir_all(m.parent().unwrap()).unwrap();
        std::fs::write(m, &name).unwrap();
        name
    }

    /// Two keys can name one pack (a repack of one pack writes the same bytes, so the same name).
    /// Retiring it for one key deleted its index under the other, whose marker stayed: every
    /// request using that key then failed to open the index, for good (battery, "many pushes").
    #[test]
    fn a_pack_another_key_names_keeps_its_files_when_one_key_goes() {
        let data = std::env::temp_dir().join(format!("shared-name-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        let file = |name: &str, ext: &str| objects_dir(&cfg, r).join("pack").join(format!("pack-{name}.{ext}"));
        put(&cfg, r, &k("kept"), "kkkk");
        put(&cfg, r, &k("old"), "aaaa");
        put(&cfg, r, &k("same"), "aaaa");
        // With a request in progress (the retire waits on it), and without.
        let using = ensure_packs(&cfg, r, &[k("kept"), k("old"), k("same")]).unwrap();
        let req = RepackReq { packs: vec![k("kept"), k("old")], merge: vec![k("old")], key: k("out") };
        drop_merged(&cfg, r, &req, Some("bbbb"));
        assert!(file("aaaa", "idx").exists(), "still named: not hidden");
        drop(using);
        assert!(file("aaaa", "idx").exists() && file("aaaa", "pack").exists(), "still named: kept");
        assert!(cached(&cfg, r, &k("same")));
        // A pack retired before the other key named it again: its index comes back on delete.
        put(&cfg, r, &k("x"), "xxxx");
        let using = ensure_packs(&cfg, r, &[k("x")]).unwrap();
        let m = marker(&cfg, r, &k("x"));
        assert!(unmark(&cfg, r, &m, "xxxx"));
        retire_pack(&cfg, r, "xxxx");
        assert!(!file("xxxx", "idx").exists() && file("xxxx", "idx.retired").exists());
        std::fs::write(marker(&cfg, r, &k("y")), "xxxx").unwrap();
        drop(using);
        assert!(file("xxxx", "idx").exists() && file("xxxx", "pack").exists(), "named again: put back");
        assert!(!file("xxxx", "idx.retired").exists());
        std::fs::remove_dir_all(data).ok();
    }

    /// A marker whose files are gone (however that came about) doesn't keep its key from a fill:
    /// the next use fills it again, here from a staged push, so no repository stays unreadable.
    #[test]
    fn a_marker_whose_files_are_gone_is_filled_again() {
        let data = std::env::temp_dir().join(format!("stale-marker-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, key) = ("r", "r/1700000000000-p.pack".to_owned());
        let name = put_real(&cfg, r, &key, "the pushed object\n");
        let pack = objects_dir(&cfg, r).join("pack");
        let stage = staging(&cfg, r, &key).join("objects/pack");
        std::fs::create_dir_all(&stage).unwrap();
        for e in ["pack", "idx"] {
            std::fs::rename(pack.join(format!("pack-{name}.{e}")), stage.join(format!("pack-{name}.{e}"))).unwrap();
        }
        assert!(marker(&cfg, r, &key).exists() && !cached(&cfg, r, &key), "the stuck state: a marker naming nothing");
        let using = ensure_packs(&cfg, r, std::slice::from_ref(&key)).unwrap();
        assert!(cached(&cfg, r, &key));
        assert_eq!(listed_index(&cfg, r, &key).unwrap().0, name);
        drop(using);
        std::fs::remove_dir_all(data).ok();
    }

    /// A receive reads its listed packs' indexes by their markers after it began (`live_indexes`),
    /// so a repack between the two, which removes the merged keys' markers and retires their
    /// packs, failed the push with "No such file or directory" though the files were kept.
    #[test]
    fn a_receive_reads_the_indexes_of_packs_merged_since_it_began() {
        let data = std::env::temp_dir().join(format!("listed-in-use-{}", std::process::id()));
        std::fs::remove_dir_all(&data).ok();
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, k) = ("r", |n: &str| format!("r/{n}.pack"));
        put_real(&cfg, r, &k("kept"), "kept\n");
        let m1 = put_real(&cfg, r, &k("m1"), "merged\n");
        let out = put_real(&cfg, r, &k("out"), "the repack's output\n");
        let receive = ensure_packs(&cfg, r, &[k("kept"), k("m1")]).unwrap();
        let req = RepackReq { packs: vec![k("kept"), k("m1")], merge: vec![k("m1")], key: k("out") };
        drop_merged(&cfg, r, &req, Some(&out));
        let idx = live_indexes(&cfg, r, &[k("kept"), k("m1")]).expect("the receive's listed packs, merged since it began");
        assert_eq!(idx.iter().map(|i| i.num_objects()).sum::<u32>(), 2);
        assert_eq!(listed_index(&cfg, r, &k("m1")).unwrap().0, m1);
        drop(receive);
        assert!(listed_index(&cfg, r, &k("m1")).is_err(), "once the requests that began before end, the name goes too");
        std::fs::remove_dir_all(data).ok();
    }
}

#[cfg(test)]
mod staging_tests {
    use super::*;

    fn stage(cfg: &Cfg, repo: &str, key: &str, name: &str) -> PathBuf {
        let dir = staging(cfg, repo, key).join("objects/pack");
        std::fs::create_dir_all(&dir).unwrap();
        for ext in ["pack", "idx"] {
            std::fs::write(dir.join(format!("pack-{name}.{ext}")), name).unwrap();
        }
        staging(cfg, repo, key)
    }

    #[test]
    fn live_list_adopts_staged_pack_without_fetching() {
        let data = std::env::temp_dir().join(format!("adopt-{}", std::process::id()));
        // No gateway: a fetch from R2 would fail, so success means the staged pack was adopted.
        let cfg = Cfg { data: data.clone(), gateway: "http://127.0.0.1:1".into(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let (r, key) = ("r", "r/1-a.pack".to_string());
        let st = stage(&cfg, r, &key, "abcd");
        let _using = ensure_packs(&cfg, r, std::slice::from_ref(&key)).unwrap();
        assert!(objects_dir(&cfg, r).join("pack/pack-abcd.pack").exists() && objects_dir(&cfg, r).join("pack/pack-abcd.idx").exists());
        assert_eq!(std::fs::read_to_string(marker(&cfg, r, &key)).unwrap(), "abcd");
        assert!(!st.exists(), "the stage is gone once adopted");
        std::fs::remove_dir_all(data).ok();
    }

    #[test]
    fn sweep_drops_only_old_stages() {
        let data = std::env::temp_dir().join(format!("sweep-{}", std::process::id()));
        let cfg = Cfg { data: data.clone(), gateway: String::new(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let r = "r";
        let old = stage(&cfg, r, "r/1-old.pack", "aaaa");
        let new = stage(&cfg, r, "r/2-new.pack", "bbbb");
        let long_ago = std::time::SystemTime::now() - STAGING_MAX_AGE - std::time::Duration::from_secs(60);
        let touch = |p: &Path| std::fs::File::open(p).unwrap().set_modified(long_ago).unwrap();
        for f in std::fs::read_dir(old.join("objects/pack")).unwrap().flatten() {
            std::fs::File::options().write(true).open(f.path()).unwrap().set_modified(long_ago).unwrap();
        }
        for d in [old.join("objects/pack"), old.join("objects"), old.clone()] {
            touch(&d);
        }
        // A receive still writing: an old stage directory with a fresh file inside stays.
        let busy = stage(&cfg, r, "r/3-busy.pack", "cccc");
        for d in [busy.join("objects"), busy.clone()] {
            touch(&d);
        }
        sweep_staging(&cfg, r);
        assert!(!old.exists(), "an untouched stage past the age goes");
        assert!(new.exists() && busy.exists(), "fresh and in-progress stages stay");
        std::fs::remove_dir_all(data).ok();
    }
}

#[cfg(test)]
pub(crate) mod upload_tests {
    use super::{Cfg, Upload};
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    /// A request the gateway got: method, path and body.
    pub(crate) type Call = (String, String, Vec<u8>);

    /// A gateway that answers the upload protocol and records each request, each on its own thread
    /// as the real gateway serves them. Answered one at a time, ten clients streaming at once would
    /// wait on each other, and on a small, busy machine past EGRESS_STALL.
    pub(crate) fn gateway() -> (String, Arc<Mutex<Vec<Call>>>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for req in server.incoming_requests() {
                let log = log.clone();
                std::thread::spawn(move || answer(req, &log));
            }
        });
        (url, seen)
    }

    fn answer(mut req: tiny_http::Request, log: &Mutex<Vec<Call>>) {
        let mut body = Vec::new();
        req.as_reader().read_to_end(&mut body).unwrap();
        let (method, path) = (req.method().to_string(), req.url().to_owned());
        let answer = if path.ends_with("/uploads") {
            r#"{"uploadId":"u1"}"#.to_owned()
        } else if method == "PUT" && path.contains("/uploads/") {
            format!(r#"{{"partNumber":{},"etag":"e"}}"#, path.rsplit('/').next().unwrap())
        } else {
            "{}".to_owned()
        };
        log.lock().unwrap().push((method, path, body));
        req.respond(tiny_http::Response::from_string(answer)).ok();
    }

    pub(crate) fn cfg(gateway: &str) -> Cfg {
        Cfg { data: std::env::temp_dir(), gateway: gateway.to_owned(), inbound: String::new(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP }
    }

    /// A flight's part past one request's body goes up as a multipart upload of PIECE pieces, read
    /// from the file, the last part's total and trailer on its start; a piece that fails aborts it
    /// (the size bar, /8). And a part that fits is one put, as before.
    #[test]
    fn a_large_flight_part_is_a_multipart_upload_and_a_failed_piece_aborts_it() {
        use crate::flight::{Finish, Part, Parts, PIECE};
        // (method, path, body length, the flight-total header): and a piece numbered `fail` refused.
        type Seen = Arc<Mutex<Vec<(String, String, u64, Option<String>)>>>;
        let serve = |fail: Option<&'static str>| -> (String, Seen) {
            let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
            let url = format!("http://{}", server.server_addr().to_ip().unwrap());
            let seen: Seen = Arc::default();
            let log = seen.clone();
            std::thread::spawn(move || {
                for mut req in server.incoming_requests() {
                    let n = std::io::copy(req.as_reader(), &mut std::io::sink()).unwrap();
                    let (method, path) = (req.method().to_string(), req.url().to_owned());
                    let total = req.headers().iter().find(|h| h.field.equiv("x-githost-flight-total")).map(|h| h.value.to_string());
                    log.lock().unwrap().push((method.clone(), path.clone(), n, total));
                    let (code, answer) = if path.ends_with("/uploads") {
                        (201, r#"{"uploadId":"u1"}"#.to_owned())
                    } else if method == "PUT" && path.contains("/uploads/") {
                        let k = path.rsplit('/').next().unwrap().to_owned();
                        if Some(k.as_str()) == fail { (400, String::new()) } else { (200, format!(r#"{{"partNumber":{k},"etag":"e{k}"}}"#)) }
                    } else {
                        (201, String::new())
                    };
                    req.respond(tiny_http::Response::from_string(answer).with_status_code(code)).ok();
                }
            });
            (url, seen)
        };
        // A sparse file: the part's bytes cost no disk.
        let path = std::env::temp_dir().join(format!("large-part-{}", crate::unique_id()));
        let file = std::fs::File::options().read(true).write(true).create_new(true).open(&path).unwrap();
        file.set_len(PIECE + 7 + 100).unwrap();
        let last = Finish { total: PIECE + 107, trailer: "ab".repeat(20), parts: 3 };
        let body = crate::flight::file_body(file, PIECE + 107);
        let part = |len: u64| Part { n: 2, body: &body, start: 100, len, last: Some(&last), growing: false };
        let hash = "c".repeat(64);

        let (url, seen) = serve(None);
        let c = cfg(&url);
        super::GatewayParts(&c, None).put("r", &hash, part(PIECE + 7)).expect("stored");
        let base = format!("/internal/flights/r/{hash}/2");
        let got = seen.lock().unwrap().clone();
        let total = Some((PIECE + 107).to_string());
        assert_eq!(
            got.iter().map(|(m, p, n, t)| (m.as_str(), p.as_str(), *n, t.clone())).collect::<Vec<_>>(),
            [
                ("POST", format!("{base}/uploads").as_str(), 0, total.clone()),
                ("PUT", format!("{base}/uploads/u1/1").as_str(), PIECE, None),
                ("PUT", format!("{base}/uploads/u1/2").as_str(), 7, None),
                ("POST", format!("{base}/uploads/u1/complete").as_str(), got[3].2, None),
            ]
        );

        // A piece refused: the upload is aborted, and the put fails.
        let (url, seen) = serve(Some("2"));
        let c = cfg(&url);
        assert!(super::GatewayParts(&c, None).put("r", &hash, part(PIECE + 7)).is_err());
        let got = seen.lock().unwrap().clone();
        assert_eq!(got.last().map(|(m, p, ..)| (m.as_str(), p.as_str())), Some(("DELETE", format!("{base}/uploads/u1").as_str())));
        assert!(!got.iter().any(|(_, p, ..)| p.ends_with("/complete")));

        // A part that fits one request: one put, with the total.
        let (url, seen) = serve(None);
        let c = cfg(&url);
        super::GatewayParts(&c, None).put("r", &hash, part(PIECE)).expect("stored");
        let got = seen.lock().unwrap().clone();
        assert_eq!(got, [("PUT".to_owned(), base.clone(), PIECE, total)]);
        std::fs::remove_file(&path).ok();
    }

    /// (method, path, body length) of each request so far.
    fn calls(seen: &Mutex<Vec<Call>>) -> Vec<(String, String, usize)> {
        seen.lock().unwrap().iter().map(|(m, p, b)| (m.clone(), p.clone(), b.len())).collect()
    }

    /// A gateway that accepts each connection, reads the request's head and never answers (the
    /// egress that hung githost.ai's push): every call through `gateway_http()` fails within the stall
    /// timeout instead of waiting for ever.
    #[test]
    fn an_egress_that_never_answers_fails_the_call() {
        use std::io::Read as _;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let mut held = Vec::new();
            for s in listener.incoming().flatten() {
                let mut s = s;
                let mut head = [0u8; 512];
                let _ = s.read(&mut head);
                held.push(s);
            }
        });
        let cfg = cfg(&url);
        let started = std::time::Instant::now();
        let put = super::upload_to(&cfg, &format!("{url}/k"), "k", &{
            let f = std::env::temp_dir().join(format!("stalled-egress-{}", std::process::id()));
            std::fs::write(&f, b"PACK").unwrap();
            f
        });
        assert!(put.is_err(), "the put fails");
        let get = super::internal_get(&cfg, &format!("{url}/internal/packs/r1/k.pack"), "r1/k.pack").call();
        assert!(get.is_err(), "the get fails");
        assert!(started.elapsed() < super::EGRESS_STALL * 6, "within a few stall timeouts: {:?}", started.elapsed());
    }

    #[test]
    fn what_fits_one_part_is_one_put() {
        let (url, seen) = gateway();
        let cfg = cfg(&url);
        let mut up = Upload::with_part(&cfg, &format!("{url}/k"), "k", 10);
        up.write_all(&[1; 10]).unwrap();
        assert_eq!(up.finish().unwrap(), 10);
        assert_eq!(calls(&seen), [("PUT".to_owned(), "/k".to_owned(), 10)]);
    }

    #[test]
    fn a_larger_object_goes_up_in_equal_parts_as_it_is_written() {
        let (url, seen) = gateway();
        let cfg = cfg(&url);
        let mut up = Upload::with_part(&cfg, &format!("{url}/k"), "k", 10);
        // Written in uneven pieces: the parts are still 10, 10 and the rest.
        for chunk in [7, 7, 7, 4] {
            up.write_all(&vec![2; chunk]).unwrap();
        }
        // The first two parts are sent while writing, before finish: nothing waits for the end.
        assert_eq!(calls(&seen).len(), 3, "{:?}", calls(&seen));
        assert_eq!(up.finish().unwrap(), 25);
        let c = calls(&seen);
        let shape: Vec<(&str, &str, usize)> = c.iter().map(|(m, p, n)| (m.as_str(), p.as_str(), *n)).collect();
        assert_eq!(
            shape,
            [
                ("POST", "/k/uploads", 0),
                ("PUT", "/k/uploads/u1/1", 10),
                ("PUT", "/k/uploads/u1/2", 10),
                ("PUT", "/k/uploads/u1/3", 5),
                ("POST", "/k/uploads/u1/complete", c[4].2),
            ]
        );
    }

    #[test]
    fn concurrent_streams_each_hold_and_send_at_most_one_upload_part() {
        // Ten clones streaming at once: each sends equal parts of UPLOAD_PART and the rest, so the
        // memory each holds is one part (16 MiB), not one PART (64 MiB).
        use super::UPLOAD_PART;
        let (url, seen) = gateway();
        let cfg = cfg(&url);
        let n = UPLOAD_PART + UPLOAD_PART / 4;
        std::thread::scope(|s| {
            for i in 0..10 {
                let (cfg, url) = (&cfg, &url);
                s.spawn(move || {
                    let mut up = Upload::new(cfg, &format!("{url}/k{i}"), "k");
                    let chunk = vec![i as u8; 1 << 20];
                    let mut left = n;
                    while left > 0 {
                        let k = left.min(chunk.len());
                        up.write_all(&chunk[..k]).unwrap();
                        assert!(up.buf.capacity() <= UPLOAD_PART, "{}", up.buf.capacity());
                        left -= k;
                    }
                    assert_eq!(up.finish().unwrap(), n as u64);
                });
            }
        });
        let puts: Vec<usize> = calls(&seen).into_iter().filter(|(m, p, _)| m == "PUT" && p.contains("/uploads/")).map(|(_, _, n)| n).collect();
        assert_eq!(puts.len(), 20, "two parts each: {puts:?}");
        assert_eq!(puts.iter().filter(|&&b| b == UPLOAD_PART).count(), 10);
        assert_eq!(puts.iter().filter(|&&b| b == UPLOAD_PART / 4).count(), 10);
    }

    #[test]
    fn dropped_unfinished_it_aborts_the_upload_it_started() {
        let (url, seen) = gateway();
        let cfg = cfg(&url);
        {
            let mut up = Upload::with_part(&cfg, &format!("{url}/k"), "k", 4);
            up.write_all(&[3; 9]).unwrap();
        }
        let last = calls(&seen).pop().unwrap();
        assert_eq!((last.0.as_str(), last.1.as_str()), ("DELETE", "/k/uploads/u1"));
        // Never started: nothing to abort, nothing sent.
        let (url, seen) = gateway();
        let cfg = super::upload_tests::cfg(&url);
        drop(Upload::with_part(&cfg, &format!("{url}/k"), "k", 4));
        assert!(calls(&seen).is_empty());
    }
}

#[cfg(test)]
mod framed_tests {
    use super::*;

    fn framed(head: &[u8], rest: &[u8]) -> Vec<u8> {
        let mut b = (head.len() as u32).to_be_bytes().to_vec();
        b.extend_from_slice(head);
        b.extend_from_slice(rest);
        b
    }

    #[test]
    fn a_framed_head_gives_the_packs_and_grants_and_leaves_the_rest() {
        let body = framed(br#"{"packs":["r7/1-a.pack","r3/2-b.pack"],"egress_grants":{"r3":"g"}}"#, b"PACK");
        let mut at = &body[..];
        let (h, n) = read_framed(&mut at).unwrap();
        assert_eq!(h.packs, ["r7/1-a.pack", "r3/2-b.pack"]);
        assert_eq!(h.egress_grants.get("r3").map(String::as_str), Some("g"));
        assert_eq!(n as usize, body.len() - 4);
        assert_eq!(at, b"PACK");
    }

    #[test]
    fn a_framed_head_past_its_bound_or_cut_short_is_refused() {
        let mut huge = ((MAX_FRAMED_HEAD + 1) as u32).to_be_bytes().to_vec();
        huge.extend_from_slice(b"{}");
        assert!(read_framed(&mut &huge[..]).is_err());
        let short = framed(b"{\"packs\":[]}", b"");
        assert!(read_framed(&mut &short[..short.len() - 2]).is_err());
        assert!(read_framed(&mut &framed(b"not json", b"")[..]).is_err());
    }

    #[test]
    fn an_empty_framed_head_names_no_packs() {
        let (h, _) = read_framed(&mut &framed(b"{}", b"")[..]).unwrap();
        assert!(h.packs.is_empty() && h.egress_grants.is_empty());
    }
}

#[cfg(test)]
mod ref_delta_tests {
    use super::*;

    /// Run git in `dir` with `input` → its trimmed output.
    pub(super) fn git(dir: &Path, args: &[&str], input: &str) -> String {
        let mut c = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t.invalid"])
            .args(args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        std::io::Write::write_all(c.stdin.as_mut().unwrap(), input.as_bytes()).unwrap();
        let out = c.wait_with_output().unwrap();
        assert!(out.status.success(), "git {args:?}");
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }

    /// An imported pack holds ref-deltas (git writes them for a peer that didn't ask for ofs-delta),
    /// and gix copies only ofs-deltas: each was decoded and written whole, so a repack of an
    /// imported repository grew it by a quarter and took three times as long. Every delta whose
    /// base is written first is now copied as a delta, from ref- and ofs-delta packs alike.
    #[test]
    fn a_repack_copies_ref_deltas_as_deltas_not_whole() {
        let root = std::env::temp_dir().join(format!("ref-delta-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        // One file, growing commit by commit: git deltas each version against another.
        let mut text = String::new();
        let mut tip = String::new();
        for i in 0..24 {
            for j in 0..40 {
                text.push_str(&format!("line {j} of version {i}: the same words again and again\n"));
            }
            let blob = git(&src, &["hash-object", "-w", "--stdin"], &text);
            let tree = git(&src, &["mktree"], &format!("100644 blob {blob}\tgrowing.txt\n"));
            let parent: Vec<&str> = if tip.is_empty() { vec![] } else { vec!["-p", &tip] };
            tip = git(&src, &[&["commit-tree", &tree, "-m", "v"][..], &parent[..]].concat(), "");
        }
        let (url, _) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        for (name, flags) in [("ref", &[][..]), ("ofs", &["--delta-base-offset"][..])] {
            let repo = format!("r-{name}");
            let out = git(&src, &[&["pack-objects", "-q", "--revs"][..], flags, &["objects/pack/pack"][..]].concat(), &format!("{tip}\n"));
            let pack = objects_dir(&cfg, &repo).join("pack");
            std::fs::create_dir_all(&pack).unwrap();
            for e in ["pack", "idx"] {
                std::fs::rename(src.join(format!("objects/pack/pack-{out}.{e}")), pack.join(format!("pack-{out}.{e}"))).unwrap();
            }
            let key = format!("{repo}/p.pack");
            let m = marker(&cfg, &repo, &key);
            std::fs::create_dir_all(m.parent().unwrap()).unwrap();
            std::fs::write(m, &out).unwrap();
            let verify = git(&src, &["verify-pack", "-v", pack.join(format!("pack-{out}.idx")).to_str().unwrap()], "");
            let stored_deltas = verify.lines().filter(|l| l.split_whitespace().count() == 7).count();
            assert!(stored_deltas > 10, "{name}: git stored deltas ({stored_deltas})");
            let in_bytes = std::fs::metadata(pack.join(format!("pack-{out}.pack"))).unwrap().len();

            let db = odb(&cfg, &repo).unwrap();
            let ids: Vec<ObjectId> = verify.lines().filter_map(|l| ObjectId::from_hex(l.split_whitespace().next()?.as_bytes()).ok()).collect();
            let counts = count(&db, ids.clone(), gix_pack::data::output::count::objects::ObjectExpansion::AsIs).unwrap();
            let (o, bytes, stored) = store_counts(&cfg, &repo, &format!("{repo}/out.pack"), &db, counts).unwrap();
            assert_eq!(o.index.num_objects as usize, ids.len());
            assert_eq!(
                stored.entries,
                Written { copied: ids.len() - stored_deltas, deltas: stored_deltas, whole: 0 },
                "{name}: every delta copied as one"
            );
            assert!(bytes <= in_bytes + 64, "{name}: {bytes} bytes from {in_bytes}");
            // The index written from the entries is git's, byte for byte.
            let (written_idx, data) = (o.index_path.unwrap(), o.data_path.unwrap());
            let theirs = root.join(format!("{name}-git.idx"));
            git(&src, &["index-pack", "-o", theirs.to_str().unwrap(), data.to_str().unwrap()], "");
            assert!(std::fs::read(&written_idx).unwrap() == std::fs::read(&theirs).unwrap(), "{name}: the index differs from git index-pack's");
            assert!(!std::fs::read_dir(&pack).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with("tmp-")), "{name}: no temporary files left");
        }
        std::fs::remove_dir_all(root).ok();
    }

    /// Offsets past 2^31 go through the index's table of 64-bit offsets, which only a pack over
    /// 2 GiB reaches: gix reads back each entry's offset and CRC as written.
    #[test]
    fn an_index_holds_offsets_past_two_gibibytes() {
        let at = |n: u64| ObjectId::from_hex(format!("{n:040x}").as_bytes()).unwrap();
        let offsets = [12, (1 << 31) - 1, 1 << 31, 5 << 32, 77];
        let mut entries: Vec<Indexed> = offsets.iter().enumerate().map(|(i, &offset)| Indexed { id: at(9 - i as u64), crc32: i as u32 * 7, offset }).collect();
        let path = std::env::temp_dir().join(format!("large-offsets-{}.idx", std::process::id()));
        let _cleanup = RemoveOnDrop(path.clone());
        let pack = at(0xabc);
        let checksum = write_idx(&mut std::fs::File::create(&path).unwrap(), &mut entries, &pack).unwrap();
        let idx = gix_pack::index::File::at(&path, gix::hash::Kind::Sha1).unwrap();
        assert_eq!((idx.num_objects(), idx.index_checksum(), idx.pack_checksum()), (5, checksum, pack));
        idx.verify_checksum(&mut gix::progress::Discard, &std::sync::atomic::AtomicBool::new(false)).unwrap();
        for (i, &offset) in offsets.iter().enumerate() {
            let e = idx.lookup(at(9 - i as u64)).unwrap();
            assert_eq!((idx.pack_offset_at_index(e), idx.crc32_at_index(e)), (offset, Some(i as u32 * 7)));
        }
    }
}

#[cfg(test)]
mod import_header_tests {
    use super::{import_updates, read_header_line, MAX_BUNDLE_LINE};

    #[test]
    fn an_imports_updates_are_the_asked_ones_else_the_bundles_from_current() {
        let (a, b) = ("a".repeat(40), "b".repeat(40));
        let asked = vec![("refs/heads/x".to_owned(), a.clone(), b.clone())];
        assert_eq!(import_updates(Some(asked.clone()), &[], &[]), asked);
        let current = vec![("refs/heads/main".to_owned(), a.clone())];
        let bundle = vec![("refs/heads/main".to_owned(), b.clone()), ("refs/heads/new".to_owned(), b.clone())];
        assert_eq!(
            import_updates(None, &current, &bundle),
            vec![("refs/heads/main".to_owned(), a, b.clone()), ("refs/heads/new".to_owned(), "0".repeat(40), b)]
        );
    }
    use std::io::BufReader;

    #[test]
    fn reads_bounded_header_lines_and_refuses_a_longer_one() {
        let mut ok = BufReader::new(&b"# v2 git bundle\nrest"[..]);
        let mut line = String::new();
        assert_eq!(read_header_line(&mut ok, &mut line).unwrap(), 16);
        assert_eq!(line, "# v2 git bundle\n");
        let long = vec![b'a'; MAX_BUNDLE_LINE as usize + 10];
        let mut over = BufReader::new(&long[..]);
        line.clear();
        let e = read_header_line(&mut over, &mut line).unwrap_err();
        assert!(e.to_string().contains("bundle header line over"));
    }
}

#[cfg(test)]
mod keepalive_tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::net::TcpStream;

    /// The engine's server loop (main), on a port of its own.
    fn serve(cfg: Cfg) -> std::net::SocketAddr {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        thread::spawn(move || {
            for req in server.incoming_requests() {
                let cfg = cfg.clone();
                thread::spawn(move || handle(&cfg, req));
            }
        });
        addr
    }

    /// One response's status, its body read by its length, so the next starts where it ends.
    fn response(r: &mut BufReader<TcpStream>) -> u16 {
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        let status = line.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        let mut len = 0;
        loop {
            let mut h = String::new();
            r.read_line(&mut h).unwrap();
            if h == "\r\n" || h.is_empty() {
                break;
            }
            if let Some((k, v)) = h.split_once(':')
                && k.eq_ignore_ascii_case("content-length")
            {
                len = v.trim().parse().unwrap();
            }
        }
        r.read_exact(&mut vec![0; len]).unwrap();
        status
    }

    /// A push with no commands (a lone flush) answers at once, without filling the repository's
    /// packs: here the gateway that would serve the fill never answers, so a fill would hold the
    /// push for the egress stall timeout and then fail it (githost.ai, 2026-12-15: 65 s on a cold
    /// engine for githost/program).
    #[test]
    fn a_push_with_no_commands_answers_without_a_fill() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let gateway = format!("http://{}", listener.local_addr().unwrap());
        thread::spawn(move || {
            let mut held = Vec::new();
            for s in listener.incoming().flatten() {
                held.push(s);
            }
        });
        let data = std::env::temp_dir().join(format!("empty-push-{}", std::process::id()));
        let cfg = Cfg { data, gateway, inbound: "s".into(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let addr = serve(cfg);
        let mut c = TcpStream::connect(addr).unwrap();
        c.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();
        let mut r = BufReader::new(c.try_clone().unwrap());
        let started = std::time::Instant::now();
        let push = "POST /repos/r1/receive-pack HTTP/1.1\r\nHost: e\r\nx-githost-secret: s\r\nx-githost-parse: 1\r\n\
            x-githost-packs: r1/1-a.pack\r\nx-githost-key: r1/2-b.pack\r\nContent-Length: 4\r\n\r\n0000";
        c.write_all(push.as_bytes()).unwrap();
        assert_eq!(response(&mut r), 200);
        assert!(started.elapsed() < std::time::Duration::from_secs(1), "answered in {:?}", started.elapsed());
    }

    /// githost.ai, 2026-12-15: the gateway began sending receive-pack's body chunked (no length),
    /// and the engine answered pushes, searches and logs with a bare 400 at random. tiny_http
    /// drains a body of known length that a handler leaves unread, but not a chunked one: what
    /// the handler left (the whole body, or only the last, empty chunk after a pack read to its
    /// trailer) stayed in the connection, and the next request on it, of any kind, parsed as
    /// garbage. Every answer now reads its request's body to the end first.
    /// `/busy` counts a request until its answer is written, and never itself or `/health`.
    #[test]
    fn busy_counts_the_requests_being_served_until_they_are_answered() {
        let data = std::env::temp_dir().join(format!("busy-{}", std::process::id()));
        let cfg = Cfg { data, gateway: String::new(), inbound: "s".into(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let addr = serve(cfg);
        let busy = || {
            let mut c = TcpStream::connect(addr).unwrap();
            c.write_all(b"GET /busy HTTP/1.1\r\nHost: e\r\nConnection: close\r\n\r\n").unwrap();
            let mut out = String::new();
            c.read_to_string(&mut out).unwrap();
            out.rsplit("\r\n\r\n").next().unwrap().parse::<usize>().unwrap()
        };
        let before = busy();
        // A request whose body is still arriving (a push streaming in): served, so counted.
        let mut push = TcpStream::connect(addr).unwrap();
        push.write_all(b"POST /nowhere HTTP/1.1\r\nHost: e\r\nx-githost-secret: s\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n").unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while busy() == before {
            assert!(std::time::Instant::now() < deadline, "the streaming request was never counted");
            thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(busy(), before + 1);
        // Its body ends and it's answered: no longer counted.
        push.write_all(b"0\r\n\r\n").unwrap();
        let mut r = BufReader::new(push);
        assert_eq!(response(&mut r), 404);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while busy() != before {
            assert!(std::time::Instant::now() < deadline, "the answered request is still counted");
            thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    #[test]
    fn a_chunked_body_answered_early_leaves_the_connection_clean_for_the_next_request() {
        let data = std::env::temp_dir().join(format!("keepalive-{}", std::process::id()));
        let cfg = Cfg { data, gateway: String::new(), inbound: "s".into(), egress: String::new(), grants: Arc::default(), fill: Arc::default(), wait: crate::flight::WAIT_CAP };
        let addr = serve(cfg);
        let mut c = TcpStream::connect(addr).unwrap();
        c.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();
        let mut r = BufReader::new(c.try_clone().unwrap());
        let chunked = |path: &str, secret: &str| {
            format!("POST {path} HTTP/1.1\r\nHost: e\r\n{secret}Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n")
        };
        // Refused before anything reads the body: no secret, then a path that names no route.
        for (first, status) in [(chunked("/repos/r/receive-pack", ""), 403), (chunked("/nowhere", "x-githost-secret: s\r\n"), 404)] {
            c.write_all(first.as_bytes()).unwrap();
            assert_eq!(response(&mut r), status);
            c.write_all(b"GET /health HTTP/1.1\r\nHost: e\r\n\r\n").unwrap();
            assert_eq!(response(&mut r), 200, "the request after a chunked body answered early");
        }
    }
}

#[cfg(test)]
mod merge_fetch_tests {
    use super::*;
    use ref_delta_tests::git;

    /// A client that holds both sides of a merge gets the merge commit and its root tree, not what
    /// the merged side brought: gix's union over the parents sent githost/program's merged project
    /// branches again on every fetch (750-900 MB to agents a few commits behind on every branch).
    #[test]
    fn a_fetch_of_a_merge_whose_sides_the_client_holds_sends_only_the_merge() {
        let r = crate::merge::tests::Repo::new("merge-fetch");
        r.commit("README.md", "hi\n", "base");
        r.git(&["checkout", "-qb", "side"]);
        let big: String = (0..40_000).map(|i| format!("{i:x}")).collect();
        let side = r.commit("side/big.txt", &big, "side brings a large file");
        r.git(&["checkout", "-q", "main"]);
        let a = r.commit("notes.md", "a note\n", "main moves on");
        r.git(&["merge", "-q", "--no-ff", "-m", "merge side", "side"]);
        let merge = r.head();
        let mut db = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        db.prevent_pack_unload();
        let pack = |common: &[ObjectId]| {
            let mut out = Vec::new();
            write_pack_between(&db, &[merge], common, &mut out).unwrap();
            let objects = u32::from_be_bytes(out[8..12].try_into().unwrap());
            (objects, out.len())
        };
        // Holding both sides: the merge commit and its root tree.
        let (objects, bytes) = pack(&[a, side]);
        assert_eq!(objects, 2, "{bytes} bytes");
        assert!(bytes < 2_000, "{bytes} bytes");
        // Holding only main's side: the side's commit, its trees and the large file come too.
        let (objects, bytes) = pack(&[a]);
        assert!(objects >= 5 && bytes > 20_000, "{objects} objects, {bytes} bytes");
    }

    /// A shallow client's haves hold their history only down to its shallow commits (plat-git's
    /// failing fetch of githost/program, 2026-12-16). A want that's an old ancestor of a have,
    /// below the client's boundary, is sent, where hiding the have's whole history left it out and
    /// git said "bad object"; a commit on top of the client's shallow commit comes with only its
    /// additions; and the client's own git finds both complete. A client that isn't shallow has
    /// the old want, and gets nothing.
    #[test]
    fn a_shallow_client_gets_a_want_below_its_boundary() {
        let r = crate::merge::tests::Repo::new("shallow-haves");
        r.commit("README.md", "one\n", "one");
        let old = r.head();
        r.commit("README.md", "two\n", "two");
        let have = r.head();
        r.git(&["branch", "at-two"]);
        r.commit("NEW.md", "three\n", "three");
        let next = r.head();
        let db = crate::odb_at(&r.dir.join(".git/objects")).unwrap();
        let pack = |wants: Vec<ObjectId>, client_shallow: HashSet<ObjectId>| {
            let spec = FetchSpec { wants, common: vec![have], client_shallow, deepen: None, filter: filter::Filter::default(), tags: Vec::new() };
            let mut out = Vec::new();
            write_pack(&db, &spec, None, &mut out, &mut Built::default()).unwrap();
            out
        };
        let objects = |out: &[u8]| u32::from_be_bytes(out[8..12].try_into().unwrap());
        // Not shallow: `have`'s history holds the old want, so nothing is sent.
        assert_eq!(objects(&pack(vec![old], HashSet::new())), 0, "a full client gets nothing it has");
        // Depth 1 at `have`: the old want and its tree and blob; `next` with only what it adds.
        let client = r.dir.with_extension("client");
        let _ = std::fs::remove_dir_all(&client);
        let url = format!("file://{}", r.dir.display());
        git(&r.dir, &["clone", "-q", "--depth", "1", "--branch", "at-two", &url, client.to_str().unwrap()], "");
        let out = pack(vec![old, next], HashSet::from([have]));
        assert_eq!(objects(&out), 3 + 3, "old's commit, tree, blob; next's commit, tree, NEW.md");
        let mut child = std::process::Command::new("git")
            .args(["index-pack", "--stdin"])
            .current_dir(&client)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        std::io::Write::write_all(child.stdin.as_mut().unwrap(), &out).unwrap();
        assert!(child.wait().unwrap().success(), "the client's git takes the pack");
        git(&client, &["rev-list", "--objects", &old.to_string(), &next.to_string()], "");
    }

    /// A shallow clone deepened after a rewrite set its old boundary apart: the boundary isn't in the
    /// packs this request lists, and git's upload-pack skips such a line, so the deepen goes on from
    /// the wants as if the client weren't shallow there.
    #[test]
    fn a_deepen_from_a_shallow_commit_not_here_skips_it() {
        let r = crate::merge::tests::Repo::new("deepen-gone");
        r.commit("README.md", "hi\n", "one");
        r.commit("README.md", "hi again\n", "two");
        let tip = r.head();
        let db = crate::odb_at(&r.dir.join(".git/objects")).unwrap();
        let gone = "9".repeat(40);
        let spec = |client_shallow: HashSet<ObjectId>| FetchSpec {
            wants: vec![tip],
            common: Vec::new(),
            client_shallow,
            deepen: None,
            filter: filter::Filter::default(),
            tags: Vec::new(),
        };
        let raw: HashSet<ObjectId> = parse_oids(std::slice::from_ref(&gone)).into_iter().collect();
        assert!(shallow_walk(&db, &spec(raw), &Deepen::Relative(1)).is_err(), "walking from it fails");
        let known = client_shallows(&db, &[gone, tip.to_string()]);
        assert_eq!(known, HashSet::from([tip]), "only what's here");
        let walked = shallow_walk(&db, &spec(client_shallows(&db, &["9".repeat(40)])), &Deepen::Relative(1)).unwrap();
        assert_eq!(walked.commits.len(), 2, "the history from the wants");
    }

    /// 150's shape (reclaim.rs `reach_tests`): `entries/` is just `.keep`, then `.keep` and `foo`,
    /// then put back as it was. A clone's one walk must open every tree it marks seen: one that took
    /// the restoring commit's diff for the directory (TreeAdditionsComparedToAncestor) left the empty
    /// blob out of the clone.
    #[test]
    fn a_clone_of_a_directory_put_back_as_it_was_holds_what_it_holds() {
        let r = crate::merge::tests::Repo::new("clone-back");
        let blob = |s: &str| git(&r.dir, &["hash-object", "-w", "--stdin"], s);
        let (keep, foo, readme) = (blob(""), blob("foo\n"), blob("hi\n"));
        let tree = |lines: &str| git(&r.dir, &["mktree"], lines);
        let entries1 = tree(&format!("100644 blob {keep}\t.keep\n"));
        let entries2 = tree(&format!("100644 blob {keep}\t.keep\n100644 blob {foo}\tfoo\n"));
        let root1 = tree(&format!("040000 tree {entries1}\tentries\n100644 blob {readme}\tREADME\n"));
        let root2 = tree(&format!("040000 tree {entries2}\tentries\n100644 blob {readme}\tREADME\n"));
        let c1 = git(&r.dir, &["commit-tree", &root1, "-m", "r"], "");
        let c2 = git(&r.dir, &["commit-tree", &root2, "-p", &c1, "-m", "a"], "");
        let c3 = git(&r.dir, &["commit-tree", &root1, "-p", &c2, "-m", "b"], "");
        let db = crate::odb_at(&r.dir.join(".git/objects")).unwrap();
        let mut out = Vec::new();
        write_pack_between(&db, &[ObjectId::from_hex(c3.as_bytes()).unwrap()], &[], &mut out).unwrap();
        let file = r.dir.join("sent.pack");
        std::fs::write(&file, &out).unwrap();
        git(&r.dir, &["index-pack", file.to_str().unwrap()], "");
        let listed = git(&r.dir, &["verify-pack", "-v", r.dir.join("sent.idx").to_str().unwrap()], "");
        let sent: HashSet<&str> = listed.lines().filter_map(|l| l.split_whitespace().next().filter(|id| id.len() == 40)).collect();
        assert!(sent.contains(keep.as_str()), "the empty blob in entries/ is sent");
        assert_eq!(sent.len(), 3 + 4 + 3, "3 commits, 4 trees, 3 blobs: {sent:?}");
    }

    #[test]
    fn a_receives_done_line_names_its_refs_and_how_many_past_the_cap() {
        let c = |n: &str| githost_wire::Command { old: "0".repeat(40), new: "1".repeat(40), name: n.to_owned() };
        assert_eq!(refs_said(&[]), "none");
        assert_eq!(refs_said(&[c("refs/heads/main"), c("refs/tags/v1")]), "refs/heads/main, refs/tags/v1");
        let many: Vec<_> = (0..REFS_SAID + 3).map(|i| c(&format!("refs/heads/q{i}"))).collect();
        let said = refs_said(&many);
        assert!(said.ends_with("refs/heads/q7 +3 more"), "{said}");
        let long = format!("refs/heads/{}", "x".repeat(500));
        assert_eq!(refs_said(&[c(&long)]), format!("{}…", &long[..REF_SAID_CHARS]));
    }

    /// Only a whole clone with no restricted reader shares a flight: anything that narrows or thins
    /// the pack, or a reader whose wants are judged, builds its own.
    #[test]
    fn only_an_unrestricted_whole_clone_shares_a_flight() {
        let id = ObjectId::from_hex(b"1111111111111111111111111111111111111111").unwrap();
        let whole = || FetchSpec { wants: vec![id], common: Vec::new(), client_shallow: HashSet::new(), deepen: None, filter: filter::Filter::default(), tags: Vec::new() };
        assert!(shares_a_flight(&whole(), false));
        assert!(!shares_a_flight(&whole(), true), "a restricted reader");
        assert!(!shares_a_flight(&FetchSpec { common: vec![id], ..whole() }, false), "haves");
        assert!(!shares_a_flight(&FetchSpec { client_shallow: HashSet::from([id]), ..whole() }, false), "a shallow client");
        assert!(!shares_a_flight(&FetchSpec { deepen: Some(Deepen::Depth(1)), ..whole() }, false), "deepen");
        assert!(!shares_a_flight(&FetchSpec { filter: filter::parse(Some("blob:none")).unwrap_or_else(|_| panic!("a filter")), ..whole() }, false), "a filter");
    }

    /// A clone (nothing in common) walks the trees once with one seen set, instead of diffing each
    /// commit against its parents: it must send exactly what the history reaches, no more and no
    /// less, through merges, moves, deletions and restorations. A fetch with haves still diffs.
    #[test]
    fn a_clone_sends_exactly_what_the_history_reaches() {
        let r = crate::merge::tests::Repo::new("clone-walk");
        r.commit("README.md", "hi\n", "base");
        r.commit("src/a/one.txt", "one\n", "a file deep down");
        r.git(&["checkout", "-qb", "side"]);
        r.commit("src/b/two.txt", "two\n", "side adds");
        r.git(&["mv", "src/a/one.txt", "moved.txt"]);
        r.git(&["commit", "-qm", "side moves"]);
        r.git(&["checkout", "-q", "main"]);
        r.git(&["rm", "-q", "README.md"]);
        r.git(&["commit", "-qm", "main deletes"]);
        r.commit("README.md", "hi\n", "main restores");
        // A directory taken away and put back as it was: the same tree again.
        r.git(&["rm", "-rq", "src"]);
        r.git(&["commit", "-qm", "main drops src"]);
        r.git(&["checkout", "-q", "HEAD~1", "--", "src"]);
        r.git(&["commit", "-qm", "main puts src back"]);
        r.git(&["merge", "-q", "--no-ff", "-m", "merge side", "side"]);
        let (tip, side) = (r.head(), ObjectId::from_hex(r.git(&["rev-parse", "side"]).trim().as_bytes()).unwrap());
        let mut db = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        db.prevent_pack_unload();
        let sent = |common: &[ObjectId]| -> HashSet<String> {
            let mut out = Vec::new();
            write_pack_between(&db, &[tip], common, &mut out).unwrap();
            let file = r.dir.join("sent.pack");
            std::fs::write(&file, &out).unwrap();
            r.git(&["index-pack", file.to_str().unwrap()]);
            let listed = r.git(&["verify-pack", "-v", r.dir.join("sent.idx").to_str().unwrap()]);
            listed.lines().filter_map(|l| l.split_whitespace().next().filter(|id| id.len() == 40).map(str::to_owned)).collect()
        };
        let reached = |range: &[&str]| -> HashSet<String> {
            r.git(&[&["rev-list", "--objects"][..], range].concat()).lines().map(|l| l[..40].to_owned()).collect()
        };
        let all = reached(&[&tip.to_string()]);
        assert_eq!(sent(&[]), all);
        // With a have, per commit against its parents (new_objects): all the side lacks, and less
        // than a clone. Per path, so a blob the side holds elsewhere may come again.
        let fetched = sent(&[side]);
        assert!(reached(&[&tip.to_string(), &format!("^{side}")]).is_subset(&fetched), "{fetched:?}");
        assert!(!fetched.contains(&side.to_string()) && fetched.len() < all.len(), "{fetched:?}");
    }
}

#[cfg(test)]
mod subject_tests {
    use super::{subject_of, SUBJECT_CHARS};

    #[test]
    fn a_subject_is_the_first_line_cut_to_its_length() {
        assert_eq!(subject_of(b"Add the thing\n\nWhy it matters.\n").as_deref(), Some("Add the thing"));
        assert_eq!(subject_of(b"Windows line\r\nmore").as_deref(), Some("Windows line"));
        assert_eq!(subject_of(b"").as_deref(), None);
        assert_eq!(subject_of(b"\nbody only").as_deref(), None);
        let long = "\u{e9}".repeat(SUBJECT_CHARS + 5);
        let cut = subject_of(long.as_bytes()).unwrap_or_default();
        assert_eq!(cut.chars().count(), SUBJECT_CHARS);
    }
}

#[cfg(test)]
mod fill_tests {
    use super::*;
    use crate::upload_bench::{Net, gateway};

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t.invalid"]).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}");
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }

    /// A repository of a few commits whose files don't compress, in one pack → its pack's path
    /// (without the extension) and its tip.
    fn packed(dir: &Path, n: usize) -> (PathBuf, String) {
        git(dir, &["init", "-q"]);
        let mut x = n as u64 + 1;
        for i in 0..n {
            let noise: Vec<u8> = (0..20_000).map(|_| { x = x.wrapping_mul(6364136223846793005).wrapping_add(1); (x >> 33) as u8 }).collect();
            std::fs::write(dir.join(format!("f{i}.bin")), noise).unwrap();
            git(dir, &["add", "."]);
            git(dir, &["commit", "-qm", &format!("c{i}")]);
        }
        git(dir, &["repack", "-adq"]);
        let pack = std::fs::read_dir(dir.join(".git/objects/pack")).unwrap().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == "pack")).unwrap();
        (pack.with_extension(""), git(dir, &["rev-parse", "HEAD"]))
    }

    /// A fetch with haves on a cold cache is answered by range, without waiting on a fill, and the
    /// cache fills behind it; a clone on a cold cache is left to the fill, whole.
    #[test]
    fn a_fetch_with_haves_on_a_cold_cache_reads_by_range() {
        let root = std::env::temp_dir().join(format!("fetch-by-range-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (remote, src) = (root.join("remote"), root.join("src"));
        std::fs::create_dir_all(&remote).unwrap();
        std::fs::create_dir_all(&src).unwrap();
        let (pack, tip) = packed(&src, 5);
        let have = git(&src, &["rev-parse", "HEAD~2"]);
        // Two repositories of the same pack: one fetched with haves, one cloned.
        for r in ["r", "q"] {
            std::fs::copy(pack.with_extension("pack"), remote.join(format!("{r}_p0.pack"))).unwrap();
            std::fs::copy(pack.with_extension("idx"), remote.join(format!("{r}_p0.idx"))).unwrap();
        }
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, Arc::default());
        let cfg = Cfg { data: root.join("data"), inbound: "s".into(), ..crate::upload_tests::cfg(&url) };
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let addr = server.server_addr().to_ip().unwrap();
        let serving = cfg.clone();
        thread::spawn(move || {
            for req in server.incoming_requests() {
                let cfg = serving.clone();
                thread::spawn(move || handle(&cfg, req));
            }
        });
        let pkt = |s: &str| format!("{:04x}{s}", s.len() + 4);
        let ask = |repo: &str, have: &str| -> Vec<u8> {
            let body = pkt(&format!("want {tip} ofs-delta side-band-64k\n")) + "0000" + &pkt(&format!("have {have}\n")) + &pkt("done\n");
            let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(std::time::Duration::from_secs(20))).build().into();
            let mut res = agent.post(format!("http://{addr}/repos/{repo}/upload-pack")).header("x-githost-secret", "s").header("x-githost-packs", &format!("{repo}/p0.pack")).send(body.as_bytes()).unwrap();
            res.body_mut().read_to_vec().unwrap()
        };
        // The pack's object count: its header, at the start of the first side-band data packet.
        let objects = |body: &[u8]| {
            let at = body.windows(4).position(|w| w == b"PACK").expect("a pack");
            u32::from_be_bytes(body[at + 8..at + 12].try_into().unwrap())
        };
        let fetched = ask("r", &have);
        assert!(String::from_utf8_lossy(&fetched).contains("cache cold, read by range"), "{}", String::from_utf8_lossy(&fetched));
        // Two commits' objects, each a commit, a tree and a file.
        assert_eq!(objects(&fetched), 6, "the objects the client lacks");
        let filled = std::time::Instant::now();
        while !cached(&cfg, "r", "r/p0.pack") {
            assert!(filled.elapsed() < std::time::Duration::from_secs(10), "the cache never filled behind the fetch");
            thread::sleep(std::time::Duration::from_millis(10));
        }
        // Haves none of it holds: by range leaves it before a byte is sent, and the fill answers it.
        let cloned = ask("q", &"1".repeat(40));
        assert!(String::from_utf8_lossy(&cloned).contains("cache filled 1 of its packs"), "{}", String::from_utf8_lossy(&cloned));
        assert_eq!(objects(&cloned), 15, "the whole history");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A page of history on a cold cache is read by range, nothing filled, as the filled cache
    /// answers it; a file's history fills.
    #[test]
    fn a_log_on_a_cold_cache_reads_by_range() {
        let root = std::env::temp_dir().join(format!("log-by-range-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (remote, src) = (root.join("remote"), root.join("src"));
        std::fs::create_dir_all(&remote).unwrap();
        std::fs::create_dir_all(&src).unwrap();
        let (pack, tip) = packed(&src, 6);
        let hide = git(&src, &["rev-parse", "HEAD~4"]);
        std::fs::copy(pack.with_extension("pack"), remote.join("r_p0.pack")).unwrap();
        std::fs::copy(pack.with_extension("idx"), remote.join("r_p0.idx")).unwrap();
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, Arc::default());
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys = vec!["r/p0.pack".to_owned()];
        let o = serde_json::json!({"start": [tip], "hide": [hide], "limit": 3});
        let Some(api::Out::Json(200, cold)) = by_range::read(&cfg, "r", "log", &o, &keys).unwrap() else { panic!("not answered by range") };
        assert!(!cached(&cfg, "r", "r/p0.pack"), "a log filled the cache");
        assert_eq!(cold.as_array().map(Vec::len), Some(3), "{cold}");
        assert!(by_range::read(&cfg, "r", "log", &serde_json::json!({"start": [tip], "path": "f0.bin"}), &keys).unwrap().is_none(), "a file's history fills");
        let view = View::of(&cfg, "r", &keys).unwrap();
        let Ok(api::Out::Json(200, filled)) = api::log(&api::open(view.dir()).unwrap(), &o) else { panic!("the filled log failed") };
        assert_eq!(cold, filled);
        drop(view);
        std::fs::remove_dir_all(&root).ok();
    }

    /// A commit's page on a cold cache is read by range, nothing filled, word for word as the filled
    /// cache answers it: edits, a new directory, a deletion, a rename, a mode change, a symlink, a
    /// directory become a file, a root commit. One not here, and one past COMMIT_FILES, fill.
    #[test]
    fn a_commit_on_a_cold_cache_reads_by_range() {
        let root = std::env::temp_dir().join(format!("commit-by-range-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (remote, src) = (root.join("remote"), root.join("src"));
        std::fs::create_dir_all(&remote).unwrap();
        std::fs::create_dir_all(src.join("a/b")).unwrap();
        git(&src, &["init", "-q"]);
        let text = |n: usize| (0..n).map(|i| format!("line {i} of some text that is long enough to diff\n")).collect::<String>();
        let commit = |m: &str| {
            git(&src, &["add", "-A"]);
            git(&src, &["commit", "-qm", m]);
            git(&src, &["rev-parse", "HEAD"])
        };
        std::fs::write(src.join("a/b/one.txt"), text(40)).unwrap();
        std::fs::write(src.join("a/two.txt"), text(30)).unwrap();
        std::fs::write(src.join("top.txt"), "top\n").unwrap();
        std::fs::create_dir_all(src.join("gone")).unwrap();
        std::fs::write(src.join("gone/x.txt"), "x\n").unwrap();
        let first = commit("root");
        std::fs::write(src.join("a/b/one.txt"), text(41)).unwrap();
        std::fs::create_dir_all(src.join("new/deep")).unwrap();
        std::fs::write(src.join("new/deep/f.rs"), "fn main() {}\n").unwrap();
        std::fs::remove_file(src.join("top.txt")).unwrap();
        let edits = commit("edit, add a directory, delete");
        git(&src, &["mv", "a/two.txt", "a/b/moved.txt"]);
        let renamed = commit("rename");
        git(&src, &["update-index", "--chmod=+x", "a/b/one.txt"]);
        git(&src, &["commit", "-qm", "mode"]);
        let mode = git(&src, &["rev-parse", "HEAD"]);
        std::os::unix::fs::symlink("a/b/one.txt", src.join("link")).unwrap();
        std::fs::remove_dir_all(src.join("gone")).unwrap();
        std::fs::write(src.join("gone"), "now a file\n").unwrap();
        let swapped = commit("a symlink, and a directory become a file");
        for i in 0..120 {
            std::fs::write(src.join(format!("new/many{i}.txt")), format!("{i}\n")).unwrap();
        }
        let many = commit("past COMMIT_FILES");
        git(&src, &["repack", "-adq"]);
        let pack = std::fs::read_dir(src.join(".git/objects/pack")).unwrap().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == "pack")).unwrap();
        std::fs::copy(&pack, remote.join("r_p0.pack")).unwrap();
        std::fs::copy(pack.with_extension("idx"), remote.join("r_p0.idx")).unwrap();
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, Arc::default());
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys = vec!["r/p0.pack".to_owned()];
        let mut cold = Vec::new();
        for (id, hl) in [(&first, false), (&edits, true), (&renamed, false), (&mode, false), (&swapped, true)] {
            let o = serde_json::json!({"oid": id, "hl": hl});
            let Some(api::Out::Json(200, v)) = by_range::read(&cfg, "r", "commit", &o, &keys).unwrap() else { panic!("{id} not answered by range") };
            cold.push((o, v));
        }
        assert!(!cached(&cfg, "r", "r/p0.pack"), "a commit filled the cache");
        assert!(by_range::read(&cfg, "r", "commit", &serde_json::json!({"oid": many}), &keys).unwrap().is_none(), "a commit past COMMIT_FILES fills");
        assert!(by_range::read(&cfg, "r", "commit", &serde_json::json!({"oid": "1".repeat(40)}), &keys).unwrap().is_none(), "one not here fills, to be answered there");
        let view = View::of(&cfg, "r", &keys).unwrap();
        let g = api::open(view.dir()).unwrap();
        for (o, v) in &cold {
            let Ok(api::Out::Json(200, filled)) = code::commit(&cfg, &g, o) else { panic!("the filled commit failed") };
            assert_eq!(v, &filled, "{o}");
        }
        // A rename needs both blobs read: the case a tree walk alone would miss.
        assert_eq!(cold[2].1["files"][0]["status"], "renamed", "{}", cold[2].1);
        drop(view);
        std::fs::remove_dir_all(&root).ok();
    }

    /// The packs come into the cache with the indexes stored beside them, in many ranges and
    /// several at once; one with no stored index is indexed as it arrives, and one whose stored
    /// index isn't its own fails the fill.
    #[test]
    fn a_fill_takes_the_stored_index_and_indexes_only_a_pack_without_one() {
        let root = std::env::temp_dir().join(format!("fill-stored-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let remote = root.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        let mut tips = Vec::new();
        for (i, n) in [(0, 3), (1, 2), (2, 4)] {
            let src = root.join(format!("src{i}"));
            std::fs::create_dir_all(&src).unwrap();
            let (pack, tip) = packed(&src, n);
            std::fs::copy(pack.with_extension("pack"), remote.join(format!("r_p{i}.pack"))).unwrap();
            // p1 was stored before indexes were.
            if i != 1 {
                std::fs::copy(pack.with_extension("idx"), remote.join(format!("r_p{i}.idx"))).unwrap();
            }
            tips.push(ObjectId::from_hex(tip.as_bytes()).unwrap());
        }
        // p3: p0's bytes beside p2's index.
        std::fs::copy(remote.join("r_p0.pack"), remote.join("r_p3.pack")).unwrap();
        std::fs::copy(remote.join("r_p2.idx"), remote.join("r_p3.idx")).unwrap();
        FILL_PART.store(4 << 10, std::sync::atomic::Ordering::Relaxed);
        let gets = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, gets.clone());
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys: Vec<String> = (0..3).map(|i| format!("r/p{i}.pack")).collect();
        let mut filled = Filled::default();
        drop(ensure_packs_counted(&cfg, "r", &keys, &mut filled).unwrap());
        assert_eq!((filled.fetched, filled.indexed), (3, 1), "{filled}");
        assert!(root.join("remote/r_p1.idx").exists(), "the index made for p1 is stored beside it");
        assert!(gets.load(std::sync::atomic::Ordering::Relaxed) > 20, "each pack in many ranges");
        let view = View::of(&cfg, "r", &keys).unwrap();
        let db = view.odb().unwrap();
        for t in &tips {
            assert!(db.exists(t), "{t}");
        }
        drop(view);
        let e = ensure_packs_counted(&cfg, "r", &["r/p3.pack".to_owned()], &mut Filled::default()).err().unwrap().to_string();
        assert!(e.contains("doesn't match its stored index"), "{e}");
        assert!(!cached(&cfg, "r", "r/p3.pack"));
        // A job that writes from the packs reads them through first: those filled by ranges are
        // marked until then, the one indexed here never is.
        let pack_dir = objects_dir(&cfg, "r").join("pack");
        let marks = || std::fs::read_dir(&pack_dir).unwrap().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "unverified")).count();
        assert_eq!(marks(), 2);
        verify_filled(&cfg, "r", &keys).unwrap();
        assert_eq!(marks(), 0);
        FILL_PART.store(16 << 20, std::sync::atomic::Ordering::Relaxed);
        std::fs::remove_dir_all(&root).ok();
    }

    /// A fill that can never fit on the engine's disk is refused at its first range, before the
    /// pack is downloaded: here a pack R2 says is 2^60 bytes long.
    #[test]
    fn a_fill_larger_than_the_disk_is_refused_before_it_downloads() {
        let root = std::env::temp_dir().join(format!("fill-fits-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let (pack, _) = packed(&src, 1);
        let idx = std::fs::read(pack.with_extension("idx")).unwrap();
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let gets = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        thread::spawn({
            let gets = gets.clone();
            move || {
                for req in server.incoming_requests() {
                    gets.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    if req.url().ends_with(".idx") {
                        req.respond(tiny_http::Response::from_data(idx.clone())).ok();
                        continue;
                    }
                    // The first range of a pack far larger than any disk.
                    let part = FILL_PART.load(std::sync::atomic::Ordering::Relaxed);
                    let range = tiny_http::Header::from_bytes("content-range", format!("bytes 0-{}/{}", part - 1, 1u64 << 60)).unwrap();
                    req.respond(tiny_http::Response::from_data(vec![0u8; usize::try_from(part).unwrap()]).with_header(range)).ok();
                }
            }
        });
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let t = std::time::Instant::now();
        let e = ensure_packs_counted(&cfg, "r", &["r/huge.pack".to_owned()], &mut Filled::default()).err().unwrap().to_string();
        assert!(e.contains("only from a ready cover"), "{e}");
        assert_eq!(gets.load(std::sync::atomic::Ordering::Relaxed), 2, "the index and the first range, nothing more");
        assert!(t.elapsed() < std::time::Duration::from_secs(5), "{:?}", t.elapsed());
        assert!(!cached(&cfg, "r", "r/huge.pack"));
        std::fs::remove_dir_all(&root).ok();
    }

    /// A cold fill of many small packs is about one round trip, not two per pack in waves of a few:
    /// the packs go at once, and each one's index and first range together. Judged by the gets in
    /// flight at once, not the time: under the whole suite's load the time said nothing (2.6 s for
    /// what takes 0.25 s alone).
    #[test]
    fn a_cold_fill_of_many_small_packs_takes_about_one_round_trip() {
        let root = std::env::temp_dir().join(format!("fill-wide-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let remote = root.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        let n = 16;
        for i in 0..n {
            let src = root.join(format!("src{i}"));
            std::fs::create_dir_all(&src).unwrap();
            let (pack, _) = packed(&src, i % 3 + 1);
            std::fs::copy(pack.with_extension("pack"), remote.join(format!("r_p{i}.pack"))).unwrap();
            std::fs::copy(pack.with_extension("idx"), remote.join(format!("r_p{i}.idx"))).unwrap();
        }
        let rtt = std::time::Duration::from_millis(200);
        let (url, peak) = crate::upload_bench::gateway_peak(remote, Net { rtt, mbps: None });
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys: Vec<String> = (0..n).map(|i| format!("r/p{i}.pack")).collect();
        let mut filled = Filled::default();
        drop(ensure_packs_counted(&cfg, "r", &keys, &mut filled).unwrap());
        assert_eq!(filled.fetched, n, "{filled}");
        // Every pack at once, its index beside its first range: up to 2n. Four packs at a time,
        // index then range, was 4. The ranges share the process's FILL_STREAMS with whatever else
        // runs, so only the indexes are sure to be in flight together, and not all n of them: on
        // CI's one loaded core the packs' threads start more than a round trip apart (12 of 16,
        // run 674). Half of them is still twice what the waves allowed.
        let most = peak.1.load(std::sync::atomic::Ordering::SeqCst);
        assert!(n / 2 > 4, "too few packs for half of them to tell a wide fill from waves of 4");
        assert!(most >= n / 2, "{most} gets in flight at once for {n} packs");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A flight's fill tells it the packs missing, each one filled, and the bytes as they arrive,
    /// fetched with a stored index (in ranges) or without one (indexed as read): what its
    /// followers hear before the build (flight.rs `Filling`). No flight, nothing told.
    #[test]
    fn a_flights_fill_tells_it_the_bytes_as_they_arrive() {
        let root = std::env::temp_dir().join(format!("fill-told-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let remote = root.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        let (mut bytes, mut second) = (0, 0);
        for i in 0..2 {
            let src = root.join(format!("src{i}"));
            std::fs::create_dir_all(&src).unwrap();
            let (pack, _) = packed(&src, i + 2);
            std::fs::copy(pack.with_extension("pack"), remote.join(format!("r_p{i}.pack"))).unwrap();
            let len = std::fs::metadata(pack.with_extension("pack")).unwrap().len();
            bytes += len;
            second = len;
            // The second without its index: fetched whole and indexed as it's read.
            if i == 0 {
                std::fs::copy(pack.with_extension("idx"), remote.join(format!("r_p{i}.idx"))).unwrap();
            }
        }
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, Arc::default());
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys: Vec<String> = (0..2).map(|i| format!("r/p{i}.pack")).collect();
        let filling = Arc::new(flight::Filling::default());
        {
            let _shown = flight::Preparing::set(&filling);
            drop(ensure_packs_counted(&cfg, "r", &keys, &mut Filled::default()).unwrap());
        }
        assert!(flight::filling().is_none());
        // Every byte fetched, and as much of the second's first range, fetched beside its index's
        // 404 and dropped, as arrived before the drop: bytes fetched, not bytes kept. How much that
        // is is a race (none, 4 KiB or all of it, on a loaded machine), so any of it is right.
        let (packs, of, got) = filling.get();
        assert_eq!((packs, of), (2, 2), "both packs");
        assert!((bytes..=bytes + second).contains(&got), "every byte fetched: {got} of {bytes} (+{second})");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A fill under a call that may not store (a fetch: its token's `p` is false) indexes a pack
    /// with no stored index and doesn't try to store what it made: the egress would refuse it,
    /// twice, with a 400 ms pause between, in a clone's path.
    #[test]
    fn a_fill_under_a_fetch_doesnt_try_to_store_an_index() {
        use base64::Engine as _;
        let token = |claims: &str| format!("gee_{}.mac", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims));
        let with = |egress: String| Cfg { egress, ..crate::upload_tests::cfg("") };
        assert!(!with(token(r#"{"v":3,"w":"r","p":false,"id":"x","exp":0}"#)).may_store());
        assert!(with(token(r#"{"v":3,"w":"r","p":true,"id":"x","exp":0}"#)).may_store());
        assert!(with(String::new()).may_store(), "no token: tried, as before");
        assert!(with("gee_!!.x".to_owned()).may_store(), "a token it can't read: tried");
        let root = std::env::temp_dir().join(format!("fill-fetch-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let remote = root.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let (pack, _) = packed(&src, 2);
        std::fs::copy(pack.with_extension("pack"), remote.join("r_p.pack")).unwrap();
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, Arc::default());
        let cfg = Cfg { data: root.join("data"), egress: token(r#"{"v":3,"w":"r","p":false,"id":"x","exp":0}"#), ..crate::upload_tests::cfg(&url) };
        let mut filled = Filled::default();
        drop(ensure_packs_counted(&cfg, "r", &["r/p.pack".to_owned()], &mut filled).unwrap());
        assert_eq!((filled.fetched, filled.indexed), (1, 1), "{filled}");
        assert!(!root.join("remote/r_p.idx").exists(), "nothing stored from a fetch");
        // And an index refused (403) isn't tried again 400 ms later: it would be refused again.
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let refusing = format!("http://{}", server.server_addr().to_ip().unwrap());
        let puts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        thread::spawn({
            let puts = puts.clone();
            move || {
                for req in server.incoming_requests() {
                    puts.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    req.respond(tiny_http::Response::empty(403)).ok();
                }
            }
        });
        let idx = std::fs::read_dir(objects_dir(&cfg, "r").join("pack")).unwrap().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|x| x == "idx")).unwrap();
        let t = std::time::Instant::now();
        assert!(ranged::store_index(&crate::upload_tests::cfg(&refusing), "r/p.pack", &idx).is_err());
        assert_eq!(puts.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert!(t.elapsed() < std::time::Duration::from_millis(400), "{:?}", t.elapsed());
        std::fs::remove_dir_all(&root).ok();
    }

    /// A pack filled by ranges whose bytes came in wrong in the middle (its ends, count and index
    /// all as they should be) fails the job that would write from it, and leaves the cache.
    #[test]
    fn a_job_drops_a_filled_pack_whose_bytes_fail_their_checksum() {
        let root = std::env::temp_dir().join(format!("fill-verify-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (remote, src) = (root.join("remote"), root.join("src"));
        std::fs::create_dir_all(&remote).unwrap();
        std::fs::create_dir_all(&src).unwrap();
        let (pack, _) = packed(&src, 3);
        let mut bytes = std::fs::read(pack.with_extension("pack")).unwrap();
        let mid = bytes.len() / 2;
        bytes[mid] ^= 0xff;
        std::fs::write(remote.join("r_p0.pack"), bytes).unwrap();
        std::fs::copy(pack.with_extension("idx"), remote.join("r_p0.idx")).unwrap();
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, Arc::default());
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys = vec!["r/p0.pack".to_owned()];
        drop(ensure_packs_counted(&cfg, "r", &keys, &mut Filled::default()).unwrap());
        assert!(cached(&cfg, "r", &keys[0]), "its ends and count pass");
        let e = verify_filled(&cfg, "r", &keys).unwrap_err().to_string();
        assert!(e.contains("failed its checksum"), "{e}");
        assert!(!cached(&cfg, "r", &keys[0]));
        std::fs::remove_dir_all(&root).ok();
    }
}

#[cfg(test)]
mod leaked_tests {
    use super::ref_delta_tests::git;
    use super::*;

    // Made up: a token's shape, no real one.
    fn token(account: u64, fill: char) -> String {
        format!("ghp_{}.1.{account}", fill.to_string().repeat(43))
    }

    /// A pushed pack's tokens are seen in the one pass that reads its objects: in a file, traced to its
    /// commit and path, and in a commit's message, as that commit. Never their text in what's answered.
    #[test]
    fn a_push_answers_its_tokens_by_hash_commit_and_path() {
        let root = std::env::temp_dir().join(format!("leaked-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let (in_file, in_message) = (token(101, 'A'), token(202, 'B'));
        let blob = git(&src, &["hash-object", "-w", "--stdin"], &format!("GITHOST_TOKEN={in_file}\n"));
        let clean = git(&src, &["hash-object", "-w", "--stdin"], "nothing here\n");
        let sub = git(&src, &["mktree"], &format!("100644 blob {blob}\tenv.txt\n"));
        let tree = git(&src, &["mktree"], &format!("040000 tree {sub}\tconfig\n100644 blob {clean}\tREADME\n"));
        let commit = git(&src, &["commit-tree", &tree, "-m", &format!("oops {in_message}")], "");
        let out = git(&src, &["pack-objects", "-q", "--revs", "objects/pack/pack"], &format!("{commit}\n"));
        let pack = src.join("objects/pack");
        let found = references(&pack.join(format!("pack-{out}.idx")), &pack.join(format!("pack-{out}.pack")), true).unwrap();
        assert!(!found.tokens.more);
        let db = gix::odb::at(src.join("objects"), gix::hash::Kind::Sha1).unwrap();
        let ids: Vec<ObjectId> = found.commits.iter().map(|c| ObjectId::from_hex(c.as_bytes()).unwrap()).collect();
        let mut tokens = found.tokens.found(&db, &ids).unwrap();
        tokens.sort_by_key(|t| t.account);
        assert_eq!(tokens.len(), 2, "{tokens:?}");
        assert_eq!((tokens[0].account, tokens[0].hash.as_str()), (101, leaked::hash(in_file.as_bytes()).as_str()));
        assert_eq!((tokens[0].commit.as_deref(), tokens[0].path.as_deref()), (Some(commit.as_str()), Some("config/env.txt")));
        assert_eq!((tokens[1].account, tokens[1].commit.as_deref(), tokens[1].path.as_deref()), (202, Some(commit.as_str()), None));
        let answered = serde_json::to_string(&tokens).unwrap();
        assert!(!answered.contains(&in_file[4..47]) && !answered.contains(&in_message[4..47]), "never a token's text");

        std::fs::remove_dir_all(&root).ok();
    }

    /// A pushed tree with a name no clone can check out refuses the pack, in the one pass that reads it, naming
    /// the tree and the name; one with names only Windows can't hold, as git and GitHub take them, is read.
    #[test]
    fn a_push_with_a_name_no_clone_can_check_out_is_refused() {
        let root = std::env::temp_dir().join(format!("names-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = git(&src, &["hash-object", "-w", "--stdin"], "x\n");
        let sub = git(&src, &["mktree"], &format!("100644 blob {blob}\tconfig\n"));
        // Each name in a tree of its own, pushed alone: the refusal, and the words it's refused with.
        let pushed = |entry: String| {
            let tree = git(&src, &["mktree"], &format!("{entry}\n100644 blob {blob}\tREADME\n"));
            let commit = git(&src, &["commit-tree", &tree, "-m", "names"], "");
            let out = git(&src, &["pack-objects", "-q", "--revs", "objects/pack/pack"], &format!("{commit}\n"));
            let pack = src.join("objects/pack");
            (tree, references(&pack.join(format!("pack-{out}.idx")), &pack.join(format!("pack-{out}.pack")), true))
        };
        let long = "x".repeat(256);
        for (entry, words) in [
            (format!("040000 tree {sub}\t.git"), ".git"),
            (format!("040000 tree {sub}\t.GIT"), ".git"),
            (format!("040000 tree {sub}\tgit~1"), ".git"),
            (format!("040000 tree {sub}\t.git."), ".git"),
            (format!("120000 blob {blob}\t.gitmodules"), ".gitmodules"),
            (format!("100644 blob {blob}\t{long}.md"), "255 bytes"),
            (format!("040000 tree {sub}\t{long}"), "255 bytes"),
        ] {
            let (tree, found) = pushed(entry.clone());
            let refused = found.err().map(|e| e.to_string()).unwrap_or_default();
            assert!(refused.starts_with(&format!("tree {tree}: ")) && refused.contains(words), "{entry:.40}: {refused:?}");
        }
        assert!(pushed(format!("040000 tree {sub}\t.github")).1.is_ok());
        assert!(pushed(format!("100644 blob {blob}\taux")).1.is_ok());
        assert!(pushed(format!("100644 blob {blob}\ta:b.md")).1.is_ok());
        assert!(pushed(format!("100644 blob {blob}\t{}.md", "x".repeat(252))).1.is_ok());
        assert!(pushed(format!("100644 blob {blob}\t.gitmodules")).1.is_ok());
        std::fs::remove_dir_all(&root).ok();
    }

    /// A token-shaped string whose account id no account can have (past 2^53 - 1) is no token, and the real
    /// one beside it in the same push is still answered, so it's revoked: an answer naming such an id is one
    /// the Repo can't read, and would leave every token in the push unrevoked.
    #[test]
    fn an_id_no_account_can_have_leaves_the_real_token_beside_it_answered() {
        let root = std::env::temp_dir().join(format!("leaked-id-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let (made_up, real) = (format!("ghp_{}.1.9007199254740992", "C".repeat(43)), token(303, 'D'));
        let blob = git(&src, &["hash-object", "-w", "--stdin"], &format!("A={made_up}\nB={real}\n"));
        let tree = git(&src, &["mktree"], &format!("100644 blob {blob}\tkeys.env\n"));
        let commit = git(&src, &["commit-tree", &tree, "-m", "two"], "");
        let out = git(&src, &["pack-objects", "-q", "--revs", "objects/pack/pack"], &format!("{commit}\n"));
        let pack = src.join("objects/pack");
        let found = references(&pack.join(format!("pack-{out}.idx")), &pack.join(format!("pack-{out}.pack")), true).unwrap();
        let db = gix::odb::at(src.join("objects"), gix::hash::Kind::Sha1).unwrap();
        let ids: Vec<ObjectId> = found.commits.iter().map(|c| ObjectId::from_hex(c.as_bytes()).unwrap()).collect();
        let tokens = found.tokens.found(&db, &ids).unwrap();
        assert_eq!(tokens.len(), 1, "{tokens:?}");
        assert_eq!((tokens[0].account, tokens[0].hash.as_str()), (303, leaked::hash(real.as_bytes()).as_str()));
        assert_eq!((tokens[0].path.as_deref(), tokens[0].line), (Some("keys.env"), 2));
        assert!(found.tokens.refusing(&[], false).is_some(), "and it refuses the push");

        std::fs::remove_dir_all(&root).ok();
    }
}

#[cfg(test)]
mod by_range_fetch_bench {
    use super::*;
    use std::os::unix::fs::FileExt;

    /// A pack's ranges from its file, each read after a round trip of `rtt`.
    struct Slow {
        path: PathBuf,
        rtt: std::time::Duration,
    }

    impl ranged::Ranges for Slow {
        fn read(&self, _: &str, start: u64, end: u64) -> Res<(Vec<u8>, u64)> {
            thread::sleep(self.rtt);
            let f = std::fs::File::open(&self.path)?;
            let len = f.metadata()?.len();
            let mut out = vec![0; (end.min(len) - start) as usize];
            f.read_exact_at(&mut out, start)?;
            Ok((out, len))
        }
    }

    /// A fetch with haves, built from a pack read by range against the same from its file: the gets
    /// and time it costs. BENCH_PACK (a .pack with its .idx), BENCH_WANT, BENCH_HAVE, BENCH_RTT_MS.
    #[test]
    #[ignore]
    fn a_fetch_with_haves_by_range() {
        let pack = PathBuf::from(std::env::var("BENCH_PACK").unwrap());
        let want = ObjectId::from_hex(std::env::var("BENCH_WANT").unwrap().as_bytes()).unwrap();
        let have = ObjectId::from_hex(std::env::var("BENCH_HAVE").unwrap().as_bytes()).unwrap();
        let rtt = std::time::Duration::from_millis(std::env::var("BENCH_RTT_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(0));
        let spec = || FetchSpec { wants: vec![want], common: vec![have], client_shallow: HashSet::new(), deepen: None, filter: filter::Filter::default(), tags: Vec::new() };

        let t = std::time::Instant::now();
        let db = odb_at(pack.parent().unwrap().parent().unwrap()).unwrap();
        let mut local = Vec::new();
        let mut built = Built::default();
        write_pack_with(&db, &spec(), None, None, None, &mut local, &mut built).unwrap();
        eprintln!("from the file: {} bytes in {:?}: {built}", local.len(), t.elapsed());

        let t = std::time::Instant::now();
        let idx = gix_pack::index::File::at(pack.with_extension("idx"), gix::hash::Kind::Sha1).unwrap();
        let ranges = Slow { path: pack.clone(), rtt };
        let cache = ranged::Cache::default();
        let store = ranged::Store::new(vec![ranged::Pack::new("r/p.pack", idx, None)], &ranges, &cache);
        let mut remote = Vec::new();
        let mut built = Built::default();
        write_pack_with(&&store, &spec(), None, None, None, &mut remote, &mut built).unwrap();
        let (gets, bytes) = store.cost();
        eprintln!("by range (rtt {rtt:?}): {} bytes in {:?}, {gets} gets of {bytes} bytes: {built}", remote.len(), t.elapsed());
        assert!(local == remote, "the same pack, byte for byte");
    }
}
