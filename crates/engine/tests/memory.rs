//! The engine's memory under sustained fetch and push (program projects/platform/notebooks/
//! engine-memory.md). The built binary runs against a fake gateway, as in production; rounds of a
//! push and concurrent full clones go to it, and a sampler reads its `/memory` (`anon`: what isn't
//! file-backed, the part a container must hold) every few milliseconds throughout.
//!
//! What it holds: a clone's pack is written one entry at a time and streamed in the response as it
//! is (64 KiB chunks), so memory per clone is about a chunk and the largest object, never the
//! pack; and rounds don't add to it. Before, gix's
//! entry generation held whole chunks of up to 1000 entries on every core, which is up to the pack
//! per clone, and the process kept that high-water mark: on the dogfood, thirty agents fetching a
//! 1 GiB repository held 7.2 GB.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const SECRET: &str = "memory-test-secret-memory-test-secret";
const MIB: u64 = 1 << 20;
/// Blobs in the repository, and each one's size: random, so the pack is their size (64 MiB).
const BLOBS: usize = 2000;
const BLOB: usize = 32 << 10;
/// Full clones running at once in each round, and the rounds after the warm-up.
const CLONES: usize = 4;
const ROUNDS: usize = 4;
/// What one clone may hold beside its objects: the 64 KiB chunk it streams (main.rs's streamed
/// upload-pack) and the buffers around it, with room to spare.
const PER_CLONE: u64 = MIB;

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
    let mut child = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("git");
    child.stdin.take().expect("stdin").write_all(input).expect("write");
    let out = child.wait_with_output().expect("git");
    assert!(out.status.success(), "git {args:?}");
    out.stdout
}

fn text(b: Vec<u8>) -> String {
    String::from_utf8(b).expect("utf-8").trim().to_owned()
}

/// Random bytes (xorshift): incompressible, so the pack holds each blob whole.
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

