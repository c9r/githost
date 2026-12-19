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
//! never passed over for ever by small ones. A job (a cover, a repack), with no client waiting on
//! it, never holds up a request: a request passes a queued job, and a job goes only when no request
//! waits ([`Gate::admit_job`]). A second check backs the estimates: while the
//! container's anonymous memory (cgroup `memory.stat` anon; the page cache, mapped packs among it,
//! is reclaimable and doesn't count) is past [`PRESSURE`] of its limit, nothing more is admitted
//! unless nothing is held. A permit is never taken while another in the same lane is held, so the
//! queue can't deadlock: a cover or repack takes its own after its fill has given its back. The
//! permits taken while another is held are a fetch's top-up ([`top_up`]), in the builds' lane while
//! it holds its fetch permit (nothing in the builds' lane waits for a fetch permit, so no cycle
//! forms), and a permit of no weight, which never waits (a fetch read by range, admitted to its
//! flight after building its pack under its fetch permit).
//!
//! Three lanes, each its own gate: builds (clones, fills, covers, repacks, large reads) with
//! [`BUILD_SHARE`] of the memory, fetches with haves with [`FETCH_SHARE`], and pushes with
//! [`PUSH_SHARE`]. A push holds its client's upload while it waits, and is at most the gateway's
//! request body (100 MB), so it mustn't queue behind a clone of a large repository that takes
//! minutes; its own lane keeps it moving and still bounded. A fetch with haves is an agent's pull,
//! small and fixed ([`FETCH_WEIGHT`]): in the builds' strict order it waited behind whole clones
//! (githost.ai, 2026-12-16: 86-100 s for a pull of program), so it has its own lane too. What no
//! lane holds is the process's own: its caches, threads and API calls.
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
pub(crate) const BUILD_SHARE: f64 = 0.4;
/// Of the container's memory: what fetches with haves may hold at once (beside builds, the 0.5
/// builds alone had before).
pub(crate) const FETCH_SHARE: f64 = 0.1;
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
/// A repack merging at most this many pack bytes is admitted as a request, not a job
/// ([`Gate::admit_merge`]). A push from a repository that doesn't share the remote's refs (a fresh
/// clone, a fork, rewritten history) lands a pack holding duplicates, which keeps every clone from
/// streaming the stored packs until a repack merges it away: a few objects, often a few hundred
/// bytes. As a job it went only when no job was held and no request queued, so it waited behind a
/// whole repository's cover or flight (githost.ai r117, 2026-12-17: 45 s for 1 object of 171
/// bytes), and each clone meanwhile was built whole (first byte 11-29 s). A duplicate pack from such
/// a push is this size or smaller (eng-flight).
pub(crate) const SMALL_MERGE_BYTES: u64 = 16 * MIB;

/// How long a finished flight's file stays after its last reader.
const LINGER: Duration = Duration::from_secs(600);

/// Free disk kept beside every flight, at most: on a smaller disk, a sixteenth of it
/// ([`disk_margin`]). A fixed 1 GiB was half a standard-1 engine's 8 GB and turned away every
/// flight of a 1.3 GB repository there (githost/program on githost.ai, 2026-12-16).
const DISK_MARGIN: u64 = 1 << 30;

/// Free disk kept beside every flight: a sixteenth of the disk, at most [`DISK_MARGIN`].
pub(crate) fn disk_margin() -> u64 {
    match disk_bytes(&flight_dir()) {
        0 => DISK_MARGIN,
        total => (total / 16).min(DISK_MARGIN),
    }
}

/// Whether a flight under `key` (a whole clone's, `key`) is already held, to be joined: its file
/// is on the disk, and a request that joins it needs no room of its own.
pub(crate) fn held(key: &str, r2: bool) -> bool {
    let key = if r2 { format!("{key}\nr2") } else { key.to_owned() };
    lock(&flights().map).contains_key(&key)
}

/// The free disk a flight of `bytes` needs before it starts: its own, what the flights still
/// being written may add, and the margin. main.rs asks evict.rs for this much first.
pub(crate) fn room_for(bytes: u64) -> u64 {
    let owed: u64 = lock(&flights().map)
        .values()
        .map(|fl| {
            let s = lock(&fl.state);
            if s.done.is_some() || fl.spool.is_some() { 0 } else { fl.bytes.saturating_sub(s.written) }
        })
        .sum();
    bytes + owed + disk_margin()
}

/// What a pack build holds: about this plus [`BUILD_PER_OBJECT`] for each object it may count (the
/// view's, an upper bound on what a clone sends), with margin over what's been measured in anon
/// memory (RSS counts the packs' mapped pages, which the kernel takes back):
/// - r112, 2026-12-17: a repack's count of 4.09M objects (llvm) peaked at 893 MiB anon, about 200 B
///   an object over the base; weighed 1.4 GiB here.
/// - eng-load's bench (upload_bench.rs, 2026-12-17, sampling RssAnon every 5 ms): a clone of
///   githost at 191k objects peaked at 89 MiB anon cold, 102 MiB warm, copying stored deltas with
///   no delta search of its own; 447 MiB here. Its first reading, 2 KiB an object, was RSS, almost
///   all the packs' mapped file pages (366 MB of 391), which the kernel takes back: weighed at that,
///   r112's repack went in alone past the budget and turned its clones away.
/// - ARCHITECTURE: every fetch and clone under 400 MiB at 982k objects; 640 MiB here.
///
/// Each build's estimate is logged beside the memory when it's released (`Permit`), so this stays
/// checked. It agrees with engine-size.ts's classes: each holds a build of its most objects.
pub(crate) const BUILD_BASE: u64 = 400 * MIB;
pub(crate) const BUILD_PER_OBJECT: u64 = 256;
/// A fetch with haves counts what the client lacks, mostly a few commits' objects: a fixed weight.
pub(crate) const FETCH_WEIGHT: u64 = 64 * MIB;
/// A fetch with haves's pack, as its flight is planned before the count: what it lacks, mostly a
/// few commits'. Never the repository's whole pack bytes, which made room on the disk for all of it
/// (evicting others' caches for a fetch of a few MB) and, before /8, refused every fetch of a
/// repository past 2.5 GiB (githost.ai, 2026-12-17 05:05). Planned from it, its parts are 8 MiB,
/// doubling past the 32nd: a fetch that turns out large still fits its 40 parts.
pub(crate) const FETCH_BYTES: u64 = 64 * MIB;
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
/// The rest of a build's weight once its count is known, for a task admitted at less before it (a
/// fetch with haves, at [`FETCH_WEIGHT`]): once `objects` at [`BUILD_PER_OBJECT`] each pass
/// `held`, a permit in the builds' lane for the rest of [`build_weight`]`(objects)`, waiting at most
/// `cap`; none when `held` covers them. A fetch permit held while this waits
/// can't deadlock: nothing in the builds' lane ever waits for a fetch permit. Its cost: while the
/// top-up waits, the fetch's own permit is held and idle, for up to `cap`. The top-up is the
/// caller's local, dropped when its write ends, as the fetch's own permit is; it never travels
/// with the answer.
pub(crate) fn top_up(held: u64, objects: u64, cap: Duration) -> Result<Option<Permit>, Busy> {
    builds().top_up(held, objects, cap)
}

pub(crate) fn index_weight(objects: u64) -> u64 {
    INDEX_BASE + INDEX_PER_OBJECT * objects
}

/// Blobs read whole this large or smaller take no permit: a page's file (code.rs INLINE).
pub(crate) const BLOB_FREE: u64 = 1 << 20;

/// A whole blob's read (the API's file and git-blob reads, up to 100 MB), past [`BLOB_FREE`]:
/// its bytes inflated, its delta base beside them, and its answer's copy (a third more again when
/// sent as base64), held until it's answered. None for a small one. Busy past the cap.
pub(crate) fn blob_permit(size: u64, base64: bool) -> Result<BlobPermit, Busy> {
    if size <= BLOB_FREE {
        return Ok(BlobPermit(None));
    }
    let weight = if base64 { size * 3 + size * 4 / 3 } else { size * 3 };
    builds().admit(weight, WAIT_CAP).map(|p| BlobPermit(Some(p)))
}

/// A blob read's permit, carried in its answer (api.rs `Out::Blob`) until it's sent. Its Debug is
/// its weight alone: an answer read cold and warm prints the same.
pub(crate) struct BlobPermit(pub(crate) Option<Permit>);

impl std::fmt::Debug for BlobPermit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} MiB", self.0.as_ref().map_or(0, |p| p.weight / MIB))
    }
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
    /// Of `held`, what jobs hold: a request doesn't wait on it while real memory has room (`enter`).
    jobs: u64,
    holders: usize,
    /// Waiters in arrival order: their tickets, and whether each is a job's.
    queue: VecDeque<(u64, bool)>,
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
    job: bool,
    /// How long it waited.
    pub(crate) waited: Duration,
}

