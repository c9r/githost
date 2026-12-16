//! The engine under a wave of clones (program #372; flight.rs): identical whole clones share one
//! build, distinct ones wait their turn at the gate, and the process lives through it. The built
//! binary runs against a fake gateway, as in production, with its memory given
//! (`GITHOST_ENGINE_MEMORY`) so the gate's budget is known.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

const SECRET: &str = "flight-test-secret-flight-test-secret";
const MIB: u64 = 1 << 20;
/// Blobs in the repository, each random: a pack of about 16 MiB.
const BLOBS: usize = 512;
const BLOB: usize = 32 << 10;
/// Clones in the wave.
const WAVE: usize = 24;

fn git(dir: &Path, args: &[&str]) -> Vec<u8> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@x")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@x")
        .output()
        .expect("git");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    out.stdout
}

fn git_in(dir: &Path, args: &[&str], input: &[u8]) -> Vec<u8> {
    let mut child = Command::new("git").arg("-C").arg(dir).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().expect("git");
    child.stdin.take().expect("stdin").write_all(input).expect("write");
    let out = child.wait_with_output().expect("git");
    assert!(out.status.success(), "git {args:?}");
    out.stdout
}

fn text(b: Vec<u8>) -> String {
    String::from_utf8(b).expect("utf-8").trim().to_owned()
}

/// Random bytes (xorshift): incompressible.
fn random(seed: &mut u64, n: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(n);
    while out.len() < n {
        *seed ^= *seed << 13;
        *seed ^= *seed >> 7;
        *seed ^= *seed << 17;
        out.extend_from_slice(&seed.to_le_bytes());
    }
    out.truncate(n);
    out
}

/// The gateway's internal routes as the engine calls them: stored packs served whole (no ranges,
/// so a fill reads its count from the stream).
fn gateway(packs: HashMap<String, Vec<u8>>) -> String {
    gateway_keeping(packs, Arc::default())
}

/// R2 objects a flight stored (`flights/<repo>/<hash>/<n>`), with the last part's total.
type Stored = Arc<std::sync::Mutex<HashMap<String, (Vec<u8>, Option<String>)>>>;

/// The gateway, keeping what the engine puts under /internal/flights/ in `stored`.
fn gateway_keeping(packs: HashMap<String, Vec<u8>>, stored: Stored) -> String {
    let server = tiny_http::Server::http("127.0.0.1:0").expect("listen");
    let url = format!("http://{}", server.server_addr().to_ip().expect("ip"));
    let packs = Arc::new(packs);
    std::thread::spawn(move || {
        for mut req in server.incoming_requests() {
            let (packs, stored) = (packs.clone(), stored.clone());
            std::thread::spawn(move || {
                let mut body = Vec::new();
                req.as_reader().read_to_end(&mut body).ok();
                if let Some(key) = req.url().strip_prefix("/internal/flights/").map(|k| format!("flights/{k}")) {
                    let total = req.headers().iter().find(|h| h.field.equiv("x-githost-flight-total")).map(|h| h.value.to_string());
                    match req.method().as_str() {
                        "PUT" => {
                            stored.lock().expect("lock").insert(key, (body, total));
                        }
                        "DELETE" => {
                            stored.lock().expect("lock").remove(&key);
                        }
                        _ => {}
                    }
                    req.respond(tiny_http::Response::from_data(b"{}".to_vec())).ok();
                    return;
                }
                let key = req.url().strip_prefix("/internal/packs/").unwrap_or("").to_owned();
                // A slow pack: its first bytes, then a pause, then the rest; its fill holds a permit
                // all the while.
                if let ("GET", Some(p), true) = (req.method().as_str(), packs.get(&key), key.contains("slow")) {
                    let len = p.len();
                    let slow = Slow { data: p.clone(), at: 0, paused: false };
                    req.respond(tiny_http::Response::new(200.into(), Vec::new(), slow, Some(len), None)).ok();
                    return;
                }
                let answer = match (req.method().as_str(), packs.get(&key)) {
                    ("GET", Some(p)) => tiny_http::Response::from_data(p.clone()),
                    ("GET", None) => tiny_http::Response::from_data(Vec::new()).with_status_code(404),
                    _ => tiny_http::Response::from_data(b"{}".to_vec()),
                };
                req.respond(answer).ok();
            });
        }
    });
    url
}

