//! A fetch's pack build timed on a real repository, on a cold engine and a warm one. Ignored by
//! default; run one repository at a time on a quiet machine:
//!
//!   GITHOST_BENCH_REPO=<a repository's git dir> cargo test -p githost-engine --release \
//!     upload_bench -- --ignored --nocapture
//!
//! The repository's packs (as they are: split them first to the layout to measure) and their
//! indexes are stored in a local gateway as `r/p<i>.pack` and `r/p<i>.idx`, as R2 holds them. The
//! gateway answers whole gets and ranged ones as the real one does, each get waiting
//! GITHOST_BENCH_RTT_MS (default 30) before its first byte and sending at most GITHOST_BENCH_MBPS
//! (MB/s per get; default unlimited), so the times are the engine's work plus what the network to
//! R2 is set to cost. A whole clone (every ref, nothing in common) is then built into a counting
//! sink: first with an empty cache, then again with the cache that left.
//!
//! Each build's memory is its peak anonymous memory (RssAnon, sampled every 5 ms), which is what
//! the builds' gate weighs (flight.rs BUILD_PER_OBJECT). Not RSS: that is mostly the mmapped
//! packs, pages the kernel reclaims, and read as a build's memory it made a build look ten times
//! its cost (eng-load's notebook, 2026-12-17).

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::{Built, Cfg, FetchSpec, ObjectId, View, filter, write_pack};

/// The cost of a get: before its first byte, and per byte after.
#[derive(Clone, Copy)]
pub(crate) struct Net {
    pub(crate) rtt: Duration,
    pub(crate) mbps: Option<f64>,
}

impl Net {
    fn from_env() -> Net {
        let var = |n: &str| std::env::var(n).ok().and_then(|v| v.parse::<f64>().ok());
        Net { rtt: Duration::from_millis(var("GITHOST_BENCH_RTT_MS").unwrap_or(30.0) as u64), mbps: var("GITHOST_BENCH_MBPS").filter(|m| *m > 0.0) }
    }
}

/// A gateway serving the files in `dir` (key `a/b` as file `a_b`), each get on its own thread.
pub(crate) fn gateway(dir: PathBuf, net: Net, gets: std::sync::Arc<std::sync::atomic::AtomicUsize>) -> String {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.server_addr().to_ip().unwrap());
    std::thread::spawn(move || {
        for req in server.incoming_requests() {
            let dir = dir.clone();
            gets.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            std::thread::spawn(move || serve(req, &dir, net));
        }
    });
    url
}

/// `gateway`, also saying the most gets it has had in flight at once: (now, most).
pub(crate) fn gateway_peak(dir: PathBuf, net: Net) -> (String, std::sync::Arc<(std::sync::atomic::AtomicUsize, std::sync::atomic::AtomicUsize)>) {
    use std::sync::atomic::Ordering::SeqCst;
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.server_addr().to_ip().unwrap());
    let peak = std::sync::Arc::new((std::sync::atomic::AtomicUsize::new(0), std::sync::atomic::AtomicUsize::new(0)));
    std::thread::spawn({
        let peak = peak.clone();
        move || {
            for req in server.incoming_requests() {
                let (dir, peak) = (dir.clone(), peak.clone());
                let now = peak.0.fetch_add(1, SeqCst) + 1;
                peak.1.fetch_max(now, SeqCst);
                std::thread::spawn(move || {
                    serve(req, &dir, net);
                    peak.0.fetch_sub(1, SeqCst);
                });
            }
        }
    });
    (url, peak)
}

