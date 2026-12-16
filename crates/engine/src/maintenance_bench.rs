//! The engine's maintenance timed on a real repository, beside git's own on the same packs.
//! Ignored by default; run one repository at a time on a quiet machine:
//!
//!   GITHOST_BENCH_REPO=<a bare repository> cargo test -p githost-engine --release \
//!     maintenance_bench -- --ignored --nocapture
//!
//! The repository's packs (as they are: split them first to the layout to measure) are linked
//! into a fresh engine cache, then the engine merges them all into one (`repack`, as the alarm's
//! repack does with unfrozen packs) and rewrites that one with its refs as the roots (`rewrite`,
//! as the frozen-pack rewrite does). Uploads go to a local sink that discards them, so the times
//! are the engine's work plus a loopback copy, not R2's. git's `repack -adf` and `gc` are timed by
//! the caller on copies of the same repository.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::{Cfg, marker, objects_dir, reclaim, repack};

/// A gateway that answers the upload protocol and discards what it's sent.
fn sink() -> String {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.server_addr().to_ip().unwrap());
    std::thread::spawn(move || {
        for mut req in server.incoming_requests() {
            std::io::copy(&mut req.as_reader(), &mut std::io::sink()).ok();
            let (method, path) = (req.method().to_string(), req.url().to_owned());
            let answer = if path.ends_with("/uploads") {
                r#"{"uploadId":"u1"}"#.to_owned()
            } else if method == "PUT" && path.contains("/uploads/") {
                format!(r#"{{"partNumber":{},"etag":"e"}}"#, path.rsplit('/').next().unwrap())
            } else {
                "{}".to_owned()
            };
            req.respond(tiny_http::Response::from_string(answer)).ok();
        }
    });
    url
}

/// The repository's packs, linked into the cache of `repo` as keys `<repo>/p<i>.pack`, oldest first.
fn link_packs(cfg: &Cfg, repo: &str, src: &Path) -> Vec<String> {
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
    let to = objects_dir(cfg, repo).join("pack");
    std::fs::create_dir_all(&to).unwrap();
    packs
        .iter()
        .enumerate()
        .map(|(i, (_, name))| {
            for e in ["pack", "idx"] {
                std::fs::hard_link(dir.join(format!("pack-{name}.{e}")), to.join(format!("pack-{name}.{e}"))).unwrap();
            }
            let key = format!("{repo}/p{i}.pack");
            let m = marker(cfg, repo, &key);
            std::fs::create_dir_all(m.parent().unwrap()).unwrap();
            std::fs::write(m, name).unwrap();
            key
        })
        .collect()
}

/// Every ref's object id (`git for-each-ref`), the rewrite's roots.
fn refs(src: &Path) -> Vec<String> {
    let out = std::process::Command::new("git").arg("-C").arg(src).args(["for-each-ref", "--format=%(objectname)"]).output().unwrap();
    let mut s = String::new();
    out.stdout.as_slice().read_to_string(&mut s).unwrap();
    s.lines().map(str::to_owned).collect()
}

#[test]
#[ignore = "a benchmark: GITHOST_BENCH_REPO names the repository"]
fn maintenance_bench() {
    let Some(src) = std::env::var_os("GITHOST_BENCH_REPO").map(PathBuf::from) else {
        panic!("GITHOST_BENCH_REPO: a bare repository");
    };
    let data = std::env::temp_dir().join(format!("maintenance-bench-{}", std::process::id()));
    std::fs::remove_dir_all(&data).ok();
    let cfg = Cfg { data: data.clone(), ..crate::upload_tests::cfg(&sink()) };
    let repo = "r";
    let packs = link_packs(&cfg, repo, &src);
    let roots = refs(&src);

    let t = Instant::now();
    let body = serde_json::json!({"packs": packs, "merge": packs, "key": format!("{repo}/merged.pack")});
    let out = repack(&cfg, repo, &serde_json::to_vec(&body).unwrap()).unwrap();
    let repacked = t.elapsed();
    eprintln!("bench: engine repack of {} packs: {out} in {repacked:?}", packs.len());

    let merged = vec![format!("{repo}/merged.pack")];
    let body = serde_json::json!({"packs": merged, "pack": merged[0], "roots": roots, "key": format!("{repo}/rewritten.pack"), "extra": format!("{repo}/extra.pack")});
    let body = serde_json::to_vec(&body).unwrap();
    let t = Instant::now();
    let out = loop {
        if let Some(v) = reclaim::rewrite(&cfg, repo, &body).unwrap() {
            break v;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    };
    eprintln!("bench: engine rewrite of the merged pack, {} roots: {out} in {:?}", roots.len(), t.elapsed());
    std::fs::remove_dir_all(data).ok();
}

/// What removing a commit costs to look into (reaches.rs), at its dearest: the repository's newest
/// commit, which nearly every root doesn't reach and whose files are nowhere else, so the second walk
/// goes over every tree. Beside a scan and git's own listing of every object, on the same packs.
#[test]
#[ignore = "a benchmark: GITHOST_BENCH_REPO names the repository"]
fn reaches_bench() {
    let Some(src) = std::env::var_os("GITHOST_BENCH_REPO").map(PathBuf::from) else {
        panic!("GITHOST_BENCH_REPO: a bare repository");
    };
    let data = std::env::temp_dir().join(format!("reaches-bench-{}", std::process::id()));
    std::fs::remove_dir_all(&data).ok();
    let cfg = Cfg { data: data.clone(), ..crate::upload_tests::cfg(&sink()) };
    let packs = link_packs(&cfg, "r", &src);
    let roots = refs(&src);
    let git = |args: &[&str]| {
        let t = Instant::now();
        let out = std::process::Command::new("git").arg("-C").arg(&src).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}");
        (String::from_utf8(out.stdout).unwrap(), t.elapsed())
    };
    // Not a merge, which may bring in no file: then the second walk ends at once.
    let (newest, _) = git(&["rev-list", "--all", "--no-merges", "-1"]);
    let (objects, listed) = git(&["rev-list", "--all", "--objects", "--count"]);
    eprintln!("bench: {} roots; git lists {} objects in {listed:?}", roots.len(), objects.trim());

    let body = serde_json::to_vec(&serde_json::json!({"packs": packs, "roots": roots})).unwrap();
    let t = Instant::now();
    reclaim::scan(&cfg, "r", &body).unwrap();
    eprintln!("bench: scan in {:?}", t.elapsed());

    for files in [false, true] {
        let body = serde_json::to_vec(&serde_json::json!({"packs": packs, "roots": roots, "commit": newest.trim(), "files": files})).unwrap();
        let t = Instant::now();
        let out = crate::reaches::reaches(&cfg, "r", &body).unwrap();
        eprintln!("bench: reaches, files {files}, in {:?}: {} hold it, {} of {} files elsewhere", t.elapsed(), out["holding_total"], out["copies_total"], out["files_total"]);
    }
    std::fs::remove_dir_all(&data).ok();
}