/// How long a slow pack pauses after its first bytes.
const PAUSE: Duration = Duration::from_secs(3);

/// A slow pack's body: 64 KiB, a pause, the rest.
struct Slow {
    data: Vec<u8>,
    at: usize,
    paused: bool,
}

impl Read for Slow {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.at >= 64 << 10 && !self.paused {
            std::thread::sleep(PAUSE);
            self.paused = true;
        }
        let end = if self.paused { self.data.len() } else { (64 << 10).min(self.data.len()) };
        let n = buf.len().min(end - self.at);
        buf[..n].copy_from_slice(&self.data[self.at..self.at + n]);
        self.at += n;
        Ok(n)
    }
}

struct Engine {
    child: Child,
    url: String,
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.child.kill().ok();
        self.child.wait().ok();
    }
}

fn engine(data: &Path, gateway: &str, memory: u64) -> Engine {
    engine_as(data, gateway, memory, &[])
}

/// The engine, with `env` (`GITHOST_ENGINE_READER`) beside its own.
fn engine_as(data: &Path, gateway: &str, memory: u64, env: &[(&str, &str)]) -> Engine {
    let mut child = Command::new(env!("CARGO_BIN_EXE_githost-engine"))
        .envs(env.iter().copied())
        .args(["--listen", "127.0.0.1:0", "--data"])
        .arg(data)
        .args(["--gateway", gateway])
        .env("GITHOST_ENGINE_SECRET", SECRET)
        .env("GITHOST_PROXY_KEY", "0".repeat(64))
        .env("GITHOST_ENGINE_MEMORY", memory.to_string())
        .stdout(Stdio::piped())
        .spawn()
        .expect("engine");
    let mut line = String::new();
    BufReader::new(child.stdout.take().expect("stdout")).read_line(&mut line).expect("listening line");
    let addr = line.trim().strip_prefix("engine listening on ").expect("listening line").trim_end_matches(" as a reader").to_owned();
    Engine { child, url: format!("http://{addr}") }
}

/// The engine's `/memory`, with the gates and flights under `load`.
fn load(url: &str) -> serde_json::Value {
    let mut res = ureq::get(format!("{url}/memory")).header("x-githost-secret", SECRET).call().expect("memory");
    let v: serde_json::Value = serde_json::from_str(&res.body_mut().read_to_string().expect("body")).expect("json");
    v["load"].clone()
}

fn pkt(s: &str) -> String {
    format!("{:04x}{s}", s.len() + 4)
}

/// A full clone of `tip` (v0, side-band-64k): the response's bytes after the protocol lines, the pack.
fn clone(url: &str, packs: &str, tip: &str) -> Vec<u8> {
    let (head, mut all) = ask(url, "r1", packs, tip, &[]);
    let pack = all.split_off(head.expect("clone: not streamed"));
    assert!(pack.starts_with(b"PACK"), "clone: no pack after the protocol lines");
    pack
}

/// An upload-pack for `tip` from `repo` with `packs` and `headers`: where its pack starts, if it
/// has one, and the whole answer.
fn ask(url: &str, repo: &str, packs: &str, tip: &str, headers: &[(&str, &str)]) -> (Option<usize>, Vec<u8>) {
    let body = pkt(&format!("want {tip} multi_ack_detailed side-band-64k ofs-delta\n")) + "0000" + &pkt("done\n");
    let mut req = ureq::post(format!("{url}/repos/{repo}/upload-pack")).header("x-githost-secret", SECRET).header("x-githost-packs", packs);
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let mut res = req.send(body.as_bytes()).expect("upload-pack");
    let head = res.headers().get("x-githost-pack-stream").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
    let mut all = Vec::new();
    res.body_mut().with_config().limit(u64::MAX).reader().read_to_end(&mut all).expect("body");
    (head, all)
}

fn tmp(name: &str) -> PathBuf {
    // Each test its own directory: the tests run at once, and one emptying a shared one took the
    // others' repositories from under their git (the wave test's flake).
    let dir = std::env::temp_dir().join(format!("githost-engine-flight-{}", std::process::id())).join(name);
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("tmp");
    dir
}