fn serve(mut req: tiny_http::Request, dir: &Path, net: Net) {
    let key = req.url().split_once("/internal/packs/").map(|(_, k)| k.replace('/', "_")).unwrap_or_default();
    // A single put (an index stored, `ranged::store_index`): kept as the key's file.
    if *req.method() == tiny_http::Method::Put {
        let mut body = Vec::new();
        req.as_reader().read_to_end(&mut body).ok();
        std::fs::write(dir.join(&key), body).ok();
        req.respond(tiny_http::Response::from_string("{}")).ok();
        return;
    }
    let Ok(mut f) = std::fs::File::open(dir.join(&key)) else {
        req.respond(tiny_http::Response::empty(404)).ok();
        return;
    };
    let len = f.metadata().unwrap().len();
    let range = req.headers().iter().find(|h| h.field.equiv("range")).map(|h| h.value.as_str().to_owned());
    let (start, end) = match range.as_deref().and_then(|r| r.strip_prefix("bytes=")).and_then(|r| r.split_once('-')) {
        Some((s, e)) => (s.parse::<u64>().unwrap(), e.parse::<u64>().map_or(len, |e| (e + 1).min(len))),
        None => (0, len),
    };
    std::thread::sleep(net.rtt);
    let mut headers = Vec::new();
    if range.is_some() {
        headers.push(tiny_http::Header::from_bytes("content-range", format!("bytes {start}-{}/{len}", end.saturating_sub(1))).unwrap());
    }
    use std::io::Seek;
    f.seek(std::io::SeekFrom::Start(start)).unwrap();
    let body = Throttled { inner: f.take(end - start), mbps: net.mbps, started: Instant::now(), sent: 0 };
    let status = if range.is_some() { 206 } else { 200 };
    req.respond(tiny_http::Response::new(status.into(), headers, body, Some(usize::try_from(end - start).unwrap()), None)).ok();
}

/// A reader that keeps to a rate.
struct Throttled<R> {
    inner: R,
    mbps: Option<f64>,
    started: Instant,
    sent: u64,
}

impl<R: Read> Read for Throttled<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let most = buf.len().min(256 << 10);
        let n = self.inner.read(&mut buf[..most])?;
        self.sent += n as u64;
        if let Some(mbps) = self.mbps {
            let due = Duration::from_secs_f64(self.sent as f64 / (mbps * 1e6));
            if let Some(wait) = due.checked_sub(self.started.elapsed()) {
                std::thread::sleep(wait);
            }
        }
        Ok(n)
    }
}

/// A sink that counts bytes and notes when the first pack entry (past the 12-byte header) came.
struct Sink {
    started: Instant,
    bytes: u64,
    first: Option<Duration>,
}

impl Write for Sink {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.bytes += b.len() as u64;
        if self.first.is_none() && self.bytes > 12 {
            self.first = Some(self.started.elapsed());
        }
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The repository's packs and their indexes, stored in `remote` as the gateway serves them, oldest
/// first → their keys.
fn store_packs(src: &Path, remote: &Path) -> Vec<String> {
    let dir = src.join("objects/pack");
    let mut packs: Vec<(std::time::SystemTime, String)> = std::fs::read_dir(&dir)
        .unwrap()
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            let name = n.strip_prefix("pack-")?.strip_suffix(".pack")?.to_owned();
            Some((e.metadata().ok()?.modified().ok()?, name))
        })
        .collect();
    packs.sort();
    std::fs::create_dir_all(remote).unwrap();
    packs
        .iter()
        .enumerate()
        .map(|(i, (_, name))| {
            for e in ["pack", "idx"] {
                let to = remote.join(format!("r_p{i}.{e}"));
                if std::fs::hard_link(dir.join(format!("pack-{name}.{e}")), &to).is_err() {
                    std::fs::copy(dir.join(format!("pack-{name}.{e}")), &to).unwrap();
                }
            }
            format!("r/p{i}.pack")
        })
        .collect()
}

/// Every ref's commit (`git for-each-ref`), as a clone wants them.
fn tips(src: &Path) -> Vec<ObjectId> {
    let out = std::process::Command::new("git").arg("--git-dir").arg(src).args(["for-each-ref", "--format=%(objectname)"]).output().unwrap();
    let mut seen = std::collections::HashSet::new();
    String::from_utf8(out.stdout).unwrap().lines().filter_map(|l| ObjectId::from_hex(l.as_bytes()).ok()).filter(|id| seen.insert(*id)).collect()
}

fn spec(wants: &[ObjectId]) -> FetchSpec {
    FetchSpec { wants: wants.to_vec(), common: Vec::new(), client_shallow: Default::default(), deepen: None, filter: filter::Filter::default(), tags: Vec::new() }
}

fn report(label: &str, t: Instant, ready: Duration, built: &Built, sink: &Sink, anon: u64) {
    eprintln!(
        "bench {label}: packs ready in {ready:?}; {built}; first pack byte at {:?}, {} MB in {:?}; peak anon {} MiB",
        sink.first.unwrap_or_default(),
        sink.bytes / 1_000_000,
        t.elapsed(),
        anon >> 20
    );
}

