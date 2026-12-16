//! The engine's container under load (program issue #372): what bounds the heavy work one process
//! runs at once, and what makes identical clones share one pack.
//!
//! **The gate.** Building a pack, filling the cache, a cover, a repack and indexing a push each hold
//! memory that grows with the repository: the objects they count or index. Unbounded, forty of them
//! at once OOM-killed the container (exit 137) and every pack in flight died with it (program
//! projects/selfhost/notebooks/break-it.md, item 4; githost.ai 2026-12-16, about thirty clones of
//! githost/program after a deploy). So each takes a permit from a [`Gate`], weighted by what it is
//! estimated to hold, before its work begins. The gate admits in arrival order: the first waiter
//! goes once its weight fits in the budget beside what is held, or at once when nothing is held
//! (so one task larger than the budget still runs, alone). Strict order means a large build is
//! never passed over for ever by small ones. A second check backs the estimates: while the
//! container's anonymous memory (cgroup `memory.stat` anon; the page cache, mapped packs among it,
//! is reclaimable and doesn't count) is past [`PRESSURE`] of its limit, nothing more is admitted
//! unless nothing is held. A permit is never taken while another is held, so the queue can't
//! deadlock: a cover or repack takes its own after its fill has given its back.
//!
//! Two lanes, each its own gate: builds (clones, fetches, fills, covers, repacks) with
//! [`BUILD_SHARE`] of the memory, and pushes with [`PUSH_SHARE`]. A push holds its client's upload
//! while it waits, and is at most the gateway's request body (100 MB), so it mustn't queue behind
//! a clone of a large repository that takes minutes; its own lane keeps it moving and still
//! bounded. What neither lane holds is the process's own: its caches, threads and API calls.
//!
//! A wait has a cap ([`WAIT_CAP`]): past it the request is answered "busy" in the client's own
//! terms (git's `ERR` line, which it prints as "remote error"), never left to hang until something
//! between it and the engine cuts it (a runner's fetch gives up at 180 s).
//!
//! **Single-flight.** A whole clone (no haves, no shallow, no filter, no path-restricted reader)
//! of the same wants from the same packs is the same pack, byte for byte: the protocol lines before
//! it are written per request, and the gateway frames the rest. So the first such request leads a
//! [`Flight`]: it builds the pack once, under one permit, into a file on the disk, and every
//! request with the same key, its own included, streams that file as it grows. A client that goes
//! away stops only its own stream, never the build the others are reading. The finished file stays
//! [`LINGER`] after its last reader, so a wave of restores that arrives over minutes reads it too.
//! When the disk can't hold another flight beside the live packs and the flights already held,
//! the request builds alone, under the gate, as any other.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use crate::Res;

const MIB: u64 = 1 << 20;

/// Of the container's memory: what builds may hold at once.
pub(crate) const BUILD_SHARE: f64 = 0.5;
/// Of the container's memory: what pushes being indexed may hold at once.
pub(crate) const PUSH_SHARE: f64 = 0.2;
/// Of the container's memory: past this much anonymous memory, nothing more is admitted while
/// anything is held.
pub(crate) const PRESSURE: f64 = 0.8;

/// The longest a request waits for a permit (or for the flight it joined to be admitted) before it
/// is answered busy. Under a runner's 180 s fetch bound, with room for the fill and the first bytes.
#[cfg(not(test))]
pub(crate) const WAIT_CAP: Duration = Duration::from_secs(120);
#[cfg(test)]
pub(crate) const WAIT_CAP: Duration = Duration::from_secs(5);

/// The longest a job (a cover, a repack) waits for a permit: it has no client waiting on a stream.
pub(crate) const JOB_WAIT_CAP: Duration = Duration::from_secs(1800);

/// How long a finished flight's file stays after its last reader.
const LINGER: Duration = Duration::from_secs(600);

/// Free disk kept beside every flight.
const DISK_MARGIN: u64 = 1 << 30;