impl Drop for Permit {
    fn drop(&mut self) {
        // A large estimate, beside what the memory says: so BUILD_PER_OBJECT is checked by every
        // big build (the process's anon now and its peak, which covers this build's).
        if self.weight >= 512 * MIB {
            let c = container();
            eprintln!("gate {}: released {} MiB estimated{}; anon {} MiB now, container peak {} MiB, of {} MiB", self.gate.name, self.weight / MIB, if self.job { " (a job)" } else { "" }, c.anon / MIB, c.peak / MIB, c.limit / MIB);
        }
        let mut s = lock(&self.gate.state);
        s.held -= self.weight;
        if self.job {
            s.jobs -= self.weight;
        }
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

    /// [`top_up`], in this gate.
    fn top_up(&'static self, held: u64, objects: u64, cap: Duration) -> Result<Option<Permit>, Busy> {
        // The trigger is the count's own share, without build_weight's base: that base (400 MiB) is
        // past FETCH_WEIGHT itself, so with it every fetch would top up, and wait in the builds' lane
        // its own lane exists to keep it out of. Once it fires, the fetch is a clone's work (caches,
        // the delta window), and is weighed as a clone of its count is (rev-eng).
        if BUILD_PER_OBJECT * objects <= held {
            return Ok(None);
        }
        self.admit(build_weight(objects).saturating_sub(held), cap).map(Some)
    }

    /// Wait for a request's `weight` to be admitted, at most `cap`.
    pub(crate) fn admit(&'static self, weight: u64, cap: Duration) -> Result<Permit, Busy> {
        self.enter(weight, cap, false)
    }

    /// Wait for a job's `weight` (a cover, a repack: no client waiting on it) to be admitted, at
    /// most [`JOB_WAIT_CAP`]. A job never holds up a request: a request passes any job queued ahead
    /// of it, and a job goes only when no request is waiting. A job's wait is long so that it can
    /// wait for a quiet moment; in the one line, a job at the front waiting for room for a whole
    /// history would turn every clone behind it into "busy" at [`WAIT_CAP`].
    pub(crate) fn admit_job(&'static self, weight: u64) -> Result<Permit, Busy> {
        self.enter(weight, JOB_WAIT_CAP, true)
    }

    /// A repack's permit for a merge of `merged` pack bytes and `objects` objects, at its
    /// [`build_weight`]: a job's, or first a request's when the merge is at most
    /// [`SMALL_MERGE_BYTES`]. As a request it queues in turn with clones, and goes in beside a job
    /// while the memory holds both ([`Self::beside_jobs`]), so it's no way around the memory gate.
    /// It's a request for [`WAIT_CAP`] at most, as a clone is, then a job: at the head of the line
    /// for a job's wait, it would hold every request behind it (eng-flight).
    pub(crate) fn admit_merge(&'static self, merged: u64, objects: u64) -> Result<Permit, Busy> {
        let weight = build_weight(objects);
        if merged <= SMALL_MERGE_BYTES {
            self.enter(weight, WAIT_CAP, false).or_else(|_| self.admit_job(weight))
        } else {
            self.admit_job(weight)
        }
    }

    fn enter(&'static self, weight: u64, cap: Duration, job: bool) -> Result<Permit, Busy> {
        let started = Instant::now();
        let mut s = lock(&self.state);
        // Weighing nothing, it takes no one's room: in at once, never queued. The one such request is
        // one that holds a permit in this lane already (a fetch read by range, its pack built under
        // its own: main.rs `prebuilt`). Queued in turn, it waited behind a request waiting for the
        // room it holds, and both waited out the cap (product-head's load, 2026-12-17: fetches of
        // 108-120 s, one fetch at a time in a small container's lane).
        if weight == 0 {
            s.holders += 1;
            s.admitted += 1;
            return Ok(Permit { gate: self, weight, job, waited: started.elapsed() });
        }
        let ticket = s.next;
        s.next += 1;
        s.queue.push_back((ticket, job));
        loop {
            // A request's turn: no request ahead of it. A job's: nobody ahead, and no request behind.
            let turn = if job {
                s.queue.front() == Some(&(ticket, true)) && s.queue.iter().all(|&(_, j)| j)
            } else {
                s.queue.iter().find(|&&(_, j)| !j) == Some(&(ticket, false))
            };
            let beside = !job && !(s.holders == 0 || (self.fits(&s, weight) && !self.pressed())) && self.beside_jobs(&s, weight);
            if turn && (s.holders == 0 || (self.fits(&s, weight) && !self.pressed()) || beside) {
                // Said, so the first big clone beside a repack measures what this rests on: that a
                // job's estimate covers its peak, and the clone's delta window fits beside it.
                if beside {
                    let c = container();
                    eprintln!("gate {}: a request of {} MiB in beside jobs holding {} MiB estimated, {} MiB held in all; anon {} MiB of {} MiB", self.name, weight / MIB, s.jobs / MIB, s.held / MIB, c.anon / MIB, c.limit / MIB);
                }
                s.queue.retain(|&(t, _)| t != ticket);
                s.held += weight;
                if job {
                    s.jobs += weight;
                }
                s.holders += 1;
                s.admitted += 1;
                drop(s);
                // The next in line may fit too.
                self.turn.notify_all();
                return Ok(Permit { gate: self, weight, job, waited: started.elapsed() });
            }
            let waited = started.elapsed();
            if waited >= cap {
                s.queue.retain(|&(t, _)| t != ticket);
                s.busy += 1;
                drop(s);
                self.turn.notify_all();
                return Err(Busy(self.name, waited));
            }
            // Woken by a release; and once a second, for memory freed outside the gate.
            s = self.turn.wait_timeout(s, (cap - waited).min(Duration::from_secs(1))).unwrap_or_else(|e| e.into_inner()).0;
        }
    }

    /// Whether the least a request weighs ([`FETCH_WEIGHT`]) would wait now: a request is already
    /// waiting (a queued job doesn't count: a request passes it), or it wouldn't fit beside what's
    /// held. A reader's pre-check, before a request is
    /// read and its weight known (main.rs): a try that would wait goes to another reader instead.
    pub(crate) fn full(&self) -> bool {
        let s = lock(&self.state);
        s.queue.iter().any(|&(_, job)| !job) || (s.holders > 0 && !((self.fits(&s, FETCH_WEIGHT) && !self.pressed()) || self.beside_jobs(&s, FETCH_WEIGHT)))
    }

    fn fits(&self, s: &GateState, weight: u64) -> bool {
        self.budget == 0 || s.held + weight <= self.budget
    }

    /// Whether a request of `weight` goes in beside the jobs held, though it doesn't fit the budget
    /// with them: it fits beside the other requests, and the container's memory holds it under
    /// PRESSURE, counting everything held at the larger of its estimate and the real anon: a repack
    /// early in its count is far below its peak, and the clones let in then mustn't meet its growth,
    /// nor each other's (rev-eng). A job (a compaction repack: 554 s of 4M objects on r112, admitted alone) never turns
    /// a clone away while there's memory for it, and a request is never preempted: a job's estimate
    /// is only an estimate, and the memory is the truth (r112 2026-12-17: an 8089 MiB estimate, 893
    /// MiB anon at its peak, both its clones "busy" after 120 s behind it).
    fn beside_jobs(&self, s: &GateState, weight: u64) -> bool {
        s.jobs > 0
            && (self.budget == 0 || s.held - s.jobs + weight <= self.budget)
            && self.limit > 0
            && (container().anon.max(s.held).saturating_add(weight) as f64) <= PRESSURE * self.limit as f64
    }

    fn pressed(&self) -> bool {
        self.limit > 0 && (container().anon as f64) > PRESSURE * self.limit as f64
    }

    pub(crate) fn status(&self) -> GateStatus {
        let s = lock(&self.state);
        GateStatus { budget: self.budget, held: s.held, holders: s.holders, queued: s.queue.len(), admitted: s.admitted, busy: s.busy }
    }
}

fn gates() -> &'static (Gate, Gate, Gate) {
    static G: OnceLock<(Gate, Gate, Gate)> = OnceLock::new();
    G.get_or_init(|| {
        let limit = container().limit;
        let share = |f: f64| (f * limit as f64) as u64;
        // A lane's budget is at least one fetch: a small container still lets one through.
        let g = (Gate::new("builds", share(BUILD_SHARE), limit), Gate::new("pushes", share(PUSH_SHARE), limit), Gate::new("fetches", share(FETCH_SHARE).max(FETCH_WEIGHT), limit));
        eprintln!("engine: memory {} MiB; builds may hold {} MiB at once, fetches {} MiB, pushes {} MiB", limit / MIB, g.0.budget / MIB, g.2.budget / MIB, g.1.budget / MIB);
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

/// The fetches' gate: an upload-pack with haves, weighed [`FETCH_WEIGHT`].
pub(crate) fn fetches() -> &'static Gate {
    &gates().2
}

/// The container's memory and both gates, as one line for the log.
pub(crate) fn line() -> String {
    let c = container();
    let (b, p, f) = (builds().status(), pushes().status(), fetches().status());
    format!(
        "memory {} MiB anon, {} MiB current, {} MiB peak, of {} MiB; builds {}/{} MiB by {}, {} queued; fetches {}/{} MiB by {}, {} queued; pushes {}/{} MiB by {}, {} queued",
        c.anon / MIB,
        c.current / MIB,
        c.peak / MIB,
        c.limit / MIB,
        b.held / MIB,
        b.budget / MIB,
        b.holders,
        b.queued,
        f.held / MIB,
        f.budget / MIB,
        f.holders,
        f.queued,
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
        "fetches": fetches().status(),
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
    /// Its name in R2 and to followers: sha256 of its key, 64 hex digits.
    pub(crate) hash: String,
    /// Stored in R2 in parts as it's written (`x-githost-follow`, program clone-via-r2.md), for
    /// followers outside this process; else streamed from the file to readers here.
    r2: bool,
    /// Built for one request alone (an R2 flight under a unique id): no one else will follow it.
    alone: bool,
    path: PathBuf,
    /// The pack's estimated bytes (its packs'), for the disk check while it's written.
    bytes: u64,
    /// Objects its build has counted so far (main.rs `count`, through [`counting`]): what a
    /// follower hears while nothing is written yet, which on a large repository is most of a minute.
    counted: Arc<std::sync::atomic::AtomicUsize>,
    /// How far its `prepare` (a cover's fill, [`begin_after`]) has gone: what a follower hears
    /// before the build is admitted, which a cold fill can take minutes over.
    filling: Arc<Filling>,
    /// An R2 flight with no file (the disk couldn't hold one): its pack in memory, a window of it,
    /// each part's bytes let go once stored ([`Spool`]).
    spool: Option<Spool>,
    state: Mutex<FlightState>,
    grew: Condvar,
}

std::thread_local! {
    /// The counter of the R2 flight this thread builds, while it builds it (`Start::fly`).
    static COUNTING: std::cell::RefCell<Option<Arc<std::sync::atomic::AtomicUsize>>> = const { std::cell::RefCell::new(None) };
}

/// Where this thread's count says how far it is: the R2 flight it builds, if it builds one.
pub(crate) fn counting() -> Option<Arc<std::sync::atomic::AtomicUsize>> {
    COUNTING.with(|c| c.borrow().clone())
}

/// The most of a fileless flight's pack held in memory at once: two pieces, one going up while the
/// next is built. Weighed into its permit (`start`), so the gate counts it as the build's own.
pub(crate) const SPOOL: u64 = 2 * PIECE;

/// A fileless R2 flight's pack as it's built: the bytes from `base` not yet stored, at most SPOOL of
/// them; the build waits for room while its parts go up (the time it waits is logged). Its last 20
/// bytes are kept apart, for the trailer, and part 0 stays until it's stored, for an inline pack.
#[derive(Default)]
struct Spool {
    held: Mutex<Held>,
    room: Condvar,
}

#[derive(Default)]
struct Held {
    base: u64,
    data: std::collections::VecDeque<u8>,
    tail: Vec<u8>,
    blocked: Duration,
}

impl Spool {
    /// Take what fits of `b` (at least a byte), waiting for room while none is free. Err once the
    /// flight's parts failed: nothing will make room again.
    fn write(&self, flight: &Flight, b: &[u8]) -> std::io::Result<usize> {
        let mut h = lock(&self.held);
        let t = Instant::now();
        while h.data.len() as u64 >= SPOOL {
            if lock(&flight.state).parts.is_some() {
                return Err(std::io::Error::other("the flight's parts ended before its build"));
            }
            h = self.room.wait_timeout(h, KEEPALIVE).unwrap_or_else(|e| e.into_inner()).0;
        }
        h.blocked += t.elapsed();
        // The whole window at once: grown by doubling, it would hold half again as much while it
        // moves (rev-eng).
        if h.data.capacity() == 0 {
            h.data.reserve_exact(SPOOL as usize);
        }
        let n = b.len().min((SPOOL - h.data.len() as u64) as usize);
        h.data.extend(&b[..n]);
        let keep = h.tail.len().saturating_add(n).saturating_sub(20).min(h.tail.len());
        h.tail.drain(..keep);
        h.tail.extend(&b[n.saturating_sub(20)..n]);
        Ok(n)
    }

    fn read_at(&self, buf: &mut [u8], at: u64) -> std::io::Result<usize> {
        let h = lock(&self.held);
        let from = at.checked_sub(h.base).ok_or_else(|| std::io::Error::other(format!("byte {at} was let go (held from {})", h.base)))? as usize;
        let n = buf.len().min(h.data.len().saturating_sub(from));
        for (d, s) in buf[..n].iter_mut().zip(h.data.range(from..from + n)) {
            *d = *s;
        }
        Ok(n)
    }

    /// Let go of the bytes before `to`: stored.
    fn release(&self, to: u64) {
        let mut h = lock(&self.held);
        let n = (to.saturating_sub(h.base) as usize).min(h.data.len());
        h.data.drain(..n);
        h.base += n as u64;
        drop(h);
        self.room.notify_all();
    }
}

/// What a flight's part is read from: its file, or (fileless) its spool. Ranges are read once
/// they're written; a fileless one's only until they're let go.
pub(crate) struct Body<'a> {
    flight: &'a Flight,
    file: Option<std::fs::File>,
}

impl Body<'_> {
    /// Read the pack's bytes at `at` into `buf` → how many (0 past what's written, or let go).
    pub(crate) fn read_at(&self, buf: &mut [u8], at: u64) -> std::io::Result<usize> {
        use std::os::unix::fs::FileExt;
        match (&self.file, &self.flight.spool) {
            (Some(f), _) => f.read_at(buf, at),
            (None, Some(s)) => s.read_at(buf, at),
            (None, None) => Err(std::io::Error::other("a flight with neither file nor spool")),
        }
    }

    /// Wait until the pack is written to `to`, or its build ends → how far it's written, at most `to`.
    /// Err if the build failed.
    pub(crate) fn wait(&self, to: u64) -> Res<u64> {
        let mut s = lock(&self.flight.state);
        while s.done.is_none() && s.written < to {
            s = self.flight.grew.wait(s).unwrap_or_else(|e| e.into_inner());
        }
        if let Some(Err(e)) = &s.done {
            return Err(e.clone().into());
        }
        Ok(s.written.min(to))
    }

    /// The bytes before `to` are stored: a fileless flight lets them go, making room for its build.
    pub(crate) fn release(&self, to: u64) {
        if let Some(s) = &self.flight.spool {
            s.release(to);
        }
    }

    /// Whether it's held in memory: its parts go up as they're built, never re-read whole.
    pub(crate) fn in_memory(&self) -> bool {
        self.file.is_none()
    }

    /// The pack's trailer (its last 20 bytes, hex), the pack `total` bytes long and built.
    fn trailer(&self, total: u64) -> Res<String> {
        if total < 20 {
            return Err("a pack shorter than its trailer".into());
        }
        let t = match (&self.file, &self.flight.spool) {
            (Some(f), _) => {
                use std::os::unix::fs::FileExt;
                let mut t = [0u8; 20];
                f.read_exact_at(&mut t, total - 20)?;
                t.to_vec()
            }
            (None, Some(s)) => lock(&s.held).tail.clone(),
            (None, None) => return Err("a flight with neither file nor spool".into()),
        };
        Ok(t.iter().map(|b| format!("{b:02x}")).collect())
    }
}

/// For a test of a part's store: `file` as a built flight's, `written` bytes long.
#[cfg(test)]
pub(crate) fn file_body(file: std::fs::File, written: u64) -> Body<'static> {
    let flight = Box::leak(Box::new(Flight {
        repo: "r".into(),
        hash: String::new(),
        r2: true,
        alone: false,
        path: PathBuf::new(),
        bytes: written,
        counted: Arc::default(),
        filling: Arc::default(),
        spool: None,
        state: Mutex::new(FlightState { started: true, written, done: Some(Ok(())), ..FlightState::default() }),
        grew: Condvar::new(),
    }));
    Body { flight, file: Some(file) }
}

