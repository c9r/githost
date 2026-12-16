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
    let server = tiny_http::Server::http("127.0.0.1:0").expect("listen");
    let url = format!("http://{}", server.server_addr().to_ip().expect("ip"));
    let packs = Arc::new(packs);
    std::thread::spawn(move || {
        for mut req in server.incoming_requests() {
            let packs = packs.clone();
            std::thread::spawn(move || {
                let mut body = Vec::new();
                req.as_reader().read_to_end(&mut body).ok();
                let key = req.url().strip_prefix("/internal/packs/").unwrap_or("").to_owned();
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
    let mut child = Command::new(env!("CARGO_BIN_EXE_githost-engine"))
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
    let addr = line.trim().strip_prefix("engine listening on ").expect("listening line").to_owned();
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
    let body = pkt(&format!("want {tip} multi_ack_detailed side-band-64k ofs-delta\n")) + "0000" + &pkt("done\n");
    let mut res = ureq::post(format!("{url}/repos/r1/upload-pack"))
        .header("x-githost-secret", SECRET)
        .header("x-githost-packs", packs)
        .send(body.as_bytes())
        .expect("upload-pack");
    let head: usize = res.headers().get("x-githost-pack-stream").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).expect("clone: not streamed");
    let mut all = Vec::new();
    res.body_mut().with_config().limit(u64::MAX).reader().read_to_end(&mut all).expect("body");
    let pack = all.split_off(head);
    assert!(pack.starts_with(b"PACK"), "clone: no pack after the protocol lines");
    pack
}

fn tmp() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("githost-engine-flight-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("tmp");
    dir
}

#[test]
fn a_wave_of_clones_builds_each_pack_once_and_bounds_the_builds_it_runs() {
    let dir = tmp();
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