/// What a pack build holds: about this plus [`BUILD_PER_OBJECT`] for each object it may count (the
/// view's, an upper bound on what a clone sends). Measured by eng-load's bench
/// (crates/engine/src/upload_bench.rs, 2026-12-16): a clone of githost at 132k objects peaked at
/// 464-473 MB RSS against a ~180 MB baseline, about 100 MiB plus 2 KiB an object. An earlier
/// 400 B, read from ARCHITECTURE's "under 400 MiB at 982k objects", admitted five times the builds
/// the memory holds. To be measured again on githost/program, whose count is larger.
pub(crate) const BUILD_BASE: u64 = 100 * MIB;
pub(crate) const BUILD_PER_OBJECT: u64 = 2048;
/// A fetch with haves counts what the client lacks, mostly a few commits' objects: a fixed weight.
pub(crate) const FETCH_WEIGHT: u64 = 64 * MIB;
/// What indexing a pack holds: about this plus [`INDEX_PER_OBJECT`] for each of its objects
/// (a push's measured 100 MiB + 200 B an object, apps/gateway/src/engine-size.ts, whose 100 MiB
/// is mostly the process's own).
pub(crate) const INDEX_BASE: u64 = 32 * MIB;
pub(crate) const INDEX_PER_OBJECT: u64 = 200;

/// A build's weight: `objects` it may count.
pub(crate) fn build_weight(objects: u64) -> u64 {
    BUILD_BASE + BUILD_PER_OBJECT * objects
}

/// An index's weight: a pack of `objects`.
pub(crate) fn index_weight(objects: u64) -> u64 {
    INDEX_BASE + INDEX_PER_OBJECT * objects
}

/// Threads one count or index may use: half the cores, at least one. Concurrent builds share the
/// CPU instead of each taking all of it, and each thread's caches are memory the weights assume.
pub(crate) fn threads() -> usize {
    std::thread::available_parallelism().map_or(1, |n| (n.get() / 2).max(1))
}

/// The container's memory, as its cgroup reports it (cgroup v2), in bytes.
#[derive(serde::Serialize, Default, Clone, Copy)]
pub(crate) struct Container {
    /// Its limit: `memory.max`, else the machine's (`MemTotal`), else 0. `GITHOST_ENGINE_MEMORY`
    /// (bytes) gives it instead, and then every figure is the process's own (VmRSS, RssAnon, VmHWM).
    pub(crate) limit: u64,
    /// `memory.current`: everything charged to it, the page cache included.
    pub(crate) current: u64,
    /// `memory.stat` anon: what isn't file-backed, what an OOM is about. Without a cgroup, the
    /// process's own (RssAnon).
    pub(crate) anon: u64,
    /// `memory.peak`: the most `current` has been (0 where the kernel doesn't say).
    pub(crate) peak: u64,
}

fn cgroup(name: &str) -> Option<String> {
    std::fs::read_to_string(Path::new("/sys/fs/cgroup").join(name)).ok()
}

fn number(s: Option<String>) -> Option<u64> {
    s.and_then(|s| s.trim().parse().ok())
}

/// The container's memory now.
pub(crate) fn container() -> Container {
    // Given its memory, the process is its own container: its own figures, not the cgroup it
    // shares (a test, or a machine running several engines).
    if let Some(limit) = std::env::var("GITHOST_ENGINE_MEMORY").ok().and_then(|v| v.parse().ok()) {
        let m = crate::memory();
        return Container { limit, current: m.rss, anon: m.anon, peak: m.rss_peak };
    }
    let limit = number(cgroup("memory.max")).unwrap_or_else(machine);
    let anon = cgroup("memory.stat")
        .and_then(|s| s.lines().find_map(|l| l.strip_prefix("anon ").and_then(|v| v.trim().parse().ok())))
        .unwrap_or_else(|| crate::memory().anon);
    Container { limit, current: number(cgroup("memory.current")).unwrap_or(0), anon, peak: number(cgroup("memory.peak")).unwrap_or(0) }
}

/// The machine's memory: /proc/meminfo's MemTotal, else 0 (then the gate's budget comes from
/// `GITHOST_ENGINE_MEMORY` or is unbounded).
fn machine() -> u64 {
    std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|s| s.lines().find_map(|l| l.strip_prefix("MemTotal:").and_then(|v| v.trim().trim_end_matches("kB").trim().parse::<u64>().ok())))
        .map_or(0, |k| k * 1024)
}