/// A flight's fill, as its `prepare` goes: packs filled of those missing, and the bytes fetched.
#[derive(Default)]
pub(crate) struct Filling {
    packs: std::sync::atomic::AtomicUsize,
    of: std::sync::atomic::AtomicUsize,
    bytes: std::sync::atomic::AtomicU64,
}

impl Filling {
    /// The fill found `n` packs missing.
    pub(crate) fn of(&self, n: usize) {
        self.of.store(n, std::sync::atomic::Ordering::Relaxed);
    }

    /// One of them is filled.
    pub(crate) fn filled(&self) {
        self.packs.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    /// `n` more bytes fetched, as they arrive: one large pack's fill moves too (rev-eng, plat-git's
    /// FOLLOW_STALL_MS, which only a progress that moved resets).
    pub(crate) fn fetched(&self, n: u64) {
        self.bytes.fetch_add(n, std::sync::atomic::Ordering::Relaxed);
    }

    /// (packs filled, of, bytes).
    pub(crate) fn get(&self) -> (usize, usize, u64) {
        use std::sync::atomic::Ordering::Relaxed;
        (self.packs.load(Relaxed), self.of.load(Relaxed), self.bytes.load(Relaxed))
    }
}

std::thread_local! {
    /// The fill of the R2 flight this thread prepares, while it prepares it ([`start`]).
    static FILLING: std::cell::RefCell<Option<Arc<Filling>>> = const { std::cell::RefCell::new(None) };
}

/// Where this thread's fill says how far it is: the flight it prepares, if it prepares one.
pub(crate) fn filling() -> Option<Arc<Filling>> {
    FILLING.with(|c| c.borrow().clone())
}

/// The flight's fill, set for this thread's `prepare` (and each of its packs' fills, main.rs
/// `ensure_packs_counted`) and cleared after it, however it ends.
pub(crate) struct Preparing;

impl Preparing {
    pub(crate) fn set(filling: &Arc<Filling>) -> Preparing {
        FILLING.with(|c| *c.borrow_mut() = Some(filling.clone()));
        Preparing
    }
}

impl Drop for Preparing {
    fn drop(&mut self) {
        FILLING.with(|c| *c.borrow_mut() = None);
    }
}

/// The flight's counter, set for this thread's build and cleared after it, however it ends.
struct Counting;

impl Counting {
    fn set(counter: &Arc<std::sync::atomic::AtomicUsize>) -> Counting {
        COUNTING.with(|c| *c.borrow_mut() = Some(counter.clone()));
        Counting
    }
}

impl Drop for Counting {
    fn drop(&mut self) {
        COUNTING.with(|c| *c.borrow_mut() = None);
    }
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
    /// R2 flights: the parts stored so far, and how storing them ended.
    stored: u32,
    parts: Option<Result<Finish, String>>,
    /// A follow has opened it.
    followed: bool,
    /// Stopped before its end: its build's next write fails.
    cancelled: bool,
}

/// A flight's pack, stored whole: its length, its trailer (the pack's SHA-1, hex), and its parts in
/// R2 (0: none, the pack is small enough to go inline).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Finish {
    pub(crate) total: u64,
    pub(crate) trailer: String,
    pub(crate) parts: u32,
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

/// The bytes of the filesystem holding `p` (0 if it can't be read).
pub(crate) fn disk_bytes(p: &Path) -> u64 {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(p.as_os_str().as_bytes()) else { return 0 };
    // SAFETY: statvfs fills the zeroed struct it's given, for a NUL-terminated path.
    unsafe {
        let mut s: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &mut s) != 0 {
            return 0;
        }
        (s.f_blocks as u64).saturating_mul(s.f_frsize as u64)
    }
}

