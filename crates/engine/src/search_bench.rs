//! Measurement of the code search index on a repository shaped like the battery's large one
//! (tests/battery/run.ts `generateLarge`: 1,200 text files of 200–600 lines from a
//! 2,000-word vocabulary, 80 binary blobs of 2.5–4.5 MB, 121 commits of 6-line edits), with
//! the text scaled by `SEARCH_BENCH_SCALE` (default 1; 10 gives 12,000 text files).
//!
//! Generate once, then measure in a fresh process, so the peak RSS is the index's alone:
//! ```text
//! SEARCH_BENCH_DIR=<dir> SEARCH_BENCH_SCALE=10 SEARCH_BENCH_GEN=1 \
//!   cargo test --release -p githost-engine search_bench -- --ignored --nocapture
//! SEARCH_BENCH_DIR=<dir> cargo test --release -p githost-engine search_bench -- --ignored --nocapture
//! ```

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use gix::ObjectId;

use crate::search::{Segment, build, merge_count, merge_to};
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

fn vocab(rng: &mut Rng) -> Vec<String> {
    (0..2000)
        .map(|_| {
            let len = 3 + rng.next() % 7;
            (0..len).map(|_| (b'a' + (rng.next() % 26) as u8) as char).collect()
        })
        .collect()
}

fn line(rng: &mut Rng, vocab: &[String]) -> String {
    let n = 6 + rng.next() % 10;
    (0..n).map(|_| vocab[(rng.next() % 2000) as usize].as_str()).collect::<Vec<_>>().join(" ")
}

fn random_buf(rng: &mut Rng, size: usize) -> Vec<u8> {
    let mut b = vec![0u8; size];
    for c in b.as_chunks_mut::<4>().0 {
        c.copy_from_slice(&rng.next().to_le_bytes());
    }
    for o in (0..size).step_by(65536) {
        b[o..(o + 512).min(size)].fill(0);
    }
    b
}

/// Append a word to a random line of 6 random text files, on disk (a battery history commit).
fn edit6(dir: &Path, files: &[String], rng: &mut Rng, vocab: &[String], extra: Option<&str>) {
    for k in 0..6 {
        let rel = &files[(rng.next() as usize) % files.len()];
        let text = std::fs::read_to_string(dir.join(rel)).unwrap();
        let mut lines: Vec<&str> = text.lines().collect();
        let idx = (rng.next() as usize) % lines.len();
        let w = match (k, extra) {
            (0, Some(e)) => e.to_owned(),
            _ => vocab[(rng.next() % 2000) as usize].clone(),
        };
        let edited = format!("{} {w}", lines[idx]);
        lines[idx] = &edited;
        std::fs::write(dir.join(rel), format!("{}\n", lines.join("\n"))).unwrap();
    }
}

fn text_files(scale: usize) -> Vec<String> {
    (0..1200 * scale).map(|i| format!("docs/d{:02}/f{:05}.txt", i % 40, i)).collect()
}

fn generate(dir: &Path, scale: usize) {
    let mut rng = Rng(0x9e3779b9);
    let vocab = vocab(&mut rng);
    std::fs::create_dir_all(dir).unwrap();
    let files = text_files(scale);
    for rel in &files {
        let n = 200 + rng.next() % 400;
        let lines: Vec<String> = (0..n).map(|_| line(&mut rng, &vocab)).collect();
        std::fs::create_dir_all(dir.join(rel).parent().unwrap()).unwrap();
        std::fs::write(dir.join(rel), format!("{}\n", lines.join("\n"))).unwrap();
    }
    let mut bins = Vec::new();
    std::fs::create_dir_all(dir.join("assets/bin")).unwrap();
    for i in 0..80 {
        let rel = format!("assets/bin/blob-{i:03}.bin");
        let size = 2_500_000 + (rng.next() % 2_000_000) as usize;
        std::fs::write(dir.join(&rel), random_buf(&mut rng, size)).unwrap();
        bins.push(rel);
    }
    git(dir, &["init", "-q", "-b", "main"]);
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", "history 0"]);
    let mut files = files;
    for c in 1..=120 {
        edit6(dir, &files, &mut rng, &vocab, None);
        if c % 10 == 0 {
            use std::io::Write;
            let rel = &bins[(rng.next() as usize) % bins.len()];
            let extra = random_buf(&mut rng, 131072);
            std::fs::OpenOptions::new().append(true).open(dir.join(rel)).unwrap().write_all(&extra).unwrap();
        }
        if c % 20 == 0 {
            let rel = format!("docs/extra/x{c:04}.txt");
            std::fs::create_dir_all(dir.join("docs/extra")).unwrap();
            std::fs::write(dir.join(&rel), format!("{}\n{}\n", line(&mut rng, &vocab), line(&mut rng, &vocab))).unwrap();
            files.push(rel);
        }
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-q", "-m", &format!("history {c}")]);
    }
    git(dir, &["repack", "-a", "-d", "-q", "--depth=50", "--window=10"]);
    std::fs::write(dir.join(".git/bench-scale"), scale.to_string()).unwrap();
}