/// A weighted, ordered semaphore over memory: see the module's doc.
pub(crate) struct Gate {
    name: &'static str,
    /// The most its permits' weights may add up to; 0: unbounded.
    budget: u64,
    /// The container's limit, for the pressure check; 0: no check.
    limit: u64,
    state: Mutex<GateState>,
    turn: Condvar,
}

#[derive(Default)]
struct GateState {
    held: u64,
    holders: usize,
    /// Waiters in arrival order: their tickets.
    queue: VecDeque<u64>,
    next: u64,
    admitted: u64,
    busy: u64,
}

/// What a gate holds and has done, for /memory and the log lines.
#[derive(serde::Serialize, Clone, Copy)]
pub(crate) struct GateStatus {
    pub(crate) budget: u64,
    pub(crate) held: u64,
    pub(crate) holders: usize,
    pub(crate) queued: usize,
    pub(crate) admitted: u64,
    pub(crate) busy: u64,
}

/// A request turned away: it waited [`WAIT_CAP`] and wasn't admitted.
#[derive(Debug)]
pub(crate) struct Busy(pub(crate) &'static str, pub(crate) Duration);

impl std::fmt::Display for Busy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "githost: the server is busy ({} waited {:?}); try again in a minute", self.0, self.1)
    }
}

impl std::error::Error for Busy {}

/// A gate's permit: its weight is held until it drops.
pub(crate) struct Permit {
    gate: &'static Gate,
    weight: u64,
    /// How long it waited.
    pub(crate) waited: Duration,
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut s = lock(&self.gate.state);
        s.held -= self.weight;
        s.holders -= 1;
        drop(s);
        self.gate.turn.notify_all();
    }
}

impl std::fmt::Debug for Permit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} MiB of {}, after {:?}", self.weight / MIB, self.gate.name, self.waited)
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Gate {
    pub(crate) fn new(name: &'static str, budget: u64, limit: u64) -> Gate {
        Gate { name, budget, limit, state: Mutex::default(), turn: Condvar::new() }
    }

    /// Wait for `weight` to be admitted, at most `cap`.
    pub(crate) fn admit(&'static self, weight: u64, cap: Duration) -> Result<Permit, Busy> {
        let started = Instant::now();
        let mut s = lock(&self.state);
        let ticket = s.next;
        s.next += 1;
        s.queue.push_back(ticket);
        loop {
            if s.queue.front() == Some(&ticket) && (s.holders == 0 || (self.fits(&s, weight) && !self.pressed())) {
                s.queue.pop_front();
                s.held += weight;
                s.holders += 1;
                s.admitted += 1;
                drop(s);
                // The next in line may fit too.
                self.turn.notify_all();
                return Ok(Permit { gate: self, weight, waited: started.elapsed() });
            }
            let waited = started.elapsed();
            if waited >= cap {
                s.queue.retain(|&t| t != ticket);
                s.busy += 1;
                drop(s);
                self.turn.notify_all();
                return Err(Busy(self.name, waited));
            }
            // Woken by a release; and once a second, for memory freed outside the gate.
            s = self.turn.wait_timeout(s, (cap - waited).min(Duration::from_secs(1))).unwrap_or_else(|e| e.into_inner()).0;
        }
    }

    fn fits(&self, s: &GateState, weight: u64) -> bool {
        self.budget == 0 || s.held + weight <= self.budget
    }

    fn pressed(&self) -> bool {
        self.limit > 0 && (container().anon as f64) > PRESSURE * self.limit as f64
    }

    pub(crate) fn status(&self) -> GateStatus {
        let s = lock(&self.state);
        GateStatus { budget: self.budget, held: s.held, holders: s.holders, queued: s.queue.len(), admitted: s.admitted, busy: s.busy }
    }
}

fn gates() -> &'static (Gate, Gate) {
    static G: OnceLock<(Gate, Gate)> = OnceLock::new();
    G.get_or_init(|| {
        let limit = container().limit;
        let share = |f: f64| (f * limit as f64) as u64;
        let g = (Gate::new("builds", share(BUILD_SHARE), limit), Gate::new("pushes", share(PUSH_SHARE), limit));
        eprintln!("engine: memory {} MiB; builds may hold {} MiB at once, pushes {} MiB", limit / MIB, g.0.budget / MIB, g.1.budget / MIB);
        g
    })
}