#[test]
fn a_wave_of_clones_builds_each_pack_once_and_bounds_the_builds_it_runs() {
    let dir = tmp("wave");
    let src = dir.join("src");
    std::fs::create_dir_all(&src).expect("src");
    git(&src, &["init", "-q", "-b", "main"]);
    let mut seed = 0x2545_f491_4f6c_dd1d_u64;
    let mut commits = Vec::new();
    // Eight commits, each adding a slice of the blobs: eight distinct clones to make.
    for c in 0..8 {
        for i in (c * BLOBS / 8)..((c + 1) * BLOBS / 8) {
            std::fs::write(src.join(format!("{i:04}.bin")), random(&mut seed, BLOB)).expect("write");
        }
        git(&src, &["add", "-A"]);
        git(&src, &["commit", "-q", "-m", &format!("part {c}")]);
        commits.push(text(git(&src, &["rev-parse", "HEAD"])));
    }
    let tip = commits[7].clone();
    let base = git_in(&src, &["pack-objects", "--all", "--stdout", "-q"], b"");
    let url = gateway(HashMap::from([("r1/0-base.pack".to_owned(), base)]));
    // A build weighs 100 MiB and 2 KiB an object (about 1 MiB here): 500 MiB of memory gives builds
    // 250 MiB, two at once.
    let engine = engine(&dir.join("data"), &url, 500 * MIB);
    let packs = "r1/0-base.pack";

    // The wave: every clone of the tip at once, cold (the first fills the cache).
    let packs_sent: Vec<Vec<u8>> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..WAVE).map(|_| s.spawn(|| clone(&engine.url, packs, &tip))).collect();
        handles.into_iter().map(|h| h.join().expect("clone")).collect()
    });
    assert!(packs_sent.iter().all(|p| p == &packs_sent[0]), "the clones got different packs");
    assert!(packs_sent[0].len() as u64 >= (BLOBS * BLOB) as u64, "the pack is {} bytes", packs_sent[0].len());
    let l = load(&engine.url);
    eprintln!("after the wave: {l}");
    assert_eq!(l["flights"]["led"], 1, "{WAVE} identical clones built more than one pack: {l}");
    assert_eq!(l["flights"]["joined"], WAVE as u64 - 1, "{l}");

    // Distinct clones (each part's commit), three times over at once: each pack once, and never
    // more than two builds held at once.
    let stop = Arc::new(AtomicBool::new(false));
    let most = Arc::new(AtomicU64::new(0));
    let sampler = {
        let (stop, most, url) = (stop.clone(), most.clone(), engine.url.clone());
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                most.fetch_max(load(&url)["builds"]["holders"].as_u64().unwrap_or(0), Ordering::Relaxed);
                std::thread::sleep(Duration::from_millis(5));
            }
        })
    };
    std::thread::scope(|s| {
        for _ in 0..3 {
            for c in &commits[..7] {
                s.spawn(|| clone(&engine.url, packs, c));
            }
        }
    });
    stop.store(true, Ordering::Relaxed);
    sampler.join().expect("sampler");
    let l = load(&engine.url);
    eprintln!("after the distinct clones: {l}; most builds held at once {}", most.load(Ordering::Relaxed));
    assert!(most.load(Ordering::Relaxed) <= 2, "the gate let {} builds run at once", most.load(Ordering::Relaxed));
    assert_eq!(l["builds"]["queued"], 0);
    assert_eq!(l["builds"]["held"], 0);
    // One finished flight stays on the disk for the repository, the latest.
    assert_eq!(l["flights"]["held"], 1, "{l}");
    // Each part's pack was built once; at most one finished flight stays a repository, so a later
    // clone of an earlier part may lead again, but never more than the clones asked.
    let led = l["flights"]["led"].as_u64().unwrap_or(0);
    assert!((8..=21).contains(&led), "{led} flights led for 7 distinct clones three times over");
    // It lived through it.
    let mut engine = engine;
    assert!(engine.child.try_wait().expect("wait").is_none(), "the engine exited");
    drop(engine);
    std::fs::remove_dir_all(&dir).ok();
}

