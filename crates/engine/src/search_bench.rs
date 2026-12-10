//! Measurement of the code search index on a repository shaped like the battery's large one
//! (tests/battery/run.mjs `generateLarge`: 1,200 text files of 200–600 lines from a
//! 2,000-word vocabulary, ~80 binary blobs of 2.5–4.5 MB, 121 commits of 6-line edits).
//!
//! `cargo test --release -p githost-engine search_bench -- --ignored --nocapture`
//! Set `SEARCH_BENCH_DIR` to keep (and reuse) the generated repository.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use gix::ObjectId;

use crate::search::{Segment, changes, merge, merge_count, write_segment};
use crate::search_query::{DEADLINE, run};

struct Rng(u32);
impl Rng {
    fn next(&mut self) -> u32 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        x
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let o = std::process::Command::new("git")
        .args(["-c", "user.name=b", "-c", "user.email=b@example.com", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8(o.stdout).unwrap().trim().to_owned()
}

struct Gen {
    dir: PathBuf,
    vocab: Vec<String>,
    texts: Vec<(String, Vec<String>)>,
    rng: Rng,
}

impl Gen {
    fn line(&mut self) -> String {
        let n = 6 + self.rng.next() % 10;
        (0..n).map(|_| self.vocab[(self.rng.next() % 2000) as usize].clone()).collect::<Vec<_>>().join(" ")
    }
    fn write_text(&self, i: usize) {
        let (rel, lines) = &self.texts[i];
        let p = self.dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, format!("{}\n", lines.join("\n"))).unwrap();
    }
    fn random_buf(&mut self, size: usize) -> Vec<u8> {
        let mut b = vec![0u8; size];
        for c in b.chunks_exact_mut(4) {
            c.copy_from_slice(&self.rng.next().to_le_bytes());
        }
        for o in (0..size).step_by(65536) {
            b[o..(o + 512).min(size)].fill(0);
        }
        b
    }
    /// One commit editing 6 random lines, as each of the battery's history commits does.
    fn edit6(&mut self, extra: Option<&str>) {
        for k in 0..6 {
            let i = (self.rng.next() as usize) % self.texts.len();
            let w = self.vocab[(self.rng.next() % 2000) as usize].clone();
            let lines = &mut self.texts[i].1;
            let idx = (self.rng.next() as usize) % lines.len();
            lines[idx] = match (k, extra) {
                (0, Some(e)) => format!("{} {e}", lines[idx]),
                _ => format!("{} {w}", lines[idx]),
            };
            self.write_text(i);
        }
    }
}

fn generate(dir: &Path) -> Gen {
    let mut g = Gen { dir: dir.to_owned(), vocab: Vec::new(), texts: Vec::new(), rng: Rng(0x9e3779b9) };
    for _ in 0..2000 {
        let len = 3 + g.rng.next() % 7;
        g.vocab.push((0..len).map(|_| (b'a' + (g.rng.next() % 26) as u8) as char).collect());
    }
    if dir.join(".git").exists() {
        return g;
    }
    std::fs::create_dir_all(dir).unwrap();
    for i in 0..1200 {
        let n = 200 + g.rng.next() % 400;
        let lines = (0..n).map(|_| g.line()).collect();
        g.texts.push((format!("docs/d{:02}/f{:05}.txt", i % 40, i), lines));
        g.write_text(i);
    }
    let mut bins = Vec::new();
    for i in 0..80 {
        let rel = format!("assets/bin/blob-{i:03}.bin");
        let size = 2_500_000 + (g.rng.next() % 2_000_000) as usize;
        let b = g.random_buf(size);
        std::fs::create_dir_all(dir.join("assets/bin")).unwrap();
        std::fs::write(dir.join(&rel), b).unwrap();
        bins.push(rel);
    }
    git(dir, &["init", "-q", "-b", "main"]);
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", "history 0"]);
    for c in 1..=120 {
        g.edit6(None);
        if c % 10 == 0 {
            use std::io::Write;
            let rel = &bins[(g.rng.next() as usize) % bins.len()];
            let extra = g.random_buf(131072);
            std::fs::OpenOptions::new().append(true).open(dir.join(rel)).unwrap().write_all(&extra).unwrap();
        }
        if c % 20 == 0 {
            let lines = vec![g.line(), g.line()];
            g.texts.push((format!("docs/extra/x{c:04}.txt"), lines));
            g.write_text(g.texts.len() - 1);
        }
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-q", "-m", &format!("history {c}")]);
    }
    git(dir, &["repack", "-a", "-d", "-q", "--depth=50", "--window=10"]);
    g
}

/// Peak resident set size of this process so far (getrusage; bytes on macOS, KiB on Linux).
fn rss_mb() -> f64 {
    let mut u: libc::rusage = unsafe { std::mem::zeroed() };
    // SAFETY: writes into `u`.
    unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut u) };
    let unit = if cfg!(target_os = "macos") { 1.0 } else { 1024.0 };
    u.ru_maxrss as f64 * unit / 1048576.0
}