/// The builds' gate: clones, fetches, fills, covers, repacks.
pub(crate) fn builds() -> &'static Gate {
    &gates().0
}

/// The pushes' gate: a pushed pack being indexed.
pub(crate) fn pushes() -> &'static Gate {
    &gates().1
}

/// The container's memory and both gates, as one line for the log.
pub(crate) fn line() -> String {
    let c = container();
    let (b, p) = (builds().status(), pushes().status());
    format!(
        "memory {} MiB anon, {} MiB current, {} MiB peak, of {} MiB; builds {}/{} MiB by {}, {} queued; pushes {}/{} MiB by {}, {} queued",
        c.anon / MIB,
        c.current / MIB,
        c.peak / MIB,
        c.limit / MIB,
        b.held / MIB,
        b.budget / MIB,
        b.holders,
        b.queued,
        p.held / MIB,
        p.budget / MIB,
        p.holders,
        p.queued
    )
}

/// For /memory: the container and the gates and flights.
pub(crate) fn status() -> serde_json::Value {
    let f = flights();
    let m = lock(&f.map);
    serde_json::json!({
        "container": container(),
        "builds": builds().status(),
        "pushes": pushes().status(),
        "flights": {"held": m.len(), "led": f.led.load(std::sync::atomic::Ordering::Relaxed), "joined": f.joined.load(std::sync::atomic::Ordering::Relaxed)},
    })
}

/// The objects in a directory's pack indexes (v2: 1072 bytes of header and fan-out, 40 of
/// trailer, and at least 28 an object): an upper bound read from their sizes alone.
pub(crate) fn objects_in(pack_dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(pack_dir) else { return 0 };
    entries
        .flatten()
        .filter(|e| e.file_name().to_str().is_some_and(|n| n.ends_with(".idx")))
        .filter_map(|e| std::fs::metadata(e.path()).ok())
        .map(|m| m.len().saturating_sub(1072 + 40) / 28)
        .sum()
}

/// The bytes of a directory's packs.
pub(crate) fn pack_bytes(pack_dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(pack_dir) else { return 0 };
    entries
        .flatten()
        .filter(|e| e.file_name().to_str().is_some_and(|n| n.ends_with(".pack")))
        .filter_map(|e| std::fs::metadata(e.path()).ok())
        .map(|m| m.len())
        .sum()
}

/// One pack being built into a file, or built, and the requests reading it.
pub(crate) struct Flight {
    repo: String,
    path: PathBuf,
    /// The pack's estimated bytes (its packs'), for the disk check while it's written.
    bytes: u64,
    state: Mutex<FlightState>,
    grew: Condvar,
}

#[derive(Default)]
struct FlightState {
    /// Admitted to the gate: its build has begun. Until then a joiner waits, so a flight turned
    /// away turns them all away, before any of them has answered.
    started: bool,
    written: u64,
    /// Ended: Ok, or why it failed (a busy gate among them).
    done: Option<Result<(), String>>,
    readers: usize,
    /// When its last reader left.
    idle: Option<Instant>,
}

struct Flights {
    map: Mutex<HashMap<String, Arc<Flight>>>,
    led: std::sync::atomic::AtomicU64,
    joined: std::sync::atomic::AtomicU64,
    dir: OnceLock<PathBuf>,
}

fn flights() -> &'static Flights {
    static F: OnceLock<Flights> = OnceLock::new();
    F.get_or_init(|| Flights { map: Mutex::default(), led: Default::default(), joined: Default::default(), dir: OnceLock::new() })
}

/// Where flights are written under `data`, emptied at startup: a file an earlier process left is
/// one nobody reads.
pub(crate) fn init(data: &Path) {
    let dir = data.join("flight");
    std::fs::remove_dir_all(&dir).ok();
    std::fs::create_dir_all(&dir).ok();
    flights().dir.set(dir).ok();
}