/// A field of this process's /proc/self/status, in kB (0 where there's none: not Linux).
fn status_kb(field: &str) -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    status.lines().find_map(|l| l.strip_prefix(field)).and_then(|v| v.trim().trim_end_matches("kB").trim().parse().ok()).unwrap_or(0)
}

/// The most anonymous memory this process holds while `f` runs, in bytes, sampled every 5 ms.
fn peak_anon<T>(f: impl FnOnce() -> T) -> (T, u64) {
    let done = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|s| {
        let sampler = s.spawn(|| {
            let mut peak = 0;
            while !done.load(std::sync::atomic::Ordering::Relaxed) {
                peak = peak.max(status_kb("RssAnon:"));
                std::thread::sleep(Duration::from_millis(5));
            }
            peak.max(status_kb("RssAnon:"))
        });
        let out = f();
        done.store(true, std::sync::atomic::Ordering::Relaxed);
        (out, sampler.join().unwrap_or(0) << 10)
    })
}

/// One whole clone's build on `cfg`'s cache, as upload-pack does it on a warm engine: the view
/// (with its fill), then the pack.
fn clone_filled(cfg: &Cfg, keys: &[String], wants: &[ObjectId], label: &str) {
    let t = Instant::now();
    let ((ready, built, sink), anon) = peak_anon(|| {
        let view = View::of(cfg, "r", keys).unwrap();
        let ready = t.elapsed();
        let db = view.odb().unwrap();
        let mut sink = Sink { started: t, bytes: 0, first: None };
        let mut built = Built::default();
        write_pack(&db, &spec(wants), None, &mut sink, &mut built).unwrap();
        (ready, built, sink)
    });
    report(label, t, ready, &built, &sink, anon);
}

#[test]
#[ignore = "a benchmark: GITHOST_BENCH_REPO names the repository"]
fn upload_bench() {
    let Some(src) = std::env::var_os("GITHOST_BENCH_REPO").map(PathBuf::from) else {
        panic!("GITHOST_BENCH_REPO: a repository's git dir");
    };
    let net = Net::from_env();
    let root = std::env::var_os("GITHOST_BENCH_DIR").map_or_else(std::env::temp_dir, PathBuf::from).join(format!("upload-bench-{}", std::process::id()));
    std::fs::remove_dir_all(&root).ok();
    let remote = root.join("remote");
    let keys = store_packs(&src, &remote);
    let gets = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let url = gateway(remote, net, gets.clone());
    let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
    let wants = tips(&src);
    let size: u64 = keys.iter().map(|k| std::fs::metadata(root.join("remote").join(k.replace('/', "_"))).unwrap().len()).sum();
    eprintln!("bench: {} packs, {} MB, {} tips; gets wait {:?}, at {:?} MB/s; anon {} MiB before", keys.len(), size / 1_000_000, wants.len(), net.rtt, net.mbps, status_kb("RssAnon:") >> 10);

    clone_filled(&cfg, &keys, &wants, "filled, cold");
    clone_filled(&cfg, &keys, &wants, "filled, warm");
    eprintln!("bench: {} gets in all", gets.load(std::sync::atomic::Ordering::Relaxed));
    std::fs::remove_dir_all(&root).ok();
}