/// Heap accounting for the test binary: live and peak bytes allocated, so a phase's heap peak
/// can be told apart from RSS (which also counts mmapped segment and pack pages, file-backed
/// and reclaimable).
struct Counting;
static LIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static PEAK: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
// SAFETY: forwards to the system allocator; only counts.
unsafe impl std::alloc::GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: std::alloc::Layout) -> *mut u8 {
        let p = unsafe { std::alloc::System.alloc(l) };
        if !p.is_null() {
            let now = LIVE.fetch_add(l.size(), std::sync::atomic::Ordering::Relaxed) + l.size();
            PEAK.fetch_max(now, std::sync::atomic::Ordering::Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: std::alloc::Layout) {
        unsafe { std::alloc::System.dealloc(p, l) };
        LIVE.fetch_sub(l.size(), std::sync::atomic::Ordering::Relaxed);
    }
    unsafe fn realloc(&self, p: *mut u8, l: std::alloc::Layout, new: usize) -> *mut u8 {
        let q = unsafe { std::alloc::System.realloc(p, l, new) };
        if !q.is_null() {
            if new >= l.size() {
                let now = LIVE.fetch_add(new - l.size(), std::sync::atomic::Ordering::Relaxed) + new - l.size();
                PEAK.fetch_max(now, std::sync::atomic::Ordering::Relaxed);
            } else {
                LIVE.fetch_sub(l.size() - new, std::sync::atomic::Ordering::Relaxed);
            }
        }
        q
    }
}
#[global_allocator]
static ALLOC: Counting = Counting;

/// Peak heap since the last call, in MB; resets the peak to the live size.
fn heap_peak_mb() -> f64 {
    use std::sync::atomic::Ordering::Relaxed;
    let p = PEAK.swap(LIVE.load(Relaxed), Relaxed);
    p as f64 / 1048576.0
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

fn mb(b: u64) -> f64 {
    b as f64 / 1048576.0
}

#[test]
#[ignore]
fn search_bench() {
    let dir = PathBuf::from(std::env::var("SEARCH_BENCH_DIR").expect("SEARCH_BENCH_DIR"));
    if std::env::var("SEARCH_BENCH_GEN").is_ok() {
        let scale = std::env::var("SEARCH_BENCH_SCALE").ok().and_then(|s| s.parse().ok()).unwrap_or(1);
        let t = Instant::now();
        generate(&dir, scale);
        println!("generated scale {scale} at {} in {:?}", dir.display(), t.elapsed());
        return;
    }
    let scale: usize = std::fs::read_to_string(dir.join(".git/bench-scale")).unwrap().trim().parse().unwrap();
    let scratch = dir.join(".git/bench-scratch");
    std::fs::create_dir_all(&scratch).unwrap();
    let head = ObjectId::from_hex(git(&dir, &["rev-parse", "HEAD"]).as_bytes()).unwrap();
    let db = gix::odb::at(dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
    println!("scale {scale}; peak rss at start: {:.0} MB, heap {:.0} MB", rss_mb(), heap_peak_mb());

    // Full build.
    let full_path = scratch.join("full.seg");
    let t = Instant::now();
    let b = build(&db, None, head, &scratch, &full_path).unwrap();
    let t_full = t.elapsed();
    let full = Arc::new(Segment::open(&full_path).unwrap());
    let text: usize = (0..full.docs.len()).map(|i| full.content(i).len()).sum();
    println!(
        "full build: {} docs ({} path-only), {:.1} MB text, {t_full:?}, segment {:.1} MB ({:.2}× text); peak rss {:.0} MB, peak heap {:.1} MB",
        b.docs,
        b.skipped,
        text as f64 / 1048576.0,
        mb(b.bytes),
        b.bytes as f64 / text as f64,
        rss_mb(),
        heap_peak_mb()
    );

    // Incremental: one more 6-file push, with a rare word.
    let mut rng = Rng(0x1234567);
    let vocab = vocab(&mut Rng(0x9e3779b9));
    edit6(&dir, &text_files(scale), &mut rng, &vocab, Some("zebracornflux42"));
    git(&dir, &["add", "-A"]);
    git(&dir, &["commit", "-q", "-m", "bench edit"]);
    let tip = ObjectId::from_hex(git(&dir, &["rev-parse", "HEAD"]).as_bytes()).unwrap();
    let db = gix::odb::at(dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
    let incr_path = scratch.join("incr.seg");
    let t = Instant::now();
    let bi = build(&db, Some(head), tip, &scratch, &incr_path).unwrap();
    let t_incr = t.elapsed();
    git(&dir, &["reset", "-q", "--hard", &head.to_string()]);
    let k = merge_count(&[b.bytes, bi.bytes]);
    println!("incremental (6-file push): {} docs, {} bytes, {t_incr:?}, merge count {k}; peak rss {:.0} MB, peak heap {:.1} MB", bi.docs, bi.bytes, rss_mb(), heap_peak_mb());
    let incr = Arc::new(Segment::open(&incr_path).unwrap());
    let segs = vec![full.clone(), incr.clone()];

    let common = vocab[0].clone();
    let first = std::fs::read_to_string(dir.join(&text_files(scale)[0])).unwrap();
    let w1 = first.lines().next().unwrap().split(' ').take(2).collect::<Vec<_>>().join(" ");
    let queries = [
        ("rare word", "zebracornflux42".to_string()),
        ("common word", common.clone()),
        ("phrase", format!("\"{w1}\"")),
        ("regex with literal", "/zebra\\w+flux\\d+/".to_string()),
        ("regex, common", format!("/{common} [a-z]+ {}/", vocab[1])),
        ("regex, no trigrams", "/q[a-z]z[a-z]q/".to_string()),
        ("2-char term (scan)", "qz".to_string()),
        ("path only", "path:d07 extension:txt".to_string()),
    ];
    let repos = vec![("large".to_string(), segs.clone())];
    for (label, q) in &queries {
        let mut times = Vec::new();
        let mut last = serde_json::Value::Null;
        for _ in 0..5 {
            let t = Instant::now();
            last = run(&repos, q, 1, 100, DEADLINE).unwrap();
            times.push(t.elapsed());
        }
        println!(
            "query {label:<20} {q:<40} total {:>6} incomplete {} median {:?}",
            last["total_count"], last["incomplete_results"], median(times)
        );
    }
    println!("peak rss after queries: {:.0} MB, peak heap during queries {:.1} MB", rss_mb(), heap_peak_mb());

    // Merge the two (postings merged, content copied through).
    let merged_path = scratch.join("merged.seg");
    let t = Instant::now();
    let bytes = merge_to(&segs, false, &scratch, &merged_path).unwrap();
    println!("merge of both: {:.1} MB in {:?}; peak rss {:.0} MB, peak heap {:.1} MB", mb(bytes), t.elapsed(), rss_mb(), heap_peak_mb());
    drop(repos);
    drop(segs);
    std::fs::remove_dir_all(&scratch).ok();
}