/// Where flights are written: the data directory's (`init`), else, in a test, the process's own.
fn flight_dir() -> PathBuf {
    flights()
        .dir
        .get_or_init(|| {
            let d = std::env::temp_dir().join(format!("githost-flight-{}", std::process::id()));
            std::fs::create_dir_all(&d).ok();
            d
        })
        .clone()
}

/// The bytes free on the filesystem holding `p` (0 if it can't be read).
fn free_bytes(p: &Path) -> u64 {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(p.as_os_str().as_bytes()) else { return 0 };
    // SAFETY: statvfs fills the zeroed struct it's given, for a NUL-terminated path.
    unsafe {
        let mut s: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &mut s) != 0 {
            return 0;
        }
        (s.f_bavail as u64).saturating_mul(s.f_frsize as u64)
    }
}

/// What a pack request is, for the gate and the flights.
pub(crate) struct Plan {
    /// The flight's key, for a whole clone that can share one; None: built alone.
    pub(crate) key: Option<String>,
    pub(crate) weight: u64,
    /// The pack's estimated bytes: its packs'.
    pub(crate) bytes: u64,
}

/// A whole clone's flight key: the repository, the packs it's built from (forks' grants and all),
/// the wants and the tags it would include, each sorted.
pub(crate) fn key(repo: &str, packs: &[String], wants: &[gix::ObjectId], tags: &[(gix::ObjectId, gix::ObjectId)]) -> String {
    let mut packs = packs.to_vec();
    packs.sort();
    let mut wants = wants.to_vec();
    wants.sort();
    wants.dedup();
    let mut tags = tags.to_vec();
    tags.sort();
    tags.dedup();
    let tags: Vec<String> = tags.iter().map(|(t, p)| format!("{t}:{p}")).collect();
    let wants: Vec<String> = wants.iter().map(ToString::to_string).collect();
    format!("{repo}\n{}\n{}\n{}", packs.join(","), wants.join(","), tags.join(","))
}

/// Why a pack was built alone, not shared in a flight.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Alone {
    /// Not a pack anyone else's request would be (main.rs `shares_a_flight`): a fetch with haves,
    /// shallow, filtered, or a restricted reader's.
    Unshared,
    /// The disk can't hold its file beside the live packs and the flights still being written.
    Disk,
    /// Its file couldn't be made.
    File,
}

impl std::fmt::Display for Alone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Alone::Unshared => "unshared",
            Alone::Disk => "disk",
            Alone::File => "file",
        })
    }
}

/// How a pack request goes, once [`begin`] has admitted it: before any byte of its answer.
pub(crate) enum Start {
    /// Built for this request alone, into its response, and why.
    Alone(Permit, Alone),
    /// Building it for every reader of the flight: this request's thread builds, and streams it.
    Lead(Arc<Flight>, Permit),
    /// Streaming a flight another request leads.
    Follow(Arc<Flight>),
}

impl std::fmt::Debug for Start {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Start::Alone(p, why) => write!(f, "built alone ({why}), {p:?}"),
            Start::Lead(_, p) => write!(f, "led a flight, {p:?}"),
            Start::Follow(_) => write!(f, "joined a flight"),
        }
    }
}