/// Followed from R2 (`x-githost-follow`, program clone-via-r2.md): the answer is the protocol lines
/// and the flight's name; the pack is in the parts the engine stores, the same bytes a streamed
/// clone gets; the follow says each part as it's stored, then the end. A clone that asks again
/// gets the same flight.
#[test]
fn a_followed_clone_is_answered_at_once_and_its_pack_is_in_r2() {
    let dir = tmp("follow");
    let src = dir.join("src");
    std::fs::create_dir_all(&src).expect("src");
    git(&src, &["init", "-q", "-b", "main"]);
    let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
    for i in 0..BLOBS {
        std::fs::write(src.join(format!("{i:04}.bin")), random(&mut seed, BLOB)).expect("write");
    }
    git(&src, &["add", "-A"]);
    git(&src, &["commit", "-q", "-m", "all"]);
    let tip = text(git(&src, &["rev-parse", "HEAD"]));
    let base = git_in(&src, &["pack-objects", "--all", "--stdout", "-q"], b"");
    let stored: Stored = Arc::default();
    let url = gateway_keeping(HashMap::from([("r1/0-base.pack".to_owned(), base)]), stored.clone());
    let engine = engine(&dir.join("data"), &url, 2048 * MIB);
    let packs = "r1/0-base.pack";
    let streamed = clone(&engine.url, packs, &tip);

    let ask = || {
        let body = pkt(&format!("want {tip} multi_ack_detailed side-band-64k ofs-delta\n")) + "0000" + &pkt("done\n");
        let mut res = ureq::post(format!("{}/repos/r1/upload-pack", engine.url))
            .header("x-githost-secret", SECRET)
            .header("x-githost-packs", packs)
            .header("x-githost-follow", "1")
            .send(body.as_bytes())
            .expect("upload-pack");
        let h = |n: &str| res.headers().get(n).and_then(|v| v.to_str().ok()).map(str::to_owned).unwrap_or_default();
        let (hash, plan, head) = (h("x-githost-flight"), h("x-githost-flight-plan"), h("x-githost-pack-stream"));
        let lines = res.body_mut().read_to_vec().expect("head");
        assert_eq!(lines.len().to_string(), head, "the answer is the protocol lines alone");
        (hash, plan)
    };
    let (hash, plan) = ask();
    assert_eq!(hash.len(), 64, "{hash}");
    assert!(plan.starts_with("1048576,"), "{plan}");
    // The follow, from the first part: each stored, then the end.
    let mut res = ureq::get(format!("{}/repos/r1/flight/{hash}?follow&from=0", engine.url)).header("x-githost-secret", SECRET).call().expect("follow");
    let events: Vec<serde_json::Value> = res.body_mut().read_to_string().expect("events").lines().map(|l| serde_json::from_str(l).expect("json")).collect();
    let end = events.last().expect("an end");
    assert_eq!(end["done"], true, "{events:?}");
    let parts = end["parts"].as_u64().expect("parts");
    assert_eq!(events.iter().filter(|e| e["stored"].is_u64()).count() as u64, parts, "{events:?}");
    let kept = stored.lock().expect("lock");
    let pack: Vec<u8> = (0..parts).flat_map(|n| kept[&format!("flights/r1/{hash}/{n}")].0.clone()).collect();
    assert_eq!(pack, streamed, "the parts are the pack a streamed clone gets");
    assert_eq!(kept[&format!("flights/r1/{hash}/{}", parts - 1)].1.as_deref(), Some(pack.len().to_string().as_str()));
    drop(kept);
    // Asked again, it's the same flight, built once.
    assert_eq!(ask().0, hash);
    // An unknown flight is said so.
    let e = ureq::get(format!("{}/repos/r1/flight/{}?follow&from=0", engine.url, "0".repeat(64))).header("x-githost-secret", SECRET).call();
    assert!(matches!(e, Err(ureq::Error::StatusCode(404))), "{e:?}");
    std::fs::remove_dir_all(&dir).ok();
}