/// sha256 of `s`, as 64 lowercase hex digits.
pub(crate) fn sha256_hex(s: &str) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// What a pack request is, for the gate and the flights.
pub(crate) struct Plan {
    /// The repository.
    pub(crate) repo: String,
    /// The flight's key, for a whole clone that can share one; None: built alone (or, `r2`, a
    /// flight of its own no one else joins).
    pub(crate) key: Option<String>,
    /// Stored in R2 in parts for followers (`x-githost-follow`): every pack is a flight.
    pub(crate) r2: bool,
    pub(crate) weight: u64,
    /// The pack's estimated bytes: its packs'.
    pub(crate) bytes: u64,
    /// The longest it waits for the gate: [`WAIT_CAP`], or a reader's last choice's longer wait.
    pub(crate) cap: Duration,
    /// A fetch with haves: built alone in the fetches' lane, not behind clones.
    pub(crate) fetch: bool,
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
    /// The disk can't hold its file beside the live packs and the flights still being written (a
    /// local flight: an R2 one is built in memory instead).
    Disk,
    /// Its file couldn't be made (a local flight; an R2 one is built in memory).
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

impl Start {
    /// The flight's hash, for its answer's header; empty built alone.
    pub(crate) fn hash(&self) -> &str {
        match self {
            Start::Lead(f, _) | Start::Follow(f) => &f.hash,
            Start::Alone(..) => "",
        }
    }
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
/// alone; each waiting at most its plan's cap for the gate.
pub(crate) fn begin(plan: Plan) -> Result<Start, Busy> {
    start(plan, || Ok::<(), std::convert::Infallible>(())).map_err(|e| match e {
        Refused::Busy(b) => b,
        Refused::Prepare(never) => match never {},
    })
}

/// [`begin`], with `prepare` run before the gate: a leader's flight is known first (a follow finds
/// it and hears it's alive), then prepared, then admitted. For work a pack needs that holds no
/// memory of its own worth a permit, and that may take permits of its own: a cover's fill, whose
/// packs that come without a stored index are indexed under an index permit in the builds' lane.
/// Run after the admission, that would be a second permit taken while the first is held, in one
/// lane: a request queued between them, waiting for the first's room, holds up the second, and
/// nothing moves until the cap (rev-eng, platform-lead on plat-pack's flight-first). A failed
/// `prepare` fails the flight, as a busy gate does, and its followers hear why. A joiner runs no
/// `prepare`: the flight it joins was prepared by its leader. A joiner's wait for the admission
/// (its plan's cap, and 5 s) counts the leader's `prepare` too.
pub(crate) fn begin_after(plan: Plan, prepare: impl FnOnce() -> Res<()>) -> Res<Start> {
    start(plan, prepare).map_err(|e| match e {
        Refused::Busy(b) => b.into(),
        Refused::Prepare(e) => e,
    })
}

/// Why [`start`] admitted nothing: the gate, or the work before it.
enum Refused<E> {
    Busy(Busy),
    Prepare(E),
}

fn start<E: std::fmt::Display>(plan: Plan, prepare: impl FnOnce() -> Result<(), E>) -> Result<Start, Refused<E>> {
    let lane = if plan.fetch { fetches() } else { builds() };
    let built_alone = |why: Alone, prepare: Box<dyn FnOnce() -> Result<(), E> + '_>| {
        prepare().map_err(Refused::Prepare)?;
        lane.admit(plan.weight, plan.cap).map(|p| Start::Alone(p, why)).map_err(Refused::Busy)
    };
    let own = plan.r2 && plan.key.is_none();
    let key = match (plan.key, plan.r2) {
        (Some(k), false) => k,
        (None, false) => return built_alone(Alone::Unshared, Box::new(prepare)),
        // R2 flights are apart from local ones: a local reader tails the file, which an R2 flight
        // drops once its parts are stored.
        (Some(k), true) => format!("{k}\nr2"),
        (None, true) => format!("{}\nalone\n{}\nr2", plan.repo, crate::unique_id()),
    };
    let f = flights();
    let mut map = lock(&f.map);
    sweep(&mut map, None);
    if let Some(flight) = map.get(&key).cloned() {
        let mut s = lock(&flight.state);
        if !matches!(s.done, Some(Err(_))) && !matches!(s.parts, Some(Err(_))) && (flight.r2 || std::fs::metadata(&flight.path).is_ok()) {
            s.readers += 1;
            s.idle = None;
            drop(s);
            drop(map);
            f.joined.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            return follow(flight, plan.cap).map_err(Refused::Busy);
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
            if s.done.is_some() || fl.spool.is_some() { 0 } else { fl.bytes.saturating_sub(s.written) }
        })
        .sum();
    // An R2 flight the disk can't hold is built in memory, SPOOL of it at a time, weighed into its
    // permit: its followers read it from R2 as ever. A local one is read from its file, so it's
    // built alone, streamed in its answer with its permit held while the client reads it.
    let mut weight = plan.weight;
    let spool = if free_bytes(&dir) < plan.bytes + owed + disk_margin() {
        if !plan.r2 {
            drop(map);
            return built_alone(Alone::Disk, Box::new(prepare));
        }
        weight = weight.saturating_add(SPOOL);
        Some(Spool::default())
    } else {
        None
    };
    // At most one finished flight a repository: an older one nobody reads goes. The plan's repo, not
    // the key's first line, which for a cover's flight is its parts' prefix (`<repo>/cover-…`): find
    // matches a follow on the repo.
    let repo = plan.repo;
    sweep(&mut map, Some(&repo));
    let path = dir.join(format!("{}.pack", crate::unique_id()));
    let spool = match spool {
        Some(s) => Some(s),
        None if std::fs::File::create(&path).is_ok() => None,
        None if plan.r2 => {
            weight = weight.saturating_add(SPOOL);
            Some(Spool::default())
        }
        None => {
            drop(map);
            return built_alone(Alone::File, Box::new(prepare));
        }
    };
    let hash = sha256_hex(&key);
    let flight = Arc::new(Flight { repo, hash, r2: plan.r2, alone: own, path, bytes: plan.bytes, counted: Arc::default(), filling: Arc::default(), spool, state: Mutex::new(FlightState { readers: 1, ..FlightState::default() }), grew: Condvar::new() });
    map.insert(key.clone(), flight.clone());
    drop(map);
    f.led.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let prepared = {
        let _shown = Preparing::set(&flight.filling);
        prepare()
    };
    let admitted = match prepared {
        Ok(()) => lane.admit(weight, plan.cap).map_err(Refused::Busy),
        Err(e) => Err(Refused::Prepare(e)),
    };
    match admitted {
        Ok(p) => {
            lock(&flight.state).started = true;
            flight.grew.notify_all();
            Ok(Start::Lead(flight, p))
        }
        Err(refused) => {
            {
                let mut s = lock(&flight.state);
                s.done = Some(Err(match &refused {
                    Refused::Busy(b) => b.to_string(),
                    Refused::Prepare(e) => e.to_string(),
                }));
                s.readers -= 1;
            }
            flight.grew.notify_all();
            let mut map = lock(&f.map);
            if map.get(&key).is_some_and(|fl| Arc::ptr_eq(fl, &flight)) {
                map.remove(&key);
            }
            std::fs::remove_file(&flight.path).ok();
            Err(refused)
        }
    }
}

/// Wait for the joined flight to be admitted (its leader waits in the gate), or turned away.
fn follow(flight: Arc<Flight>, cap: Duration) -> Result<Start, Busy> {
    let t = Instant::now();
    let mut s = lock(&flight.state);
    while !s.started && s.done.is_none() {
        // The leader's own wait is capped; this one too, with room for it to answer.
        if t.elapsed() >= cap + Duration::from_secs(5) {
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
///
/// An R2 flight stays while its parts may be followed: until [`LINGER`] after its last reader, its
/// file gone or not (it goes once the parts are stored); then its parts are left to [`doomed`].
fn sweep(map: &mut HashMap<String, Arc<Flight>>, repo: Option<&str>) {
    map.retain(|key, fl| {
        let s = lock(&fl.state);
        let unread = s.readers == 0;
        let lingered = s.idle.is_some_and(|i| i.elapsed() >= LINGER);
        let drop = unread
            && if fl.r2 {
                lingered || (matches!(s.done, Some(Err(_))) && s.parts.is_some())
            } else {
                matches!(s.done, Some(Err(_)))
                    || std::fs::metadata(&fl.path).is_err()
                    || lingered
                    || (s.done.is_some() && repo.is_some_and(|r| key.split('\n').next() == Some(r)))
            };
        if drop {
            std::fs::remove_file(&fl.path).ok();
            if fl.r2 {
                lock(doomed()).push((fl.repo.clone(), fl.hash.clone(), s.stored));
            }
        }
        !drop
    });
}

/// R2 flights dropped from the registry whose parts are still stored: (repository, hash, parts).
/// The next R2 flight's part writer deletes them with its own request's egress (an engine's calls
/// carry a request's token, and a dropped flight has none of its own); what no later flight comes
/// for, R2's lifecycle rule on `flights/` takes within a day.
fn doomed() -> &'static Mutex<Vec<(String, String, u32)>> {
    static D: OnceLock<Mutex<Vec<(String, String, u32)>>> = OnceLock::new();
    D.get_or_init(Mutex::default)
}

/// Drop a repository's finished local flights no one reads (its packs were deleted or replaced, so
/// they'd never be joined again: their keys name the packs).
///
/// Never an R2 flight: its parts are its own, in R2, whatever happens to the packs it was built
/// from, and one built before its follow opens (or between two opens) reads as unread. A pack small
/// enough for part 0 is never in R2 at all, only in the follow's inline event, so dropping its
/// flight cut the clone about to follow it ("the engine no longer has this pack's build") whenever
/// a repack landed first (plat-git, git.test.ts:305). [`sweep`] drops an R2 flight once it has
/// lingered past its last reader.
pub(crate) fn forget(repo: &str) {
    let mut map = lock(&flights().map);
    map.retain(|key, fl| {
        let s = lock(&fl.state);
        let drop = !fl.r2 && s.readers == 0 && key.split('\n').next() == Some(repo);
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
                        let mut w = std::io::BufWriter::with_capacity(1 << 16, Grow { file: Some(file), flight: &flight });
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

/// Where an R2 flight's parts go: `flights/<repo>/<hash>/<n>` (and `/failed`), through the
/// gateway's egress in the engine (main.rs), in memory in tests.
pub(crate) trait Parts: Sync {
    /// Store a part → its length (a growing part's, as built).
    fn put(&self, repo: &str, hash: &str, part: Part<'_>) -> Res<u64>;
    /// Store the failed marker, its body the reason.
    fn failed(&self, repo: &str, hash: &str, reason: &str) -> Res<()>;
    /// Store the pack's end (`end`: total, trailer, parts) for a flight whose last part couldn't say
    /// it (a growing one): a follower that finds the flight only in R2, its engine's follow gone,
    /// ends on it (plat-git's long follow).
    fn end(&self, repo: &str, hash: &str, finish: &Finish) -> Res<()>;
    /// Delete parts `0..parts`, the failed marker and the end.
    fn delete(&self, repo: &str, hash: &str, parts: u32) -> Res<()>;
}

/// Part `n`: `len` bytes of the pack from `start`, read from `body`; the last carries the pack's
/// total and trailer. Growing (a fileless flight's part past PIECE): up to `len` bytes, put as
/// they're built, the build's end cutting it short; whether it's the last isn't known when it
/// starts, so it says no end (its followers hear it in the follow's `done`).
pub(crate) struct Part<'a> {
    pub(crate) n: u32,
    pub(crate) body: &'a Body<'a>,
    pub(crate) start: u64,
    pub(crate) len: u64,
    pub(crate) last: Option<&'a Finish>,
    pub(crate) growing: bool,
}

/// The first part: small, so the first pack bytes reach git once 1 MiB is built.
pub(crate) const PART0: u64 = MIB;
/// The most one request to the gateway carries (main.rs PART): a part up to it is one put; a larger
/// one is an R2 multipart upload of pieces this size, still one object, which a follower reads with
/// one get (main.rs GatewayParts). R2's pieces are 5 MiB to 5 GiB, equal but the last.
pub(crate) const PIECE: u64 = 64 * MIB;
/// R2's most pieces in one multipart upload: a part's ceiling is PIECE times this, 625 GiB.
pub(crate) const PIECES_MAX: u64 = 10_000;
/// The parts planned from the estimate; past them each doubles.
pub(crate) const PARTS_PLANNED: u32 = 32;
/// The most parts a flight has: the Worker reads each with one R2 get (program clone-via-r2.md),
/// so this, not a part's size, is what a follow's subrequests count.
pub(crate) const PARTS_MAX: u32 = 40;

/// The size of parts 1.. for a pack of about `estimate` bytes: the rest over the planned parts, 8 MiB
/// at least and no most. A flight has no size ceiling of its own: its parts grow with the pack, each
/// past PIECE a multipart object, so the Worker's counts stay fixed (program cover-flight.md, the
/// size bar). What bounds a flight is elsewhere: R2's 625 GiB a part, the follow's time (a follower's
/// wait for the build, FOLLOW_CAP_MS in flight-bounds.ts), and this engine's disk, which holds the
/// flight's file (one the disk can't hold is built in memory, SPOOL at a time, at its uploads' pace).
/// A follower reads a part only once it's stored, so a part's size is also the gap between the
/// parts it hears: about the pack over 31, a part's build at the build's rate.
pub(crate) fn part_size(estimate: u64) -> u64 {
    estimate.saturating_sub(PART0).div_ceil(u64::from(PARTS_PLANNED - 1)).max(8 * MIB)
}

/// Part `n`'s length, `size` the plan's: part 0 is PART0; past the planned parts each doubles (the
/// estimate was low). The 40th takes the rest, whatever it is.
pub(crate) fn part_len(size: u64, n: u32) -> u64 {
    match n {
        0 => PART0,
        n if n < PARTS_PLANNED => size,
        n => size.saturating_mul(1u64 << (n - PARTS_PLANNED + 1).min(16)),
    }
}

/// The plan as `x-githost-flight-plan` says it: `<part0>,<size>,<planned>`.
pub(crate) fn plan_header(size: u64) -> String {
    format!("{PART0},{size},{PARTS_PLANNED}")
}

impl Start {
    /// An R2 flight's answer is already sent (its head): lead its build into the file while a
    /// part writer stores it in R2 as it grows, or (joined) nothing more, the leader stores it.
    /// The permit goes when the build ends; the parts may still be going up.
    pub(crate) fn fly(self, parts: &dyn Parts, size: u64, build: impl FnOnce(&mut dyn Write) -> Res<()>) -> Res<()> {
        match self {
            Start::Follow(flight) => {
                let mut s = lock(&flight.state);
                s.readers -= 1;
                if s.readers == 0 {
                    s.idle = Some(Instant::now());
                }
                Ok(())
            }
            Start::Alone(..) => Err("an R2 flight is never built alone".into()),
            Start::Lead(flight, permit) => std::thread::scope(|s| {
                let _ending = Ending(&flight);
                let writer = s.spawn(|| store_parts(&flight, parts, size));
                // A flight built for one request that no follow opens in UNFOLLOWED: its head was
                // lost (a cut, then a retry that started another) and no one will read it, so its
                // build stops and gives its permit back (rev-eng on clone-follow).
                if flight.alone {
                    s.spawn(|| {
                        let t = Instant::now();
                        let mut st = lock(&flight.state);
                        while !st.followed && st.done.is_none() && t.elapsed() < UNFOLLOWED {
                            st = flight.grew.wait_timeout(st, UNFOLLOWED.saturating_sub(t.elapsed())).unwrap_or_else(|e| e.into_inner()).0;
                        }
                        if !st.followed && st.done.is_none() {
                            st.cancelled = true;
                        }
                    });
                }
                let file = match flight.spool {
                    Some(_) => Ok(None),
                    None => std::fs::OpenOptions::new().append(true).open(&flight.path).map(Some),
                };
                let built = file.map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { e.into() }).and_then(|file| {
                    let mut w = std::io::BufWriter::with_capacity(1 << 16, Grow { file, flight: &flight });
                    let _counting = Counting::set(&flight.counted);
                    build(&mut w)?;
                    w.flush()?;
                    Ok(())
                });
                // A file flight's permit goes with its build. A fileless one's stays until its parts
                // are stored: its spool still holds up to SPOOL of the pack, let go at the uploads'
                // pace, and the gate counted that as this permit's (rev-eng on /9).
                let held = if flight.spool.is_some() {
                    Some(permit)
                } else {
                    drop(permit);
                    None
                };
                // In memory, the build waits on its parts' uploads whenever SPOOL is full: how long,
                // so a slow egress shows as what it costs the build (rev-eng on /9).
                if let Some(sp) = &flight.spool {
                    let blocked = lock(&sp.held).blocked;
                    eprintln!("flight {} {}: built in memory, {} bytes; the build waited {blocked:?} on its parts' uploads", flight.repo, flight.hash, lock(&flight.state).written);
                }
                {
                    let mut st = lock(&flight.state);
                    st.done = Some(built.as_ref().map(|_| ()).map_err(ToString::to_string));
                }
                flight.grew.notify_all();
                let stored = writer.join().unwrap_or_else(|_| Err("the flight's part writer panicked".into()));
                drop(held);
                built.and(stored)
            }),
        }
    }
}

/// Store an R2 flight's parts as its file grows, each once its bytes are written (or the build has
/// ended): part 0 alone and the build ended within it, nothing is stored and the pack goes inline.
/// Then the parts of flights dropped from the registry are deleted (`doomed`). Counts as one of
/// its readers while it runs.
fn store_parts(flight: &Flight, parts: &dyn Parts, size: u64) -> Res<()> {
    let stored = (|| -> Res<Finish> {
        let body = Body { flight, file: if flight.spool.is_some() { None } else { Some(std::fs::File::open(&flight.path)?) } };
        let (mut n, mut start) = (0u32, 0u64);
        loop {
            // The last part takes the rest: it waits for the build's end. Any other waits for a byte
            // past its end, or the end: a part whose end is the pack's must be the last, with its
            // finish, never followed by an empty one (plat-pack; R2's egress refuses an empty put).
            let want = if n + 1 == PARTS_MAX { u64::MAX } else { part_len(size, n) };
            // In memory, a part past PIECE can't wait to be whole (SPOOL holds two pieces): it goes
            // up a piece at a time as it's built, and says no end.
            if body.in_memory() && want > PIECE {
                let len = parts.put(&flight.repo, &flight.hash, Part { n, body: &body, start, len: want, last: None, growing: true })?;
                body.release(start + len);
                let end = start + len;
                let written = body.wait(end.saturating_add(1))?;
                lock(&flight.state).stored = n + 1;
                flight.grew.notify_all();
                if written == end && lock(&flight.state).done.is_some() {
                    let finish = Finish { total: end, trailer: body.trailer(end)?, parts: n + 1 };
                    // Before the follow's done: a follower that finds the short last part with no
                    // end of its own then finds this one. Failed, the live follow still ends on done.
                    if let Err(e) = parts.end(&flight.repo, &flight.hash, &finish) {
                        eprintln!("flight {} {}: its end wasn't stored ({e}); a follower from R2 alone can't finish it", flight.repo, flight.hash);
                    }
                    return Ok(finish);
                }
                start = end;
                n += 1;
                continue;
            }
            let (written, done) = {
                let mut s = lock(&flight.state);
                while s.done.is_none() && s.written <= start.saturating_add(want) {
                    s = flight.grew.wait(s).unwrap_or_else(|e| e.into_inner());
                }
                (s.written, s.done.clone())
            };
            if let Some(Err(e)) = done {
                return Err(e.into());
            }
            let ended = done.is_some();
            let end = if ended { written.min(start.saturating_add(want)) } else { start + want };
            let last = ended && end == written;
            let finish = if last { Some(Finish { total: written, trailer: body.trailer(written)?, parts: n + 1 }) } else { None };
            // A pack past twice its estimate put most of itself in the doubled parts and the 40th:
            // long gaps for its followers. Said, so the estimates (RepoDomain's bytes for a cover,
            // pack_bytes for a clone) can be checked against what was built (rev-eng on /8).
            if last && flight.bytes > 0 && written > 2 * flight.bytes {
                eprintln!("flight {} {}: {written} bytes built, {:.1}x its estimate of {}; {} parts", flight.repo, flight.hash, written as f64 / flight.bytes as f64, flight.bytes, n + 1);
            }
            if last && n == 0 && written <= PART0 {
                // Small enough to go inline in the follow: nothing in R2.
                return Ok(Finish { parts: 0, ..finish.unwrap_or_else(|| unreachable!("the last part has its finish")) });
            }
            if end - start > PIECE * PIECES_MAX {
                return Err(format!("part {n} is past the {} bytes R2 holds in one object", PIECE * PIECES_MAX).into());
            }
            parts.put(&flight.repo, &flight.hash, Part { n, body: &body, start, len: end - start, last: finish.as_ref(), growing: false })?;
            body.release(end);
            lock(&flight.state).stored = n + 1;
            flight.grew.notify_all();
            if let Some(f) = finish {
                return Ok(f);
            }
            start = end;
            n += 1;
        }
    })();
    let failed = stored.as_ref().err().map(ToString::to_string);
    if let Some(reason) = &failed
        && let Err(e) = parts.failed(&flight.repo, &flight.hash, reason)
    {
        eprintln!("flight {} {}: its failed marker wasn't stored: {e}", flight.repo, flight.hash);
    }
    let inline = matches!(&stored, Ok(f) if f.parts == 0);
    {
        let mut s = lock(&flight.state);
        s.parts = Some(stored.as_ref().map(Clone::clone).map_err(ToString::to_string));
        s.readers -= 1;
        if s.readers == 0 {
            s.idle = Some(Instant::now());
        }
    }
    flight.grew.notify_all();
    // Stored, a spool's memory goes now, not when the flight lingers out: its permit is gone. An
    // inline pack (part 0, at most PART0) stays for its followers.
    if let Some(sp) = &flight.spool {
        let mut h = lock(&sp.held);
        if inline {
            h.data.shrink_to_fit();
        } else {
            h.data = std::collections::VecDeque::new();
        }
    }
    // Stored, the file has nothing left to give: inline packs are read from it, the rest from R2.
    if !inline && flight.spool.is_none() {
        std::fs::remove_file(&flight.path).ok();
    }
    let gone = std::mem::take(&mut *lock(doomed()));
    for (repo, hash, n) in gone {
        if let Err(e) = parts.delete(&repo, &hash, n) {
            eprintln!("flight {repo} {hash}: its parts weren't deleted ({e}); R2's lifecycle rule will");
        }
    }
    stored.map(|_| ())
}


/// The R2 flight `hash` of `repo`, if this process knows it.
/// Cover flights that failed before they began (busy, a failed fill), by repository and hash, with
/// why and when: a follow that waits for one (main.rs awaited_flight) hears it at once. Kept for
/// [`UNFLOWN_KEPT`], a few at most per repository a minute.
type Unflown = HashMap<(String, String), (Instant, String)>;

fn unflown() -> &'static Mutex<Unflown> {
    static U: std::sync::OnceLock<Mutex<Unflown>> = std::sync::OnceLock::new();
    U.get_or_init(Mutex::default)
}

/// How long an unflown cover's failure is kept for its followers.
const UNFLOWN_KEPT: Duration = Duration::from_secs(600);

/// A cover flight of `repo`'s, `hash`, failed before it began, because `why`.
pub(crate) fn note_unflown(repo: &str, hash: &str, why: &str) {
    let mut u = lock(unflown());
    u.retain(|_, (at, _)| at.elapsed() < UNFLOWN_KEPT);
    u.insert((repo.to_owned(), hash.to_owned()), (Instant::now(), why.to_owned()));
}

/// Why a cover flight of `repo`'s, `hash`, failed before it began, if it did lately.
pub(crate) fn unflown_why(repo: &str, hash: &str) -> Option<String> {
    lock(unflown()).get(&(repo.to_owned(), hash.to_owned())).filter(|(at, _)| at.elapsed() < UNFLOWN_KEPT).map(|(_, why)| why.clone())
}

pub(crate) fn find(repo: &str, hash: &str) -> Option<Arc<Flight>> {
    lock(&flights().map).values().find(|f| f.r2 && f.repo == repo && f.hash == hash).cloned()
}

/// How long a flight built for one request waits for its follow before it's cancelled.
#[cfg(not(test))]
const UNFOLLOWED: Duration = Duration::from_secs(30);
#[cfg(test)]
const UNFOLLOWED: Duration = Duration::from_millis(300);

/// How often a follower hears something while nothing changes.
#[cfg(not(test))]
pub(crate) const KEEPALIVE: Duration = Duration::from_secs(5);
#[cfg(test)]
pub(crate) const KEEPALIVE: Duration = Duration::from_millis(50);

/// Follow an R2 flight from part `from`: NDJSON events into `out`, each line flushed. `{"stored":n}`
/// for each part stored; every KEEPALIVE while nothing is stored, what moved, or `{}`: before the
/// admission, `{"progress":{"filling":{"packs":k,"of":n,"bytes":b}}}` (its `prepare`'s fill, packs
/// filled of those missing); `{"progress":{"admitted":true}}` once, to a follower that was there
/// before it; then `{"progress":{"counted":n,"written":b}}` (objects counted, bytes written); then
/// `{"done":true,"total","trailer","parts"}`, or `{"inline":<base64>,"total","trailer"}` for a pack
/// in part 0, or `{"failed":true,"reason"}`. A reader of the flight while it follows.
pub(crate) fn follow_events(flight: &Flight, from: u32, out: &mut dyn Write) -> Res<()> {
    {
        let mut s = lock(&flight.state);
        s.readers += 1;
        s.idle = None;
        s.followed = true;
    }
    flight.grew.notify_all();
    let followed = (|| -> Res<()> {
        let (mut next, mut said) = (from, String::new());
        // Whether this follower heard of the flight before its admission, and so hears of it.
        let mut waited = !lock(&flight.state).started;
        loop {
            let (stored, written, parts, done, started) = {
                let mut s = lock(&flight.state);
                if s.stored <= next && s.parts.is_none() && !matches!(s.done, Some(Err(_))) {
                    s = flight.grew.wait_timeout(s, KEEPALIVE).unwrap_or_else(|e| e.into_inner()).0;
                }
                (s.stored, s.written, s.parts.clone(), s.done.clone(), s.started)
            };
            let mut lines = String::new();
            while next < stored {
                lines.push_str(&format!("{{\"stored\":{next}}}\n"));
                next += 1;
            }
            let end = match (&parts, &done) {
                (Some(Ok(f)), _) if f.parts == 0 => {
                    use base64::Engine;
                    let bytes = match &flight.spool {
                        Some(sp) => {
                            let mut b = vec![0u8; f.total as usize];
                            let got = sp.read_at(&mut b, 0)?;
                            b.truncate(got);
                            b
                        }
                        None => std::fs::read(&flight.path)?,
                    };
                    Some(serde_json::json!({"inline": base64::engine::general_purpose::STANDARD.encode(&bytes[..f.total as usize]), "total": f.total, "trailer": f.trailer}))
                }
                (Some(Ok(f)), _) => Some(serde_json::json!({"done": true, "total": f.total, "trailer": f.trailer, "parts": f.parts})),
                (Some(Err(e)), _) | (None, Some(Err(e))) => Some(serde_json::json!({"failed": true, "reason": e})),
                _ => None,
            };
            // A part stored says the build was admitted.
            if started && !lines.is_empty() {
                waited = false;
            }
            if let Some(e) = end {
                lines.push_str(&format!("{e}\n"));
            } else if lines.is_empty() {
                let (packs, of, bytes) = flight.filling.get();
                let progress = if !started && of > 0 {
                    format!("{{\"progress\":{{\"filling\":{{\"packs\":{packs},\"of\":{of},\"bytes\":{bytes}}}}}}}\n")
                } else if started && waited {
                    waited = false;
                    "{\"progress\":{\"admitted\":true}}\n".to_owned()
                } else {
                    let counted = flight.counted.load(std::sync::atomic::Ordering::Relaxed);
                    format!("{{\"progress\":{{\"counted\":{counted},\"written\":{written}}}}}\n")
                };
                lines.push_str(if progress != said { &progress } else { "{}\n" });
                said = progress;
            }
            out.write_all(lines.as_bytes())?;
            out.flush()?;
            if parts.is_some() || matches!(done, Some(Err(_))) {
                return Ok(());
            }
        }
    })();
    let mut s = lock(&flight.state);
    s.readers -= 1;
    if s.readers == 0 {
        s.idle = Some(Instant::now());
    }
    followed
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

/// The flight's file (or, fileless, its spool) as it's written: each write appended, then said.
struct Grow<'a> {
    file: Option<std::fs::File>,
    flight: &'a Flight,
}

impl Write for Grow<'_> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        if lock(&self.flight.state).cancelled {
            return Err(std::io::Error::other("the flight was cancelled: no one followed it"));
        }
        let n = match (&mut self.file, &self.flight.spool) {
            (Some(f), _) => f.write(b)?,
            (None, Some(s)) => s.write(self.flight, b)?,
            (None, None) => return Err(std::io::Error::other("a flight with neither file nor spool")),
        };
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
/// one on the disk, the latest to finish. Only those whose readers went before this one's: two
/// whose last readers go at once would otherwise each drop the other, and none would stay.
fn settle(flight: &Flight) {
    let mut map = lock(&flights().map);
    if flight.r2 {
        return;
    }
    // Dropped already by another's settle: it can't drop the one that dropped it.
    if !map.values().any(|fl| std::ptr::eq(Arc::as_ptr(fl), flight)) {
        return;
    }
    let mine = lock(&flight.state).idle.unwrap_or_else(Instant::now);
    map.retain(|_, fl| {
        if std::ptr::eq(Arc::as_ptr(fl), flight) || fl.repo != flight.repo || fl.r2 {
            return true;
        }
        let s = lock(&fl.state);
        let drop = s.readers == 0 && s.done.is_some() && s.idle.is_some_and(|t| t <= mine);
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
    fn a_request_goes_in_beside_a_job_while_the_memory_holds_both() {
        // A job (a compaction repack) admitted alone past the budget doesn't hold clones out while
        // the container's memory has room for them beside it.
        let g = leak(Gate::new("t", 100, 1 << 50));
        let job = g.admit_job(150).expect("alone, past the budget");
        let a = g.admit(60, Duration::from_secs(1)).expect("beside the job");
        // Requests still share the budget among themselves: 60 + 50 is past it.
        assert!(g.admit(50, Duration::from_millis(50)).is_err());
        assert!(g.full());
        drop(a);
        // Another job doesn't go in beside one.
        assert!(g.enter(10, Duration::from_millis(50), true).is_err());
        drop(job);
        assert_eq!(g.status().held, 0);

        // The job counted at its estimate when that's more than the memory shows: a repack early in
        // its count mustn't let in a clone its growth would meet.
        let g = leak(Gate::new("t", 100, 1 << 40));
        let job = g.admit_job(1 << 40).expect("alone");
        assert!(g.admit(1, Duration::from_millis(50)).is_err());
        drop(job);

        // And the requests already in beside it count too: a second one the budget among requests
        // would take is refused once the estimates held reach the memory (rev-eng).
        let l: u64 = 1 << 40;
        let g = leak(Gate::new("t", l / 2, l));
        let job = g.admit_job(l / 2).expect("alone");
        let a = g.admit(l / 5, Duration::from_secs(1)).expect("beside the job");
        assert!(g.admit(l / 5, Duration::from_millis(50)).is_err(), "past the memory, with the first request's estimate");
        drop(a);
        drop(job);

        // Without a memory figure, nothing goes in beside a job.
        let g = leak(Gate::new("t", 100, 0));
        let _job = g.admit_job(150).expect("alone");
        assert!(g.admit(1, Duration::from_millis(50)).is_err());
    }

    #[test]
    fn a_small_merge_goes_in_beside_a_job_and_a_large_one_waits() {
        // A merge of a duplicate pack's few objects isn't held behind a whole repository's cover:
        // admitted as a request, it goes in beside the job while the memory holds both.
        let g = leak(Gate::new("t", build_weight(1), 1 << 50));
        let cover = g.admit_job(2 * build_weight(1)).expect("alone, past the budget");
        let small = g.admit_merge(171, 1).expect("beside the cover");
        assert!(!small.job);
        drop(small);
        // A merge past the bound is a job still: it doesn't go in beside another.
        let big = std::thread::spawn(move || g.admit_merge(SMALL_MERGE_BYTES + 1, 1).map(|p| p.job));
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(g.status().queued, 1, "the large merge waits");
        drop(cover);
        assert_eq!(big.join().unwrap().ok(), Some(true));
        // A small merge that doesn't fit beside the job (here, no memory figure) steps out of the
        // requests' line after WAIT_CAP and waits as a job, so a request behind it gets in.
        let g = leak(Gate::new("t", build_weight(1), 0));
        let cover = g.admit_job(2 * build_weight(1)).expect("alone");
        let merge = std::thread::spawn(move || g.admit_merge(171, 1).map(|p| p.job));
        std::thread::sleep(Duration::from_millis(100));
        let behind = std::thread::spawn(move || g.admit(1, WAIT_CAP * 2).map(|p| p.job));
        std::thread::sleep(WAIT_CAP + Duration::from_millis(500));
        assert_eq!(g.status().queued, 2, "the merge as a job, and the request");
        drop(cover);
        assert_eq!(behind.join().unwrap().ok(), Some(false), "the request went first");
        assert_eq!(merge.join().unwrap().ok(), Some(true), "then the merge, as a job");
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

    /// A fetch admitted at FETCH_WEIGHT whose count brings deep history takes the rest of its weight
    /// in the builds' lane; one its permit covers takes nothing more (rev-eng, platform-lead).
    #[test]
    fn a_fetch_that_counts_deep_history_tops_up_in_the_builds_lane() {
        let g = leak(Gate::new("t", 1 << 30, 0));
        let small = g.top_up(FETCH_WEIGHT, 1_000, Duration::ZERO).expect("covered");
        assert!(small.is_none(), "a fetch its permit covers takes nothing more");
        let objects = 1_000_000;
        let more = g.top_up(FETCH_WEIGHT, objects, Duration::ZERO).expect("admitted").expect("a top-up");
        assert_eq!(more.weight, build_weight(objects) - FETCH_WEIGHT);
        // A fetch's own weight covers what a usual one counts: no top-up below about 262,000 objects.
        assert!(g.top_up(FETCH_WEIGHT, FETCH_WEIGHT / BUILD_PER_OBJECT, Duration::ZERO).expect("covered").is_none());
        assert_eq!(g.status().held, more.weight);
        // While it's held, a second deep fetch's top-up waits its turn, then is busy.
        assert!(g.top_up(FETCH_WEIGHT, 5_000_000, Duration::from_millis(50)).is_err());
        drop(more);
        assert_eq!(g.status().held, 0);
    }

    /// A queued job never holds up a request (rev-eng, platform-lead): a request that fits passes a
    /// job waiting for room for a whole history, and the job goes only once no request waits.
    #[test]
    fn a_request_that_fits_passes_a_queued_job() {
        let g = leak(Gate::new("t", 300 * MIB, 0));
        let a = g.admit(150 * MIB, Duration::from_secs(1)).unwrap();
        let order = Arc::new(Mutex::new(Vec::new()));
        std::thread::scope(|s| {
            let o = order.clone();
            s.spawn(move || {
                let _p = g.admit_job(290 * MIB).expect("the job, in the end");
                o.lock().unwrap().push("job");
            });
            while g.status().queued < 1 {
                std::thread::sleep(Duration::from_millis(5));
            }
            assert!(!g.full(), "a queued job alone doesn't make the gate full");
            // A request that fits is admitted at once, past the job.
            let r = g.admit(100 * MIB, Duration::from_millis(100)).expect("the request passes the queued job");
            // A request that doesn't fit waits; while it does, the job doesn't go, even with room.
            let o = order.clone();
            s.spawn(move || {
                let _p = g.admit(100 * MIB, Duration::from_secs(5)).expect("the waiting request");
                o.lock().unwrap().push("request");
                std::thread::sleep(Duration::from_millis(50));
            });
            while g.status().queued < 2 {
                std::thread::sleep(Duration::from_millis(5));
            }
            assert!(g.full(), "a waiting request makes the gate full");
            drop(a);
            drop(r);
        });
        assert_eq!(*order.lock().unwrap(), ["request", "job"]);
        assert_eq!(g.status().held, 0);
    }

    #[test]
    fn identical_clones_share_one_build_and_a_dropped_reader_stops_only_itself() {
        let key = format!("flight-test-{}\npacks\nwants\n", crate::unique_id());
        let plan = || Plan { repo: "r".into(), r2: false, key: Some(key.clone()), weight: 1, bytes: 0, cap: WAIT_CAP, fetch: false };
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

    /// Parts kept in memory, as R2 would hold them.
    /// An object as kept: its bytes, and the last part's finish.
    type Object = (Vec<u8>, Option<Finish>);

    #[derive(Default)]
    struct Kept(Mutex<HashMap<String, Object>>);

    impl Parts for Kept {
        fn put(&self, repo: &str, hash: &str, part: Part<'_>) -> Res<u64> {
            let Part { n, body, start, len, last, growing } = part;
            // As the egress: a part is never empty.
            if len == 0 {
                return Err(format!("part {n} is empty").into());
            }
            // Growing, as GatewayParts: a piece at a time as it's built, each let go once taken.
            let mut b = Vec::new();
            while (b.len() as u64) < len {
                let at = start + b.len() as u64;
                let to = if growing { body.wait(at + PIECE.min(len - b.len() as u64))? } else { start + len };
                if to == at {
                    break;
                }
                let mut piece = vec![0u8; (to - at) as usize];
                let got = body.read_at(&mut piece, at)?;
                if got != piece.len() {
                    return Err(format!("part {n}: {got} of {} bytes at {at}", piece.len()).into());
                }
                b.extend(piece);
                if growing {
                    body.release(to);
                }
            }
            let stored = b.len() as u64;
            lock(&self.0).insert(format!("flights/{repo}/{hash}/{n}"), (b, last.cloned()));
            Ok(stored)
        }

        fn failed(&self, repo: &str, hash: &str, reason: &str) -> Res<()> {
            lock(&self.0).insert(format!("flights/{repo}/{hash}/failed"), (reason.as_bytes().to_vec(), None));
            Ok(())
        }

        fn end(&self, repo: &str, hash: &str, finish: &Finish) -> Res<()> {
            lock(&self.0).insert(format!("flights/{repo}/{hash}/end"), (Vec::new(), Some(finish.clone())));
            Ok(())
        }

        fn delete(&self, repo: &str, hash: &str, parts: u32) -> Res<()> {
            let mut m = lock(&self.0);
            for n in 0..parts {
                m.remove(&format!("flights/{repo}/{hash}/{n}"));
            }
            m.remove(&format!("flights/{repo}/{hash}/failed"));
            m.remove(&format!("flights/{repo}/{hash}/end"));
            Ok(())
        }
    }

    /// The follow's events, as JSON values, from part `from`.
    fn events(f: &Flight, from: u32) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        follow_events(f, from, &mut out).unwrap();
        String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    /// Full is what a reader's pre-check reads: someone waiting, or no room for the least request
    /// beside what's held. Empty, even an oversized request goes in alone.
    #[test]
    fn a_gate_is_full_when_the_least_request_would_wait() {
        let g: &'static Gate = Box::leak(Box::new(Gate::new("t", 2 * FETCH_WEIGHT, 0)));
        assert!(!g.full());
        let a = g.admit(FETCH_WEIGHT, Duration::ZERO).expect("a");
        assert!(!g.full(), "room for one more");
        let b = g.admit(FETCH_WEIGHT / 2, Duration::ZERO).expect("b");
        assert!(g.full(), "half a fetch's room left");
        drop(b);
        let big = std::thread::spawn(move || g.admit(2 * FETCH_WEIGHT, Duration::from_secs(5)).map(|p| p.waited));
        while g.status().queued == 0 {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(g.full(), "someone waits: the next would wait behind it");
        drop(a);
        big.join().expect("join").expect("admitted once a went");
    }

    /// A page's file reads free; a large blob's read holds about three times its bytes (four and
    /// a third as base64) of the builds' memory until it's answered.
    #[test]
    fn a_large_blob_read_takes_a_permit_of_about_its_size() {
        assert!(blob_permit(BLOB_FREE, true).expect("free").0.is_none());
        let p = blob_permit(10 * MIB, false).expect("room").0.expect("a permit");
        assert_eq!(p.weight, 30 * MIB);
        drop(p);
        let p = blob_permit(3 * MIB, true).expect("room").0.expect("a permit");
        assert_eq!(p.weight, 13 * MIB);
        drop(p);
    }

    /// A flight the disk can't hold is never refused for the disk (a full engine refused every
    /// clone): an R2 one is built in memory, its permit weighed SPOOL more; a local one, read from
    /// its file, is built alone and streamed. The margin is a sixteenth of the disk, at most 1 GiB.
    #[test]
    fn a_flight_the_disk_cannot_hold_is_built_in_memory_or_alone_not_refused() {
        let total = disk_bytes(&flight_dir());
        assert!(disk_margin() <= DISK_MARGIN && (total == 0 || disk_margin() <= total / 16 + 1));
        let repo = format!("r2-{}", crate::unique_id());
        let huge = u64::MAX / 4;
        for key in [Some(format!("{repo}\npacks\nwants\n")), None] {
            let start = begin(r2_plan(&repo, key, huge)).expect("led, not busy");
            let Start::Lead(flight, permit) = &start else { panic!("{start:?}") };
            assert!(flight.spool.is_some(), "in memory");
            assert_eq!(permit.weight, 1 + SPOOL, "its spool weighed in");
            // Unbuilt: failed, so it leaves nothing behind.
            start.fly(&Kept::default(), part_size(100), |_| Err("unbuilt".into())).expect_err("failed");
        }
        let local = begin(Plan { r2: false, ..r2_plan(&repo, Some(format!("{repo}\nlocal\n")), huge) }).expect("built alone, not busy");
        assert!(matches!(local, Start::Alone(_, Alone::Disk)), "{local:?}");
        assert!(room_for(10) >= 10 + disk_margin());
    }

    #[test]
    fn a_repack_forgets_no_r2_flight_a_clone_may_still_follow() {
        let repo = format!("forget-{}", crate::unique_id());
        let start = begin(r2_plan(&repo, Some(format!("{repo}\npacks\nwants\n")), 1 << 20)).unwrap();
        let hash = start.hash().to_owned();
        // A small pack, built and stored (inline: only the follow can give it) before its follow
        // opens; then a repack lands.
        start.fly(&Kept::default(), part_size(100), |w| Ok(w.write_all(&[7u8; 64])?)).unwrap();
        forget(&repo);
        assert!(find(&repo, &hash).is_some(), "forget dropped an R2 flight a clone was about to follow");
    }

    /// A fileless flight's pack: its parts as a file's would be, each past PIECE put a piece at a
    /// time as it's built, the build's end cutting the last short; the follow's end says its total
    /// and trailer (a growing part's object says none), and the spool never holds more than SPOOL.
    #[test]
    fn a_flight_in_memory_stores_its_parts_as_they_are_built() {
        let repo = format!("mem-{}", crate::unique_id());
        let kept = Kept::default();
        let start = begin(r2_plan(&repo, Some(format!("{repo}\npacks\nwants\n")), u64::MAX / 4)).unwrap();
        let flight = find(&repo, start.hash()).expect("known");
        let size = PIECE + 3 * MIB;
        // Part 0 (a put), part 1 whole (two pieces), part 2 cut short by the end (a piece and 1 MiB).
        let total = PART0 + size + PIECE + MIB;
        let byte = |i: u64| (i % 251) as u8;
        let most = std::sync::atomic::AtomicU64::new(0);
        std::thread::scope(|s| {
            let watch = s.spawn(|| {
                let sp = flight.spool.as_ref().unwrap();
                while lock(&flight.state).parts.is_none() {
                    most.fetch_max(lock(&sp.held).data.len() as u64, std::sync::atomic::Ordering::Relaxed);
                    std::thread::sleep(Duration::from_millis(1));
                }
            });
            let follower = s.spawn(|| events(&flight, 0));
            /// The parts, noting whether the permit's spool weight was still held for a part put
            /// after the build ended (rev-eng on /9: the spool outlives the build).
            struct Held<'k>(&'k Kept, &'k Flight, std::sync::atomic::AtomicBool);
            impl Parts for Held<'_> {
                fn put(&self, repo: &str, hash: &str, part: Part<'_>) -> Res<u64> {
                    let n = self.0.put(repo, hash, part)?;
                    if lock(&self.1.state).done.is_some() {
                        self.2.store(builds().status().held > SPOOL, std::sync::atomic::Ordering::Relaxed);
                    }
                    Ok(n)
                }
                fn failed(&self, repo: &str, hash: &str, reason: &str) -> Res<()> {
                    self.0.failed(repo, hash, reason)
                }
                fn end(&self, repo: &str, hash: &str, finish: &Finish) -> Res<()> {
                    self.0.end(repo, hash, finish)
                }
                fn delete(&self, repo: &str, hash: &str, parts: u32) -> Res<()> {
                    self.0.delete(repo, hash, parts)
                }
            }
            let held = Held(&kept, &flight, std::sync::atomic::AtomicBool::new(false));
            start
                .fly(&held, size, |w| {
                    let mut at = 0;
                    while at < total {
                        let chunk: Vec<u8> = (at..total.min(at + MIB)).map(byte).collect();
                        w.write_all(&chunk)?;
                        at += chunk.len() as u64;
                    }
                    Ok(())
                })
                .expect("flown");
            let ev = follower.join().unwrap();
            watch.join().unwrap();
            assert!(held.2.load(std::sync::atomic::Ordering::Relaxed), "the spool's weight held until its parts are stored");
            let end = ev.last().unwrap();
            assert_eq!(end["done"], true, "{ev:?}");
            assert_eq!((end["total"].as_u64(), end["parts"].as_u64()), (Some(total), Some(3)), "{ev:?}");
            let trailer: String = (total - 20..total).map(|i| format!("{:02x}", byte(i))).collect();
            assert_eq!(end["trailer"].as_str(), Some(trailer.as_str()));
        });
        let m = lock(&kept.0);
        let part = |n: u32| m.get(&format!("flights/{repo}/{}/{n}", flight.hash)).expect("stored");
        assert_eq!([part(0).0.len() as u64, part(1).0.len() as u64, part(2).0.len() as u64], [PART0, size, PIECE + MIB]);
        let whole: Vec<u8> = (0..3).flat_map(|n| part(n).0.clone()).collect();
        assert!(whole.iter().enumerate().all(|(i, b)| *b == byte(i as u64)), "the pack, byte for byte");
        assert!(part(2).1.is_none(), "a growing part can't say it's the last when it starts");
        let end = m.get(&format!("flights/{repo}/{}/end", flight.hash)).expect("its end, apart").1.clone().unwrap();
        assert_eq!((end.total, end.parts), (total, 3));
        assert!(most.load(std::sync::atomic::Ordering::Relaxed) <= SPOOL);
        assert_eq!(lock(&flight.spool.as_ref().unwrap().held).data.capacity(), 0, "its memory gone once stored");
        assert!(std::fs::metadata(&flight.path).is_err(), "no file, ever");
    }

    /// A spool takes what fits, waits for room while it's full, and keeps the last 20 bytes apart;
    /// bytes let go can't be read.
    #[test]
    fn a_spool_holds_at_most_its_window() {
        let repo = format!("spool-{}", crate::unique_id());
        let start = begin(r2_plan(&repo, None, u64::MAX / 4)).unwrap();
        let Start::Lead(flight, _) = &start else { panic!() };
        let sp = flight.spool.as_ref().unwrap();
        let big = vec![7u8; (SPOOL + 5) as usize];
        assert_eq!(sp.write(flight, &big).unwrap() as u64, SPOOL, "what fits");
        std::thread::scope(|s| {
            let more = s.spawn(|| sp.write(flight, b"0123456789abcdefghijklmnop").unwrap());
            std::thread::sleep(KEEPALIVE * 2);
            assert!(!more.is_finished(), "waits for room");
            sp.release(PIECE);
            assert_eq!(more.join().unwrap(), 26);
        });
        assert_eq!(lock(&sp.held).tail, b"6789abcdefghijklmnop");
        let mut b = [0u8; 4];
        assert!(sp.read_at(&mut b, 0).is_err(), "let go");
        assert_eq!(sp.read_at(&mut b, SPOOL).unwrap(), 4);
        assert_eq!(&b, b"0123");
        assert!(lock(&sp.held).blocked >= KEEPALIVE, "the wait is counted");
        start.fly(&Kept::default(), part_size(100), |_| Err("unbuilt".into())).ok();
    }

    /// A fetch with haves goes in the fetches' lane, never queued behind clones in the builds'.
    /// (No other test takes a fetch permit, so the lane's counts are this test's.)
    #[test]
    fn a_fetch_with_haves_has_a_lane_of_its_own() {
        let plan = Plan { repo: "r".into(), r2: false, key: None, weight: FETCH_WEIGHT, bytes: 0, cap: WAIT_CAP, fetch: true };
        let before = fetches().status().admitted;
        let start = begin(plan).expect("admitted");
        assert!(matches!(start, Start::Alone(_, Alone::Unshared)));
        assert_eq!(fetches().status().admitted, before + 1);
        assert_eq!(fetches().status().held, FETCH_WEIGHT);
        drop(start);
        assert_eq!(fetches().status().held, 0);
    }

    /// A fetch read by range holds its fetch permit while it builds its pack (main.rs `prebuilt`),
    /// then is admitted again, at weight 0, for its flight. Queued in turn, that second admission
    /// waited behind a fetch that was waiting for the room the first holds, and both waited out the
    /// cap: product-head's load (2026-12-17), one fetch at a time in a small container's lane, fetches
    /// of 108-120 s. Weighing nothing, it takes no one's room, so it goes in at once.
    #[test]
    fn a_permit_of_no_weight_never_waits_behind_the_queue() {
        let gate: &'static Gate = Box::leak(Box::new(Gate::new("fetches", FETCH_WEIGHT, 0)));
        let held = gate.admit(FETCH_WEIGHT, WAIT_CAP).expect("the lane's room");
        let behind = std::thread::spawn(move || gate.admit(FETCH_WEIGHT, WAIT_CAP).map(|p| p.waited));
        while gate.status().queued == 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
        let t = Instant::now();
        let again = gate.admit(0, WAIT_CAP).expect("admitted at weight 0");
        assert!(t.elapsed() < Duration::from_secs(1), "waited {:?} behind the queue", t.elapsed());
        assert_eq!(gate.status().held, FETCH_WEIGHT);
        drop(again);
        drop(held);
        let waited = behind.join().unwrap().expect("the one behind, once the room is given back");
        assert!(waited < WAIT_CAP, "{waited:?}");
    }

    /// A flight in the map is `held`, so a request joining it doesn't make room for a file that's
    /// already there (eng-load: a wave of joiners on a full disk evicted for nothing).
    #[test]
    fn a_flight_being_built_is_held() {
        let repo = format!("held-{}", crate::unique_id());
        let key = format!("{repo}\npacks\nwants\n");
        assert!(!held(&key, true));
        let lead = begin(r2_plan(&repo, Some(key.clone()), 1)).expect("leads");
        assert!(matches!(lead, Start::Lead(..)), "{lead:?}");
        assert!(held(&key, true));
        assert!(!held(&key, false), "a keyed flight and an R2 one of the same key are two");
        drop(lead);
    }

    /// A prepared flight is known before its admission, prepared with no permit held, then admitted;
    /// a failed `prepare` fails it, and a follower hears why (rev-eng, platform-lead: a cover's fill).
    #[test]
    fn a_flight_is_known_while_it_prepares_and_a_failed_prepare_fails_it() {
        let repo = format!("prep-{}", crate::unique_id());
        let key = format!("{repo}/cover-1\n");
        let hash = sha256_hex(&format!("{key}\nr2"));
        let lead = begin_after(r2_plan(&repo, Some(key.clone()), 1), || {
            let flight = find(&repo, &hash).expect("known while it prepares");
            assert!(!lock(&flight.state).started, "admitted only after prepare");
            Ok(())
        })
        .expect("led");
        assert!(matches!(lead, Start::Lead(..)), "{lead:?}");
        drop(lead);

        let repo = format!("prep-{}", crate::unique_id());
        let key = format!("{repo}/cover-2\n");
        let hash = sha256_hex(&format!("{key}\nr2"));
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let (seen, saw) = std::sync::mpsc::channel::<Arc<Flight>>();
        std::thread::scope(|s| {
            let (repo, hash) = (&repo, &hash);
            let follower = s.spawn(move || {
                let flight = saw.recv().unwrap();
                go.send(()).unwrap();
                events(&flight, 0)
            });
            let e = begin_after(r2_plan(repo, Some(key.clone()), 1), || {
                seen.send(find(repo, hash).expect("known")).unwrap();
                wait.recv().unwrap();
                Err("fill: r/p.pack is missing".into())
            })
            .expect_err("a failed prepare fails the flight");
            assert!(e.to_string().contains("r/p.pack is missing"), "{e}");
            let ev = follower.join().unwrap();
            let end = ev.last().expect("an end");
            assert_eq!(end["failed"], true, "{ev:?}");
            assert!(end["reason"].as_str().is_some_and(|r| r.contains("r/p.pack is missing")), "{ev:?}");
        });
        assert!(find(&repo, &hash).is_none(), "a failed flight leaves the map");
    }

    /// While a flight's `prepare` fills, its follower hears how far the fill is (main.rs
    /// `ensure_packs_counted` reports into `filling()`), then that it's admitted: a cold fill of
    /// minutes is progress, not a stall (plat-git's FOLLOW_STALL_MS).
    #[test]
    fn a_follower_hears_the_fill_and_the_admission() {
        let repo = format!("fill-{}", crate::unique_id());
        let key = format!("{repo}/cover-1\n");
        let hash = sha256_hex(&format!("{key}\nr2"));
        let (seen, saw) = std::sync::mpsc::channel::<Arc<Flight>>();
        assert!(filling().is_none(), "nothing prepares on this thread");
        let ev = std::thread::scope(|s| {
            let follower = s.spawn(move || events(&saw.recv().unwrap(), 0));
            let lead = begin_after(r2_plan(&repo, Some(key.clone()), 1), || {
                seen.send(find(&repo, &hash).expect("known")).unwrap();
                let f = filling().expect("a flight's prepare fills into it");
                f.of(3);
                f.fetched(10);
                f.filled();
                std::thread::sleep(KEEPALIVE * 3);
                f.fetched(20);
                std::thread::sleep(KEEPALIVE * 3);
                f.fetched(30);
                f.filled();
                f.filled();
                std::thread::sleep(KEEPALIVE * 3);
                Ok(())
            })
            .expect("led");
            assert!(filling().is_none(), "cleared after the prepare");
            std::thread::sleep(KEEPALIVE * 3);
            // Its build fails: the follower hears it, and its follow ends.
            lead.fly(&Kept::default(), part_size(100), |_| Err("stopped".into())).expect_err("failed");
            follower.join().unwrap()
        });
        let progress: Vec<&serde_json::Value> = ev.iter().filter_map(|e| e.get("progress")).collect();
        let fills: Vec<(u64, u64, u64)> = progress
            .iter()
            .filter_map(|p| p.get("filling"))
            .map(|f| (f["packs"].as_u64().unwrap(), f["of"].as_u64().unwrap(), f["bytes"].as_u64().unwrap()))
            .collect();
        // Bytes as they come, a pack's fill before it's whole too.
        assert_eq!(fills, [(1, 3, 10), (1, 3, 30), (3, 3, 60)], "{ev:?}");
        let admitted = progress.iter().position(|p| p["admitted"] == true).expect("admitted, once");
        assert_eq!(progress.iter().filter(|p| p["admitted"] == true).count(), 1, "{ev:?}");
        assert!(progress[..admitted].iter().all(|p| p.get("filling").is_some()), "the fill first: {ev:?}");
        assert!(ev.last().unwrap().get("failed").is_some(), "{ev:?}");
    }

    fn r2_plan(repo: &str, key: Option<String>, bytes: u64) -> Plan {
        Plan { repo: repo.into(), r2: true, key, weight: 1, bytes, cap: WAIT_CAP, fetch: false }
    }

    /// While its build counts and nothing is written, a follower hears how many objects it has
    /// counted (main.rs `count` adds into `counting()`); no other thread's build sees the counter.
    #[test]
    fn a_follower_hears_the_count_before_any_byte() {
        let repo = format!("r2-{}", crate::unique_id());
        let kept = Kept::default();
        let lead = begin(r2_plan(&repo, Some(format!("{repo}\npacks\nwants\n")), 100)).unwrap();
        let flight = find(&repo, lead.hash()).expect("known");
        let (release, wait) = std::sync::mpsc::channel::<()>();
        assert!(counting().is_none(), "no build on this thread");
        std::thread::scope(|s| {
            let kept = &kept;
            let built = s.spawn(move || {
                lead.fly(kept, part_size(100), |w| {
                    counting().expect("a flight's build counts into it").fetch_add(66, std::sync::atomic::Ordering::Relaxed);
                    wait.recv().ok();
                    w.write_all(&[1u8; 40])?;
                    Ok(())
                })
            });
            let follower = s.spawn(|| {
                let mut out = Vec::new();
                let mut heard = String::new();
                // The first lines, until the count is said.
                let t = Instant::now();
                while !heard.contains("\"counted\":66") && t.elapsed() < Duration::from_secs(5) {
                    struct Once<'a>(&'a mut Vec<u8>);
                    impl Write for Once<'_> {
                        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                            self.0.extend_from_slice(b);
                            Err(std::io::Error::other("enough"))
                        }
                        fn flush(&mut self) -> std::io::Result<()> {
                            Ok(())
                        }
                    }
                    follow_events(&flight, 0, &mut Once(&mut out)).ok();
                    heard = String::from_utf8_lossy(&out).into_owned();
                }
                heard
            });
            let heard = follower.join().unwrap();
            assert!(heard.contains(r#"{"progress":{"counted":66,"written":0}}"#), "{heard}");
            release.send(()).unwrap();
            built.join().unwrap().unwrap();
        });
        assert!(counting().is_none());
    }

    #[test]
    fn an_r2_flight_stores_its_parts_as_it_grows_and_followers_see_each() {
        let repo = format!("r2-{}", crate::unique_id());
        let kept = Kept::default();
        // 10 MiB and a trailer: part 0 (1 MiB), part 1 (8 MiB), part 2 the rest.
        let mut pack: Vec<u8> = (0..(10 << 20) as u32).map(|i| (i % 251) as u8).collect();
        pack.extend_from_slice(&[7u8; 20]);
        let size = part_size(pack.len() as u64);
        assert_eq!(size, 8 * MIB);
        let key = Some(format!("{repo}\npacks\nwants\n"));
        let lead = begin(r2_plan(&repo, key.clone(), pack.len() as u64)).unwrap();
        let hash = lead.hash().to_owned();
        assert_eq!(hash.len(), 64);
        let flight = find(&repo, &hash).expect("known by its hash");
        let (release, wait) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|s| {
            let (pack, kept) = (&pack, &kept);
            let built = s.spawn(move || {
                lead.fly(kept, size, |w| {
                    w.write_all(&pack[..(2 << 20)])?;
                    w.flush()?;
                    wait.recv().ok();
                    w.write_all(&pack[(2 << 20)..])?;
                    Ok(())
                })
            });
            // Part 0 is stored while the build is still writing.
            while lock(&flight.state).stored < 1 {
                std::thread::sleep(Duration::from_millis(5));
            }
            // A second clone joins: its answer is the same hash, and it does nothing more.
            let joined = begin(r2_plan(&repo, key.clone(), pack.len() as u64)).unwrap();
            assert!(matches!(joined, Start::Follow(_)));
            assert_eq!(joined.hash(), hash);
            joined.fly(kept, size, |_| unreachable!("a joiner never builds")).unwrap();
            let follower = s.spawn(|| events(&flight, 0));
            release.send(()).unwrap();
            built.join().unwrap().unwrap();
            let ev = follower.join().unwrap();
            let stored: Vec<u64> = ev.iter().filter_map(|e| e["stored"].as_u64()).collect();
            assert_eq!(stored, [0, 1, 2], "{ev:?}");
            let end = ev.last().unwrap();
            assert_eq!(end["done"], true, "{ev:?}");
            assert_eq!(end["total"], pack.len() as u64);
            assert_eq!(end["parts"], 3);
            assert_eq!(end["trailer"], "07".repeat(20));
        });
        let m = lock(&kept.0);
        let whole: Vec<u8> = (0..3).flat_map(|n| m[&format!("flights/{repo}/{hash}/{n}")].0.clone()).collect();
        assert_eq!(whole, pack);
        assert_eq!(m[&format!("flights/{repo}/{hash}/2")].1.as_ref().map(|f| f.total), Some(pack.len() as u64));
        drop(m);
        // A follower that comes later, from part 2: what's left, and the end.
        let ev = events(&flight, 2);
        assert_eq!(ev.len(), 2, "{ev:?}");
        assert_eq!(ev[0]["stored"], 2);
        // Its file went once the parts were stored.
        assert!(std::fs::metadata(&flight.path).is_err());
    }

    /// A pack whose end falls on a part's end: that part is the last, with its finish, and no empty
    /// part follows it, however long the build takes to say it's done after its last byte (plat-pack).
    #[test]
    fn a_pack_ending_on_a_parts_end_has_no_empty_part() {
        let repo = format!("r2-{}", crate::unique_id());
        let kept = Kept::default();
        let size = 8 * MIB;
        let mut pack: Vec<u8> = (0..(PART0 + size - 20) as u32).map(|i| (i % 251) as u8).collect();
        pack.extend_from_slice(&[9u8; 20]);
        let lead = begin(r2_plan(&repo, None, pack.len() as u64)).unwrap();
        let hash = lead.hash().to_owned();
        lead.fly(&kept, size, |w| {
            w.write_all(&pack)?;
            w.flush()?;
            // Every byte written, the build not yet ended: the part the bytes fill waits for it.
            std::thread::sleep(Duration::from_millis(200));
            Ok(())
        })
        .expect("stored");
        let m = lock(&kept.0);
        assert!(!m.contains_key(&format!("flights/{repo}/{hash}/failed")), "{:?}", m.get(&format!("flights/{repo}/{hash}/failed")).map(|o| String::from_utf8_lossy(&o.0).into_owned()));
        assert!(!m.contains_key(&format!("flights/{repo}/{hash}/2")));
        let last = m[&format!("flights/{repo}/{hash}/1")].1.clone().expect("part 1 is the last, with its finish");
        assert_eq!((last.parts, last.total), (2, pack.len() as u64));
    }

    #[test]
    fn a_small_r2_flight_goes_inline_and_a_failed_one_says_why() {
        use base64::Engine;
        let repo = format!("r2-{}", crate::unique_id());
        let kept = Kept::default();
        let pack: Vec<u8> = (0..5000u32).map(|i| (i % 13) as u8).collect();
        let lead = begin(r2_plan(&repo, None, 1)).unwrap();
        let flight = find(&repo, lead.hash()).unwrap();
        lead.fly(&kept, part_size(1), |w| Ok(w.write_all(&pack)?)).unwrap();
        let ev = events(&flight, 0);
        assert_eq!(ev.len(), 1, "{ev:?}");
        let inline = base64::engine::general_purpose::STANDARD.decode(ev[0]["inline"].as_str().unwrap()).unwrap();
        assert_eq!(inline, pack);
        assert!(lock(&kept.0).is_empty(), "nothing in R2");

        let lead = begin(r2_plan(&repo, None, 1)).unwrap();
        let hash = lead.hash().to_owned();
        let flight = find(&repo, &hash).unwrap();
        assert!(lead.fly(&kept, part_size(1), |_| Err("the walk failed".into())).is_err());
        let ev = events(&flight, 0);
        assert_eq!(ev, [serde_json::json!({"failed": true, "reason": "the walk failed"})]);
        assert_eq!(lock(&kept.0)[&format!("flights/{repo}/{hash}/failed")].0, b"the walk failed");
    }

    #[test]
    fn a_flight_of_its_own_that_no_one_follows_is_cancelled() {
        let repo = format!("r2-{}", crate::unique_id());
        let kept = Kept::default();
        let lead = begin(r2_plan(&repo, None, 1)).unwrap();
        let flight = find(&repo, lead.hash()).unwrap();
        // A build that would go on for ever, a chunk at a time.
        let e = lead
            .fly(&kept, part_size(1), |w| loop {
                w.write_all(&[0u8; 4096])?;
                w.flush()?;
                std::thread::sleep(Duration::from_millis(5));
            })
            .unwrap_err();
        assert!(e.to_string().contains("cancelled"), "{e}");
        assert_eq!(events(&flight, 0)[0]["failed"], true);
    }

    /// Parts are bounded in count, never in size: a pack of any size fits its 40, about a 31st each
    /// (the size bar: llvm-project at 3.9 GiB, past the 2.5 GiB that 64 MiB parts held).
    #[test]
    fn parts_are_bounded_in_count_not_size() {
        // A fetch with haves, planned from FETCH_BYTES: 8 MiB parts, past 2 GiB before its 40th.
        assert_eq!(part_size(FETCH_BYTES), 8 * MIB);
        assert!((0..PARTS_MAX - 1).map(|n| part_len(part_size(FETCH_BYTES), n)).sum::<u64>() > 2 << 30);
        let holds = |size: u64| -> u64 { (0..PARTS_PLANNED).map(|n| part_len(size, n)).sum() };
        assert_eq!(part_size(0), 8 * MIB);
        for estimate in [1300 << 20, 3900 << 20, 10u64 << 30, 100u64 << 30] {
            let s = part_size(estimate);
            assert!(holds(s) >= estimate, "{estimate}: the planned parts hold it");
            assert!(s <= estimate / 30, "{estimate}: about a 31st a part, {s}");
        }
        assert_eq!(part_size(3900 << 20), 131_883_801, "llvm-project: about 126 MiB a part");
        // An estimate too low: past the planned parts each doubles, and the 40th takes the rest.
        let s = part_size(100 << 20);
        assert_eq!(part_len(s, PARTS_PLANNED), 2 * s);
        assert_eq!(part_len(s, PARTS_MAX - 1), 256 * s);
        assert_eq!(part_len(u64::MAX / 2, PARTS_MAX - 1), u64::MAX, "saturates, never wraps");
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