/// Admit a pack request: join the flight already building its pack, or lead a new one, or build
/// alone; each waiting at most [`WAIT_CAP`] for the gate.
pub(crate) fn begin(plan: Plan) -> Result<Start, Busy> {
    let alone = |why: Alone| builds().admit(plan.weight, WAIT_CAP).map(|p| Start::Alone(p, why));
    let Some(key) = plan.key else { return alone(Alone::Unshared) };
    let f = flights();
    let mut map = lock(&f.map);
    sweep(&mut map, None);
    if let Some(flight) = map.get(&key).cloned() {
        let mut s = lock(&flight.state);
        if !matches!(s.done, Some(Err(_))) && std::fs::metadata(&flight.path).is_ok() {
            s.readers += 1;
            s.idle = None;
            drop(s);
            drop(map);
            f.joined.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            return follow(flight);
        }
        drop(s);
        map.remove(&key);
    }
    // Room for it, beside what every flight not yet written may still add.
    let dir = flight_dir();
    let owed: u64 = map
        .values()
        .map(|fl| {
            let s = lock(&fl.state);
            if s.done.is_some() { 0 } else { fl.bytes.saturating_sub(s.written) }
        })
        .sum();
    if free_bytes(&dir) < plan.bytes + owed + DISK_MARGIN {
        drop(map);
        return alone(Alone::Disk);
    }
    // At most one finished flight a repository: an older one nobody reads goes.
    let repo = key.split('\n').next().unwrap_or("").to_owned();
    sweep(&mut map, Some(&repo));
    let path = dir.join(format!("{}.pack", crate::unique_id()));
    if std::fs::File::create(&path).is_err() {
        drop(map);
        return alone(Alone::File);
    }
    let flight = Arc::new(Flight { repo, path, bytes: plan.bytes, state: Mutex::new(FlightState { readers: 1, ..FlightState::default() }), grew: Condvar::new() });
    map.insert(key.clone(), flight.clone());
    drop(map);
    f.led.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    match builds().admit(plan.weight, WAIT_CAP) {
        Ok(p) => {
            lock(&flight.state).started = true;
            flight.grew.notify_all();
            Ok(Start::Lead(flight, p))
        }
        Err(busy) => {
            {
                let mut s = lock(&flight.state);
                s.done = Some(Err(busy.to_string()));
                s.readers -= 1;
            }
            flight.grew.notify_all();
            let mut map = lock(&f.map);
            if map.get(&key).is_some_and(|fl| Arc::ptr_eq(fl, &flight)) {
                map.remove(&key);
            }
            std::fs::remove_file(&flight.path).ok();
            Err(busy)
        }
    }
}

/// Wait for the joined flight to be admitted (its leader waits in the gate), or turned away.
fn follow(flight: Arc<Flight>) -> Result<Start, Busy> {
    let t = Instant::now();
    let mut s = lock(&flight.state);
    while !s.started && s.done.is_none() {
        // The leader's own wait is capped at WAIT_CAP; this one too, with room for it to answer.
        if t.elapsed() >= WAIT_CAP + Duration::from_secs(5) {
            break;
        }
        s = flight.grew.wait_timeout(s, Duration::from_secs(1)).unwrap_or_else(|e| e.into_inner()).0;
    }
    if s.started {
        drop(s);
        return Ok(Start::Follow(flight));
    }
    s.readers -= 1;
    s.idle = Some(Instant::now());
    Err(Busy("builds", t.elapsed()))
}

/// Drop the flights no one reads that are failed, gone from the disk, past [`LINGER`], or (with
/// `repo`) finished flights of that repository.
fn sweep(map: &mut HashMap<String, Arc<Flight>>, repo: Option<&str>) {
    map.retain(|key, fl| {
        let s = lock(&fl.state);
        let unread = s.readers == 0;
        let drop = unread
            && (matches!(s.done, Some(Err(_)))
                || std::fs::metadata(&fl.path).is_err()
                || s.idle.is_some_and(|i| i.elapsed() >= LINGER)
                || (s.done.is_some() && repo.is_some_and(|r| key.split('\n').next() == Some(r))));
        if drop {
            std::fs::remove_file(&fl.path).ok();
        }
        !drop
    });
}

/// Drop a repository's flights no one reads (its packs were deleted or replaced).
pub(crate) fn forget(repo: &str) {
    let mut map = lock(&flights().map);
    map.retain(|key, fl| {
        let s = lock(&fl.state);
        let drop = s.readers == 0 && key.split('\n').next() == Some(repo);
        if drop {
            std::fs::remove_file(&fl.path).ok();
        }
        !drop
    });
}