/// A gateway's internal routes as the engine calls them: stored packs served, uploads taken and
/// dropped (a fetch's pack is streamed and deleted; a push's stays staged in the engine).
fn gateway(packs: HashMap<String, Vec<u8>>) -> String {
    let server = tiny_http::Server::http("127.0.0.1:0").expect("listen");
    let url = format!("http://{}", server.server_addr().to_ip().expect("ip"));
    std::thread::spawn(move || {
        for mut req in server.incoming_requests() {
            let mut body = Vec::new();
            req.as_reader().read_to_end(&mut body).ok();
            let path = req.url().to_owned();
            let key = path.strip_prefix("/internal/packs/").unwrap_or("");
            let answer = match (req.method().as_str(), packs.get(key)) {
                ("GET", Some(p)) => tiny_http::Response::from_data(p.clone()),
                ("POST", _) if path.ends_with("/uploads") => tiny_http::Response::from_data(br#"{"uploadId":"u"}"#.to_vec()),
                ("PUT", _) if path.contains("/uploads/") => {
                    let n = path.rsplit('/').next().unwrap_or("1");
                    tiny_http::Response::from_data(format!(r#"{{"partNumber":{n},"etag":"e"}}"#).into_bytes())
                }
                ("GET", None) => tiny_http::Response::from_data(Vec::new()).with_status_code(404),
                _ => tiny_http::Response::from_data(b"{}".to_vec()),
            };
            req.respond(answer).ok();
        }
    });
    url
}

/// The engine binary, stopped when dropped.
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

fn engine(data: &Path, gateway: &str) -> Engine {
    let mut child = Command::new(env!("CARGO_BIN_EXE_githost-engine"))
        .args(["--listen", "127.0.0.1:0", "--data"])
        .arg(data)
        .args(["--gateway", gateway])
        .env("GITHOST_ENGINE_SECRET", SECRET)
        .env("GITHOST_PROXY_KEY", "0".repeat(64))
        .stdout(Stdio::piped())
        .spawn()
        .expect("engine");
    let mut line = String::new();
    BufReader::new(child.stdout.take().expect("stdout")).read_line(&mut line).expect("listening line");
    let addr = line.trim().strip_prefix("engine listening on ").expect("listening line").to_owned();
    Engine { child, url: format!("http://{addr}") }
}

/// The engine's `anon`: bytes it holds that aren't file-backed.
fn anon(url: &str) -> u64 {
    let mut res = ureq::get(format!("{url}/memory")).header("x-githost-secret", SECRET).call().expect("memory");
    let v: serde_json::Value = serde_json::from_str(&res.body_mut().read_to_string().expect("body")).expect("json");
    v["anon"].as_u64().expect("anon")
}

fn pkt(s: &str) -> String {
    format!("{:04x}{s}", s.len() + 4)
}

/// A full clone of `tip`: the engine streams its pack in the response (x-githost-pack-stream), as
/// it writes it. → the response's bytes.
fn clone(url: &str, packs: &str, tip: &str) -> u64 {
    let body = pkt(&format!("want {tip} multi_ack_detailed side-band-64k ofs-delta\n")) + "0000" + &pkt("done\n");
    let mut res = ureq::post(format!("{url}/repos/r1/upload-pack"))
        .header("x-githost-secret", SECRET)
        .header("x-githost-packs", packs)
        .send(body.as_bytes())
        .expect("upload-pack");
    assert!(res.headers().get("x-githost-pack-stream").is_some(), "clone: not streamed");
    // Read as it arrives, never held whole: the test's own memory isn't the engine's, but a
    // 64 MiB pack per clone would slow every round.
    let (mut bytes, mut pack, mut buf) = (0u64, false, vec![0u8; 1 << 16]);
    let mut body = res.body_mut().with_config().limit(u64::MAX).reader();
    loop {
        let n = std::io::Read::read(&mut body, &mut buf).expect("body");
        if n == 0 {
            break;
        }
        pack |= buf[..n].windows(4).any(|w| w == b"PACK");
        bytes += n as u64;
    }
    assert!(pack, "clone: no pack in the response");
    bytes
}

/// A push of one new commit on `tip` (a small file); its new tip.
fn push(url: &str, src: &Path, packs: &str, tip: &str, round: usize, seed: &mut u64) -> String {
    std::fs::write(src.join(format!("push-{round}.bin")), random(seed, 4096)).expect("write");
    git(src, &["add", "-A"]);
    git(src, &["commit", "-q", "-m", &format!("push {round}")]);
    let new = text(git(src, &["rev-parse", "HEAD"]));
    let pack = git_in(src, &["pack-objects", "--revs", "--stdout", "-q"], format!("{new}\n^{tip}\n").as_bytes());
    let mut body = (pkt(&format!("{tip} {new} refs/heads/main\0report-status side-band-64k\n")) + "0000").into_bytes();
    body.extend_from_slice(&pack);
    let mut res = ureq::post(format!("{url}/repos/r1/receive-pack"))
        .header("x-githost-secret", SECRET)
        .header("x-githost-key", format!("r1/{round}-push.pack"))
        .header("x-githost-packs", packs)
        .header("x-githost-parse", "1")
        .send(&body[..])
        .expect("receive-pack");
    let v: serde_json::Value = serde_json::from_str(&res.body_mut().read_to_string().expect("body")).expect("json");
    assert!(v["error"].is_null(), "push {round}: {}", v["error"]);
    new
}

fn tmp() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("githost-engine-memory-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).expect("tmp");
    dir
}

#[test]
fn concurrent_clones_hold_a_chunk_each_and_rounds_add_nothing() {
    let dir = tmp();
    let src = dir.join("src");
    std::fs::create_dir_all(&src).expect("src");
    git(&src, &["init", "-q", "-b", "main"]);
    let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
    for i in 0..BLOBS {
        std::fs::write(src.join(format!("{i:04}.bin")), random(&mut seed, BLOB)).expect("write");
    }
    git(&src, &["add", "-A"]);
    git(&src, &["commit", "-q", "-m", "base"]);
    let mut tip = text(git(&src, &["rev-parse", "HEAD"]));
    let base = git_in(&src, &["pack-objects", "--all", "--stdout", "-q"], b"");
    let pack_bytes = base.len() as u64;
    let url = gateway(HashMap::from([("r1/0-base.pack".to_owned(), base)]));
    let engine = engine(&dir.join("data"), &url);
    let mut packs = vec!["r1/0-base.pack".to_owned()];

    // The warm-up: the first clone fetches and indexes the base pack, and sends all of it.
    let sent = clone(&engine.url, &packs.join(","), &tip);
    assert!(sent >= pack_bytes, "the clone sent {sent} bytes of a {pack_bytes}-byte pack");
    let baseline = anon(&engine.url);

    // A sampler reads `anon` throughout the rounds: the most it held.
    let stop = Arc::new(AtomicBool::new(false));
    let most = Arc::new(AtomicU64::new(baseline));
    let sampler = {
        let (stop, most, url) = (stop.clone(), most.clone(), engine.url.clone());
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                most.fetch_max(anon(&url), Ordering::Relaxed);
                std::thread::sleep(Duration::from_millis(20));
            }
        })
    };
    let after = Mutex::new(Vec::new());
    for round in 1..=ROUNDS {
        tip = push(&engine.url, &src, &packs.join(","), &tip, round, &mut seed);
        packs.push(format!("r1/{round}-push.pack"));
        let list = packs.join(",");
        std::thread::scope(|s| {
            for _ in 0..CLONES {
                s.spawn(|| assert!(clone(&engine.url, &list, &tip) >= pack_bytes));
            }
        });
        after.lock().expect("lock").push(anon(&engine.url));
    }
    stop.store(true, Ordering::Relaxed);
    sampler.join().expect("sampler");
    let most = most.load(Ordering::Relaxed);
    let after = after.into_inner().expect("lock");
    let mb = |b: u64| b / MIB;
    eprintln!(
        "pack {} MiB; anon baseline {} MiB, most {} MiB, after each round {:?} MiB",
        mb(pack_bytes),
        mb(baseline),
        mb(most),
        after.iter().map(|&a| mb(a)).collect::<Vec<_>>()
    );

    // Each clone holds its chunk and an object or two, never its pack; beside the process's own
    // (its indexes, threads and allocator slack). Measured: 4 clones of a 62 MiB pack, 4 MiB over
    // a 7 MiB baseline.
    let bound = 64 * MIB + CLONES as u64 * (PER_CLONE + 2 * BLOB as u64);
    assert!(
        most < bound,
        "{CLONES} concurrent clones of a {} MiB pack held {} MiB at most; bound {} MiB",
        mb(pack_bytes),
        mb(most),
        mb(bound)
    );
    // Rounds add nothing: what the last round leaves held is what the first did, within the
    // allocator's slack. (Before, each round of clones raised it: 324, 411, 407, 497 MiB.)
    let (first, last) = (after[0], after[after.len() - 1]);
    assert!(last <= first + 64 * MIB, "anon grew over {ROUNDS} rounds: {} MiB, then {} MiB", mb(first), mb(last));
    std::fs::remove_dir_all(&dir).ok();
}