/// A file read at the tip on a cold engine, by range (by_range.rs) and then by a fill, each on an
/// empty cache: GITHOST_BENCH_PATH names the file (default `crates/engine/src/main.rs`).
#[test]
#[ignore = "a benchmark: GITHOST_BENCH_REPO names the repository"]
fn code_read_bench() {
    let Some(src) = std::env::var_os("GITHOST_BENCH_REPO").map(PathBuf::from) else {
        panic!("GITHOST_BENCH_REPO: a repository's git dir");
    };
    let path = std::env::var("GITHOST_BENCH_PATH").unwrap_or_else(|_| "crates/engine/src/main.rs".into());
    let net = Net::from_env();
    let root = std::env::var_os("GITHOST_BENCH_DIR").map_or_else(std::env::temp_dir, PathBuf::from).join(format!("code-bench-{}", std::process::id()));
    std::fs::remove_dir_all(&root).ok();
    let remote = root.join("remote");
    let keys = store_packs(&src, &remote);
    let gets = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let url = gateway(remote, net, gets.clone());
    let tip = tips(&src)[0].to_string();
    let body = serde_json::to_vec(&serde_json::json!({"repo": "r", "packs": keys, "commit": tip, "path": path})).unwrap();
    for (label, data) in [("by range", "ranged"), ("filled", "filled")] {
        let cfg = Cfg { data: root.join(data), ..crate::upload_tests::cfg(&url) };
        let before = gets.load(std::sync::atomic::Ordering::Relaxed);
        let t = Instant::now();
        if label == "filled" {
            drop(View::of(&cfg, "r", &keys).unwrap());
        }
        let out = crate::code::handle(&cfg, "blob", &body, None);
        let size = match out {
            crate::api::Out::Blob { size, .. } => size,
            o => panic!("{o:?}"),
        };
        eprintln!("bench code blob {label}: {size} bytes in {:?}, {} gets; gets wait {:?}, at {:?} MB/s", t.elapsed(), gets.load(std::sync::atomic::Ordering::Relaxed) - before, net.rtt, net.mbps);
    }
    std::fs::remove_dir_all(&root).ok();
}

/// A commit's page (code.rs `commit`) on a cold engine, by range (by_range.rs) and then by a fill,
/// each on an empty cache: GITHOST_BENCH_COMMIT names it (default the tip); GITHOST_BENCH_HL=0
/// leaves highlighting out, and only then must the two answers match (highlighting waits at most
/// HL_WAIT, so what it finishes in time varies).
#[test]
#[ignore = "a benchmark: GITHOST_BENCH_REPO names the repository"]
fn commit_read_bench() {
    let Some(src) = std::env::var_os("GITHOST_BENCH_REPO").map(PathBuf::from) else {
        panic!("GITHOST_BENCH_REPO: a repository's git dir");
    };
    let net = Net::from_env();
    let root = std::env::var_os("GITHOST_BENCH_DIR").map_or_else(std::env::temp_dir, PathBuf::from).join(format!("commit-bench-{}", std::process::id()));
    std::fs::remove_dir_all(&root).ok();
    let remote = root.join("remote");
    let keys = store_packs(&src, &remote);
    let gets = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let url = gateway(remote, net, gets.clone());
    let oid = std::env::var("GITHOST_BENCH_COMMIT").unwrap_or_else(|_| tips(&src)[0].to_string());
    let hl = std::env::var("GITHOST_BENCH_HL").map_or(true, |v| v != "0");
    // As the engine does at start (main.rs `highlight::warm`): the grammars load before any request.
    crate::highlight::tokens("x.ts", b"let x = 1;\n");
    let body = serde_json::to_vec(&serde_json::json!({"repo": "r", "packs": keys, "oid": oid, "hl": hl})).unwrap();
    let mut answers = Vec::new();
    // By range, then by range again (its indexes, blocks and highlighting kept), then filled.
    let ranged = Cfg { data: root.join("ranged"), ..crate::upload_tests::cfg(&url) };
    let filled = Cfg { data: root.join("filled"), ..crate::upload_tests::cfg(&url) };
    for (label, cfg) in [("by range", &ranged), ("by range again", &ranged), ("filled", &filled)] {
        let before = gets.load(std::sync::atomic::Ordering::Relaxed);
        if label == "by range again" {
            // What the first left going on behind it.
            std::thread::sleep(Duration::from_secs(5));
        }
        let t = Instant::now();
        if label == "filled" {
            drop(View::of(cfg, "r", &keys).unwrap());
        }
        let out = crate::code::handle(cfg, "commit", &body, None);
        let crate::api::Out::Json(200, v) = out else { panic!("{out:?}") };
        eprintln!("bench code commit {label}: {} files in {:?}, {} gets; gets wait {:?}, at {:?} MB/s", v["totalFiles"], t.elapsed(), gets.load(std::sync::atomic::Ordering::Relaxed) - before, net.rtt, net.mbps);
        answers.push(v);
    }
    if !hl {
        assert_eq!(answers[0], answers[2], "by range and filled answer differently");
    }
    std::fs::remove_dir_all(&root).ok();
}