impl Start {
    /// Send the pack into `out`: built here (`build` writes it), or read from the flight's file as
    /// it grows. Alone or leading, the permit is held until the build ends; leading, this thread
    /// builds into the file while another streams it to `out`, so this request's client going away
    /// never stops the build the flight's other readers are reading.
    pub(crate) fn run(self, out: &mut (dyn Write + Send), build: impl FnOnce(&mut dyn Write) -> Res<()>) -> Res<()> {
        match self {
            Start::Alone(_permit, _) => build(out),
            Start::Follow(flight) => tail(&flight, out),
            Start::Lead(flight, permit) => std::thread::scope(|s| {
                // A build that panics still ends the flight, before the scope waits for its reader.
                let _ending = Ending(&flight);
                let reader = s.spawn(|| tail(&flight, out));
                let built = std::fs::OpenOptions::new()
                    .append(true)
                    .open(&flight.path)
                    .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { e.into() })
                    .and_then(|file| {
                        let mut w = std::io::BufWriter::with_capacity(1 << 16, Grow { file, flight: &flight });
                        build(&mut w)?;
                        w.flush()?;
                        Ok(())
                    });
                drop(permit);
                let failed = built.as_ref().err().map(ToString::to_string);
                {
                    let mut st = lock(&flight.state);
                    st.done = Some(match failed {
                        None => Ok(()),
                        Some(e) => Err(e),
                    });
                }
                flight.grew.notify_all();
                let streamed = reader.join().unwrap_or_else(|_| Err("the flight's reader panicked".into()));
                built.and(streamed)
            }),
        }
    }
}

/// Ends a flight whose build stopped without saying how (a panic): its readers fail, not wait.
struct Ending<'a>(&'a Flight);

impl Drop for Ending<'_> {
    fn drop(&mut self) {
        let mut s = lock(&self.0.state);
        if s.done.is_none() {
            s.done = Some(Err("the flight's build stopped".into()));
        }
        drop(s);
        self.0.grew.notify_all();
    }
}

/// The flight's file as it's written: each write appended, then said.
struct Grow<'a> {
    file: std::fs::File,
    flight: &'a Flight,
}

impl Write for Grow<'_> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        let n = self.file.write(b)?;
        lock(&self.flight.state).written += n as u64;
        self.flight.grew.notify_all();
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Stream the flight's file into `out` as it's written, to its end.
fn tail(flight: &Flight, out: &mut (dyn Write + Send)) -> Res<()> {
    let streamed = (|| -> Res<()> {
        let mut file = std::fs::File::open(&flight.path)?;
        let (mut at, mut buf) = (0u64, vec![0u8; 1 << 16]);
        loop {
            let (written, done) = {
                let mut s = lock(&flight.state);
                while s.written == at && s.done.is_none() {
                    s = flight.grew.wait(s).unwrap_or_else(|e| e.into_inner());
                }
                (s.written, s.done.clone())
            };
            if let Some(Err(e)) = done {
                return Err(e.into());
            }
            let mut left = written - at;
            while left > 0 {
                let take = left.min(buf.len() as u64) as usize;
                let n = file.read(&mut buf[..take])?;
                if n == 0 {
                    return Err("the flight's file ended before its bytes".into());
                }
                out.write_all(&buf[..n])?;
                at += n as u64;
                left -= n as u64;
            }
            if done.is_some() {
                return Ok(());
            }
        }
    })();
    let mut s = lock(&flight.state);
    s.readers -= 1;
    let last = s.readers == 0;
    if last {
        s.idle = Some(Instant::now());
    }
    drop(s);
    if last {
        settle(flight);
    }
    streamed
}