/// A reader (`GITHOST_ENGINE_READER=1`, program design/engine-reads.md) serves reads alone. It builds from the
/// packs a request lists and no others, whatever else it holds (I3). Full, it turns a try with a
/// second choice away before reading it, as `reader-busy`, while a last choice queues for room.
#[test]
fn a_reader_serves_what_it_is_granted_and_turns_tries_away_when_full() {
    let dir = tmp("reader");
    let src = dir.join("src");
    std::fs::create_dir_all(&src).expect("src");
    git(&src, &["init", "-q", "-b", "main"]);
    let mut seed = 0x5851_f42d_4c95_7f2d_u64;
    for i in 0..64 {
        std::fs::write(src.join(format!("{i:04}.bin")), random(&mut seed, BLOB)).expect("write");
    }
    git(&src, &["add", "-A"]);
    git(&src, &["commit", "-q", "-m", "a"]);
    let a = text(git(&src, &["rev-parse", "HEAD"]));
    std::fs::write(src.join("later.bin"), random(&mut seed, BLOB)).expect("write");
    git(&src, &["add", "-A"]);
    git(&src, &["commit", "-q", "-m", "b"]);
    let b = text(git(&src, &["rev-parse", "HEAD"]));
    let k = git_in(&src, &["pack-objects", "--revs", "--stdout", "-q"], format!("{a}\n").as_bytes());
    let l = git_in(&src, &["pack-objects", "--revs", "--stdout", "-q"], format!("{b}\n^{a}\n").as_bytes());
    let url = gateway(HashMap::from([
        ("r1/0-k.pack".to_owned(), k.clone()),
        ("r1/1-l.pack".to_owned(), l),
        ("r2/0-slow.pack".to_owned(), k),
    ]));
    // 100 MiB: builds may hold 50 MiB, so one fill (32 MiB and more) leaves no room for a fetch.
    let engine = engine_as(&dir.join("data"), &url, 100 * MIB, &[("GITHOST_ENGINE_READER", "1")]);

    // I3: with both packs in its cache, a grant listing K alone is served from K, and a want only L
    // holds is not ours.
    let both = clone(&engine.url, "r1/0-k.pack,r1/1-l.pack", &b);
    assert!(both.starts_with(b"PACK"));
    let (head, from_k) = ask(&engine.url, "r1", "r1/0-k.pack", &a, &[]);
    assert!(from_k[head.expect("a pack from K")..].starts_with(b"PACK"));
    let (head, refused) = ask(&engine.url, "r1", "r1/0-k.pack", &b, &[]);
    let said = String::from_utf8_lossy(&refused);
    assert!(head.is_none() && said.contains("not our ref"), "{said}");

    // Nothing but reads: a push is not found.
    let push = ureq::post(format!("{}/repos/r1/receive-pack", engine.url)).header("x-githost-secret", SECRET).send(&b"0000"[..]);
    assert!(matches!(push, Err(ureq::Error::StatusCode(404))), "{push:?}");

    // Full: a slow fill holds the gate.
    let filling = {
        let (url, a) = (engine.url.clone(), a.clone());
        std::thread::spawn(move || ask(&url, "r2", "r2/0-slow.pack", &a, &[]))
    };
    let t = std::time::Instant::now();
    while load(&engine.url)["builds"]["holders"].as_u64() != Some(1) {
        assert!(t.elapsed() < PAUSE, "the slow fill never held the gate");
        std::thread::sleep(Duration::from_millis(5));
    }
    // A try with a second choice: 503 reader-busy, answered with its body still unsent.
    let addr = engine.url.trim_start_matches("http://");
    let mut socket = std::net::TcpStream::connect(addr).expect("connect");
    write!(socket, "POST /repos/r1/upload-pack HTTP/1.1\r\nHost: {addr}\r\nx-githost-secret: {SECRET}\r\nx-githost-packs: r1/0-k.pack\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n0032want").expect("head");
    socket.set_read_timeout(Some(Duration::from_secs(10))).expect("timeout");
    let mut answer = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = match socket.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) => panic!("reading the answer: {e} after {:?}", String::from_utf8_lossy(&answer)),
        };
        answer.extend_from_slice(&buf[..n]);
        if answer.windows(13).any(|w| w == b"reader-busy\"}") {
            break;
        }
    }
    let answer = String::from_utf8_lossy(&answer);
    assert!(answer.starts_with("HTTP/1.1 503") && answer.contains(r#""type":"reader-busy""#), "{answer}");
    // A last choice queues for room instead, and is served once the fill is done.
    let until = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).expect("now") + Duration::from_secs(60)).as_secs().to_string();
    let (head, last) = ask(&engine.url, "r1", "r1/0-k.pack", &a, &[("x-githost-last-choice", "1"), ("x-githost-wait-until", &until)]);
    assert!(last[head.expect("the last choice's pack")..].starts_with(b"PACK"));
    let (head, slow) = filling.join().expect("fill");
    assert!(slow[head.expect("the slow fill's pack")..].starts_with(b"PACK"));
    let l = load(&engine.url);
    assert_eq!(l["builds"]["held"], 0, "{l}");
    std::fs::remove_dir_all(&dir).ok();
}