fn median(mut v: Vec<Duration>) -> Duration {
    v.sort();
    v[v.len() / 2]
}

#[test]
#[ignore]
fn search_bench() {
    let keep = std::env::var("SEARCH_BENCH_DIR").ok();
    let dir = keep.clone().map(PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join(format!("search-bench-{}", crate::unique_id())));
    let t = Instant::now();
    let mut g = generate(&dir);
    println!("generated (or reused) {} in {:?}", dir.display(), t.elapsed());
    if g.texts.is_empty() {
        // Reused: load the text files' lines back for the incremental edit.
        for e in walk(&dir.join("docs")) {
            let rel = e.strip_prefix(&dir).unwrap().to_string_lossy().into_owned();
            let lines = std::fs::read_to_string(&e).unwrap().lines().map(str::to_owned).collect();
            g.texts.push((rel, lines));
        }
        g.texts.sort();
    }
    let head = ObjectId::from_hex(git(&dir, &["rev-parse", "HEAD"]).as_bytes()).unwrap();
    let db = gix::odb::at(dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
    println!("peak rss before: {:.0} MB", rss_mb());

    // Full build.
    let t = Instant::now();
    let (docs, deleted, skipped) = changes(&db, None, head).unwrap();
    let t_read = t.elapsed();
    let ndocs = docs.len();
    let text_bytes: usize = docs.iter().filter_map(|d| d.text.as_ref().map(Vec::len)).sum();
    let full = write_segment(&docs, &deleted);
    drop(docs);
    let t_full = t.elapsed();
    let full_bytes = full.len();
    let full = Arc::new(Segment::parse(full).unwrap());
    println!(
        "full build: {ndocs} docs ({skipped} path-only), {:.1} MB text, read {t_read:?}, total {t_full:?}, segment {:.1} MB ({:.2}× text)",
        text_bytes as f64 / 1048576.0,
        full_bytes as f64 / 1048576.0,
        full_bytes as f64 / text_bytes as f64
    );
    println!("peak rss after full build: {:.0} MB", rss_mb());

    // Incremental: one more 6-file push, with a rare word.
    g.edit6(Some("zebracornflux42"));
    git(&dir, &["add", "-A"]);
    git(&dir, &["commit", "-q", "-m", "bench edit"]);
    let tip = ObjectId::from_hex(git(&dir, &["rev-parse", "HEAD"]).as_bytes()).unwrap();
    let db = gix::odb::at(dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
    let t = Instant::now();
    let (docs, deleted, _) = changes(&db, Some(head), tip).unwrap();
    let n_incr = docs.len();
    let incr = write_segment(&docs, &deleted);
    let t_incr = t.elapsed();
    let k = merge_count(&[full_bytes as u64, incr.len() as u64]);
    println!("incremental (6-file push): {n_incr} docs, {} bytes, {t_incr:?}, merge count {k}", incr.len());
    let incr = Arc::new(Segment::parse(incr).unwrap());
    let segs = vec![full.clone(), incr.clone()];
    let t = Instant::now();
    let merged = merge(&segs, false);
    println!("full merge of both: {:.1} MB in {:?}", merged.len() as f64 / 1048576.0, t.elapsed());
    drop(merged);
    // Reset after the run (keeps a reused repository at its generated state).
    git(&dir, &["reset", "-q", "--hard", &head.to_string()]);

    let repos = vec![("large".to_string(), segs)];
    let common = g.vocab[0].clone();
    let w1 = g.texts[0].1[0].split(' ').take(2).collect::<Vec<_>>().join(" ");
    let queries = [
        ("rare word", "zebracornflux42".to_string()),
        ("common word", common.clone()),
        ("phrase", format!("\"{w1}\"")),
        ("regex with literal", "/zebra\\w+flux\\d+/".to_string()),
        ("regex, common", format!("/{common} [a-z]+ {}/", g.vocab[1])),
        ("regex, no trigrams", "/q[a-z]z[a-z]q/".to_string()),
        ("2-char term (scan)", "qz".to_string()),
        ("path only", "path:d07 extension:txt".to_string()),
    ];
    for (label, q) in &queries {
        let mut times = Vec::new();
        let mut last = serde_json::Value::Null;
        for _ in 0..5 {
            let t = Instant::now();
            last = run(&repos, q, 1, 100, DEADLINE).unwrap();
            times.push(t.elapsed());
        }
        println!(
            "query {label:<20} {q:<40} total {:>5} incomplete {} median {:?}",
            last["total_count"], last["incomplete_results"], median(times)
        );
    }
    println!("peak rss at end: {:.0} MB", rss_mb());
    if keep.is_none() {
        std::fs::remove_dir_all(&dir).ok();
    }
}

fn walk(d: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(d).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() { out.extend(walk(&p)) } else { out.push(p) }
    }
    out
}