/// With its last reader gone: the repository's other finished flights no one reads go, so it keeps
/// one on the disk, the latest to finish.
fn settle(flight: &Flight) {
    let mut map = lock(&flights().map);
    map.retain(|_, fl| {
        if std::ptr::eq(Arc::as_ptr(fl), flight) || fl.repo != flight.repo {
            return true;
        }
        let s = lock(&fl.state);
        let drop = s.readers == 0 && s.done.is_some();
        if drop {
            std::fs::remove_file(&fl.path).ok();
        }
        !drop
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leak(g: Gate) -> &'static Gate {
        Box::leak(Box::new(g))
    }

    #[test]
    fn a_gate_admits_what_fits_in_order_and_a_lone_task_past_the_budget() {
        let g = leak(Gate::new("t", 100, 0));
        let big = g.admit(150, Duration::from_secs(1)).expect("alone, past the budget");
        // Nothing else while it's held.
        assert!(g.admit(10, Duration::from_millis(100)).is_err());
        drop(big);
        let a = g.admit(60, Duration::from_secs(1)).expect("fits");
        let b = g.admit(40, Duration::from_secs(1)).expect("fits beside");
        assert_eq!(g.status().held, 100);
        // In order: a large waiter isn't passed by a small one behind it. The two never fit together,
        // so the small one is admitted only once the large one has said it was first.
        let order = Arc::new(Mutex::new(Vec::new()));
        std::thread::scope(|s| {
            let o = order.clone();
            s.spawn(move || {
                let _p = g.admit(95, Duration::from_secs(5)).expect("large");
                o.lock().unwrap().push("large");
            });
            while g.status().queued < 1 {
                std::thread::sleep(Duration::from_millis(5));
            }
            let o = order.clone();
            s.spawn(move || {
                let _p = g.admit(10, Duration::from_secs(5)).expect("small");
                o.lock().unwrap().push("small");
            });
            while g.status().queued < 2 {
                std::thread::sleep(Duration::from_millis(5));
            }
            drop(b);
            std::thread::sleep(Duration::from_millis(50));
            assert!(order.lock().unwrap().is_empty(), "the small one passed the large one");
            drop(a);
        });
        assert_eq!(*order.lock().unwrap(), ["large", "small"]);
        assert_eq!(g.status().held, 0);
    }

    #[test]
    fn a_wait_past_its_cap_is_busy_and_leaves_the_line() {
        let g = leak(Gate::new("t", 100, 0));
        let held = g.admit(100, Duration::from_secs(1)).unwrap();
        let e = g.admit(1, Duration::from_millis(50)).unwrap_err();
        assert!(e.to_string().contains("busy"), "{e}");
        assert_eq!((g.status().queued, g.status().busy), (0, 1));
        drop(held);
        g.admit(1, Duration::from_millis(50)).expect("the line moves on");
    }

    #[test]
    fn identical_clones_share_one_build_and_a_dropped_reader_stops_only_itself() {
        let key = format!("flight-test-{}\npacks\nwants\n", crate::unique_id());
        let plan = || Plan { key: Some(key.clone()), weight: 1, bytes: 0 };
        let builds_run = std::sync::atomic::AtomicUsize::new(0);
        let pack: Vec<u8> = (0..200_000u32).flat_map(|i| i.to_le_bytes()).collect();
        let lead = begin(plan()).unwrap();
        assert!(matches!(lead, Start::Lead(..)));
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let (pack_at, runs) = (&pack, &builds_run);
        std::thread::scope(|s| {
            let leader = s.spawn(move || {
                let mut got = Vec::new();
                lead.run(&mut got, |w| {
                    runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    w.write_all(&pack_at[..1000])?;
                    w.flush()?;
                    wait.recv().ok();
                    w.write_all(&pack_at[1000..])?;
                    Ok(())
                })
                .unwrap();
                got
            });
            // Joiners while it builds, one of which goes away after its first bytes.
            let joiners: Vec<_> = (0..4)
                .map(|_| {
                    let start = begin(plan()).unwrap();
                    assert!(matches!(start, Start::Follow(_)));
                    s.spawn(move || {
                        let mut got = Vec::new();
                        start.run(&mut got, |_| unreachable!("a joiner never builds")).unwrap();
                        got
                    })
                })
                .collect();
            let start = begin(plan()).unwrap();
            let quitter = s.spawn(move || start.run(&mut Quits(0), |_| unreachable!()));
            release.send(()).unwrap();
            assert_eq!(leader.join().unwrap(), pack);
            for j in joiners {
                assert_eq!(j.join().unwrap(), pack);
            }
            assert!(quitter.join().unwrap().is_err());
        });
        assert_eq!(builds_run.load(std::sync::atomic::Ordering::SeqCst), 1);
        // Finished, it's read again from the file, with no build.
        let mut got = Vec::new();
        let again = begin(plan()).unwrap();
        assert!(matches!(again, Start::Follow(_)));
        again.run(&mut got, |_| unreachable!()).unwrap();
        assert_eq!(got, pack);
        forget(key.split('\n').next().unwrap());
        assert!(matches!(begin(plan()).unwrap(), Start::Lead(..)));
    }

    /// A client that reads 4 KiB and goes.
    struct Quits(usize);

    impl Write for Quits {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            if self.0 > 4096 {
                return Err(std::io::ErrorKind::BrokenPipe.into());
            }
            self.0 += b.len();
            Ok(b.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
}
