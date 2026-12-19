//! Reclaiming unreachable and duplicated objects from stored packs (ARCHITECTURE.md "Frozen-pack
//! rewrite"; program projects/code/notebooks/scale-line.md has the design).
//!
//! A repack merges only unfrozen packs and drops duplicates, never unreachable objects, so the
//! blobs of a force-pushed or deleted branch stay in whatever pack holds them. Two endpoints, each
//! one call from the Repo DO's alarm:
//!
//! - `POST /repos/<repo>/scan` `{packs, roots, reach?}` → `{packs: [{key, bytes, live, unreachable, duplicates}], reachable, missing, reach?}`:
//!   one reachability pass from the roots the Repo DO sends (repo.ts reclaimRoots), then per live
//!   pack the bytes of its entries that are reachable and that no older pack holds (`live`), and
//!   of those nothing reaches (`unreachable`); and how many of its entries an older pack holds
//!   (`duplicates`, exact: it settles the Repo DO's may-overlap mark). An entry's size is read
//!   from the index (the next entry's offset minus its own), so no object is inflated. With
//!   `reach`, the reachable set is stored in R2 under that key first (readable.rs), and named back.
//! - `POST /repos/<repo>/rewrite` `{packs, pack, roots, key, extra, wait}` → 202 while it runs,
//!   then `{key, objects, bytes, deduplicated, extras: [{key, objects, bytes}]}`: a job, collected
//!   by key. The first call starts it on a thread of its own and answers 202 unless it ends within
//!   seconds (START_WAIT; `wait`: whenever it ends, for a caller that holds its call through a job
//!   anyway). A lost connection loses nothing: the caller calls again, and that call collects the
//!   job. The job runs the same pass, then copies `pack`'s reachable entries that no older
//!   pack holds into a new pack under `key` (entries and their deltas copied as they are, no delta
//!   search; a delta whose base isn't kept is written whole, so no unreachable object survives as
//!   a base), stored in R2 and indexed as a repack's output is, and keeps its reachable set. A
//!   call after it ends answers as of the roots that call names: roots that moved since are
//!   walked only as far as the kept set, and what they reach that only `pack` holds is copied
//!   under `extra` (`collect`). So a push that lands meanwhile never throws the rewrite away.
//!   `objects: 0`: nothing of it is live, and nothing is stored. `pack` stays in this engine's
//!   cache until the forget.
//! - `POST /repos/<repo>/check` `{packs, roots}` → `{objects, roots, missing_total, complete, missing:
//!   [{id, root, is_root}]}`: a read-only connectivity check, a job (jobs.rs) an administrator starts
//!   through repo, which names each object a root reaches that no listed pack holds (`check`).
//! - `POST /repos/<repo>/forget` `{keys, packs}` → `{forgotten}`: delete this engine's copies of
//!   packs a rewrite replaced, and never fetch them again. The engine serves reads from every pack
//!   on its disk, and a read that raced the swap, still naming the old pack, may have fetched it
//!   back from R2 while R2 still holds it. The Repo DO sends this right after the swap, before any
//!   request sees the new list: each key gets a tombstone (`tombstone`), so a fill that begins
//!   after skips the key. It never waits on a fill (the Repo DO holds every request while it
//!   runs): a key whose fill lock is free is unmarked here; one being filled is left to its fill,
//!   which sees the tombstone when it ends and retires its copy (main.rs ensure_packs). A key still
//!   in `packs` (the live list) is kept, and so is a file another key's marker names. The rewrite
//!   jobs of the keys end here: their files go. `revive` (optional): keys put back (the update's
//!   guard, the Repo's putBack), whose tombstones go, so fills bring them into the cache again.
//!   `{forgotten, revived}`, `revived` every key of `revive` with no tombstone now: the Repo lists
//!   a pack put back only once its key is in it, so an engine from before this, which answers no
//!   `revived`, is never given one it would refuse to fetch.
//!
//! Scan and rewrite need every listed pack on disk (ensure_packs). Memory is the reachable id set, about
//! 40 B an object (a job keeps it on disk at 20 B an object until the forget), and the pass costs what `git rev-list --objects --all` does.

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use gix::ObjectId;
use gix::objs::{Find, Kind};
use gix_pack::data::output::count::objects::ObjectExpansion::{AsIs, TreeContents};

use crate::{Cfg, Filled, Res, count, ensure_packs, ensure_packs_counted, marker, objects_dir, odb, parse_oids, store_counts, valid_key};

#[derive(serde::Deserialize)]
struct ScanReq {
    /// Every live pack, oldest first.
    packs: Vec<String>,
    /// Object ids everything live is reachable from.
    roots: Vec<String>,
    #[serde(flatten)]
    split: Split,
    /// Key to store the reachable set under (readable.rs), sorted ids: what a read by id may be
    /// given from the packs listed now. Absent (a caller from before it): not stored.
    #[serde(default)]
    reach: Option<String>,
}

/// What a clone may be given, of a scan's or rewrite's roots and packs (program
/// design/clone-carries.md, step 2). Absent (a caller from before it): every root is visible and no
/// pack is hidden, as before.
#[derive(serde::Deserialize, Clone, Default)]
struct Split {
    /// How many of `roots`, from the first, a clone or fetch may reach (refs, pull request heads).
    /// The rest only keep what they reach (kept tips, drafts, decisions, the queue).
    #[serde(default)]
    visible: Option<usize>,
    /// Listed packs no clone or fetch is given: what only the second kind of root reaches. An entry
    /// of a pack that isn't hidden is never a duplicate of a hidden one's, since a clone has only the
    /// first.
    #[serde(default)]
    hidden: Vec<String>,
}

#[derive(serde::Deserialize)]
struct ForgetReq {
    /// Packs replaced by a rewrite, gone from R2.
    keys: Vec<String>,
    /// Every live pack: never forgotten.
    packs: Vec<String>,
    /// Packs put back (the update's guard): their tombstones lifted.
    #[serde(default)]
    revive: Vec<String>,
}

pub(crate) fn forget(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: ForgetReq = serde_json::from_slice(body)?;
    // Put back under the key a rewrite replaced: keys are never reused otherwise, so its tombstone,
    // and only that, says not to fetch it.
    let mut revived = Vec::new();
    for k in r.revive.iter().filter(|k| valid_key(k, repo) && !r.keys.contains(k)) {
        match std::fs::remove_file(tombstone(cfg, repo, k)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        revived.push(k.clone());
    }
    let name_of = |m: &std::path::Path| std::fs::read_to_string(m).ok().map(|n| n.trim().to_owned());
    let mut names = Vec::new();
    for k in r.keys.iter().filter(|k| valid_key(k, repo) && !r.packs.contains(k)) {
        let t = tombstone(cfg, repo, k);
        if let Some(d) = t.parent() {
            std::fs::create_dir_all(d)?;
        }
        // The tombstone first: a fill holding the key's lock now sees it when it ends.
        std::fs::write(&t, b"")?;
        let lock = crate::fill_lock(cfg, repo, k);
        let _g = match lock.try_lock() {
            Ok(g) => g,
            Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
            // Being filled: that fill retires its copy (ensure_packs). Never wait here.
            Err(std::sync::TryLockError::WouldBlock) => continue,
        };
        let m = marker(cfg, repo, k);
        if let Some(n) = name_of(&m)
            && crate::unmark(cfg, repo, &m, &n) {
                names.push(n);
            }
    }
    // A pack file another key's marker names stays (two keys can hold one pack's bytes).
    let held: HashSet<String> = std::fs::read_dir(cfg.data.join(repo).join("keys"))
        .map(|d| d.flatten().filter_map(|e| name_of(&e.path())).collect())
        .unwrap_or_default();
    let pack_dir = objects_dir(cfg, repo).join("pack");
    let mut forgotten = 0;
    for n in names.iter().filter(|n| !held.contains(*n)) {
        // Once no request is using the repository: one may have listed this pack.
        if pack_dir.join(format!("pack-{n}.pack")).exists() {
            crate::retire_pack(cfg, repo, n);
        }
        forgotten += 1;
    }
    drop_jobs(cfg, repo, &r.keys);
    eprintln!("forget {repo}: {forgotten} of {} replaced packs were in the cache, {} put back", r.keys.len(), revived.len());
    Ok(serde_json::json!({"forgotten": forgotten, "revived": revived}))
}

/// The tombstone of a pack key a rewrite replaced (`forget`): while it exists, no fill brings the
/// key's pack into the cache. Keys are never reused, so tombstones stay with the repository, but
/// for a pack put back (`forget`'s `revive`).
pub(crate) fn tombstone(cfg: &Cfg, repo: &str, key: &str) -> std::path::PathBuf {
    cfg.data.join(repo).join("forgotten").join(key.replace('/', "_"))
}

#[derive(serde::Deserialize, Clone)]
struct RewriteReq {
    packs: Vec<String>,
    /// The pack to rewrite: one of `packs`.
    pack: String,
    roots: Vec<String>,
    /// Key for the rewritten pack, and its job's (`job`).
    key: String,
    /// Key for a pack of what roots that moved since the rewrite reach and it dropped (`collect`):
    /// written only then.
    extra: String,
    /// Key for a pack of `pack`'s entries that only roots past `visible` reach, listed hidden:
    /// written only when there are some, and only with `visible`.
    #[serde(default)]
    kept: Option<String>,
    /// Key for a pack of what kept roots (past `visible`) that moved since the rewrite newly reach
    /// and only `pack` holds (`collect`), listed hidden as `kept` is: written only then, and only
    /// with `visible`. Without it, a collect that finds some fails rather than list them for clones.
    #[serde(default)]
    extra_kept: Option<String>,
    #[serde(flatten)]
    split: Split,
    /// Wait for the job to end, however long, rather than START_WAIT: a caller that holds its call
    /// through a job anyway (EngineDomain's job run). A lost call still loses nothing.
    #[serde(default)]
    wait: bool,
}

/// A live pack's index and its data file's length.
struct Listed {
    key: String,
    index: gix_pack::index::File,
    bytes: u64,
    hidden: bool,
}

fn listed(cfg: &Cfg, repo: &str, keys: &[String], hidden: &[String]) -> Res<Vec<Listed>> {
    let dir = objects_dir(cfg, repo).join("pack");
    keys.iter()
        .map(|k| {
            let name = std::fs::read_to_string(marker(cfg, repo, k))?;
            let name = name.trim();
            Ok(Listed {
                key: k.clone(),
                index: gix_pack::index::File::at(dir.join(format!("pack-{name}.idx")), gix::hash::Kind::Sha1)?,
                bytes: std::fs::metadata(dir.join(format!("pack-{name}.pack")))?.len(),
                hidden: hidden.contains(k),
            })
        })
        .collect()
}

/// Everything reachable from `roots`: tags peeled, commits walked to the root, each commit's
/// trees and blobs. A root that isn't stored here (a pull request whose head lives in its fork)
/// is skipped and counted; a missing object anywhere below a root fails the pass, since what it
/// would have reached can't be known.
fn reachable(db: &gix::odb::Handle, roots: &[ObjectId]) -> Res<(HashSet<ObjectId>, usize)> {
    let mut buf = Vec::new();
    let mut seen = HashSet::new();
    let (mut commits, mut trees, mut missing) = (Vec::new(), Vec::new(), 0);
    let mut started = HashSet::new();
    for root in roots {
        let mut id = *root;
        loop {
            if !started.insert(id) {
                break;
            }
            let Some(o) = db.try_find(&id, &mut buf)? else {
                if id == *root {
                    missing += 1;
                    break;
                }
                return Err(format!("missing object {id} below root {root}").into());
            };
            match o.kind {
                Kind::Tag => {
                    seen.insert(id);
                    id = o.decode()?.into_tag().ok_or("bad tag")?.target();
                }
                Kind::Commit => {
                    commits.push(id);
                    break;
                }
                Kind::Tree => {
                    trees.push(id);
                    break;
                }
                Kind::Blob => {
                    seen.insert(id);
                    break;
                }
            }
        }
    }
    let mut walked = Vec::new();
    for info in gix::traverse::commit::Simple::new(commits, db.clone()) {
        walked.push(info?.id);
    }
    // Each commit's whole tree, never what it adds to its parents': gix's tree-additions count
    // shares one seen set across commits and takes a tree its diff names (one a commit put back as
    // it was) as seen without looking inside, so the commits walked before the root left out what
    // that tree held. A tree counts as seen here only once it's been walked.
    for c in count(db, walked, TreeContents)? {
        seen.insert(c.id);
    }
    for c in count(db, trees, TreeContents)? {
        seen.insert(c.id);
    }
    Ok((seen, missing))
}

/// Pack `i`'s entries, each with its size in the pack (to the next entry, or to the trailer).
fn entries(p: &Listed) -> Vec<(ObjectId, u64)> {
    let mut e: Vec<(u64, ObjectId)> = p.index.iter().map(|e| (e.pack_offset, e.oid)).collect();
    e.sort_unstable_by_key(|x| x.0);
    let end = p.bytes.saturating_sub(20);
    (0..e.len())
        .map(|j| {
            let next = e.get(j + 1).map_or(end, |n| n.0);
            (e[j].1, next.saturating_sub(e[j].0))
        })
        .collect()
}

/// Does a pack older than `i` hold `id`, as a clone sees it: a hidden pack holds nothing for one
/// that isn't, since no clone is given it.
fn held_older(packs: &[Listed], i: usize, id: &ObjectId) -> bool {
    packs[..i].iter().any(|o| (packs[i].hidden || !o.hidden) && o.index.lookup(id).is_some())
}

/// Is entry `id` of pack `i` live: reachable, and held by no older pack?
fn live(packs: &[Listed], i: usize, id: &ObjectId, reach: &HashSet<ObjectId>) -> bool {
    reach.contains(id) && !held_older(packs, i, id)
}

/// What the roots reach (`all`), and of it what only the roots past `visible` do (`kept`): the
/// visible roots are walked first, then the rest only beyond them, so the second set costs what it
/// holds. Without `visible`, nothing is kept apart.
struct Reach {
    all: HashSet<ObjectId>,
    kept: HashSet<ObjectId>,
    missing: usize,
}

fn reach_split(db: &gix::odb::Handle, roots: &[String], visible: Option<usize>) -> Res<Reach> {
    let ids = parse_oids(roots);
    let Some(v) = visible else {
        let (all, missing) = reachable(db, &ids)?;
        return Ok(Reach { all, kept: HashSet::new(), missing });
    };
    let v = v.min(ids.len());
    let (mut all, missing) = reachable(db, &ids[..v])?;
    let kept = beyond(db, &ids[v..], &all)?;
    all.extend(kept.iter().copied());
    Ok(Reach { all, kept, missing })
}

pub(crate) fn scan(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: ScanReq = serde_json::from_slice(body)?;
    if let Some(k) = &r.reach
        && !crate::readable::valid_key(k, repo)
    {
        return Err("invalid scan request: its reach key".into());
    }
    let t = std::time::Instant::now();
    let _using = ensure_packs(cfg, repo, &r.packs)?;
    let db = odb(cfg, repo)?;
    let Reach { all: reach, kept, missing } = reach_split(&db, &r.roots, r.split.visible)?;
    // Before the counts: a scan whose set can't be stored fails, and is started again.
    if let Some(k) = &r.reach {
        crate::readable::store(cfg, repo, k, &reach)?;
    }
    let packs = listed(cfg, repo, &r.packs, &r.split.hidden)?;
    let out: Vec<serde_json::Value> = (0..packs.len())
        .map(|i| {
            let all = entries(&packs[i]);
            let live_bytes: u64 = all.iter().filter(|(id, _)| live(&packs, i, id, &reach)).map(|(_, n)| n).sum();
            // Of the live bytes, those only roots past `visible` reach: what no clone may be given.
            let hidden: u64 = all.iter().filter(|(id, _)| kept.contains(id) && live(&packs, i, id, &reach)).map(|(_, n)| n).sum();
            let unreachable: u64 = all.iter().filter(|(id, _)| !reach.contains(id)).map(|(_, n)| n).sum();
            let duplicates = all.iter().filter(|(id, _)| held_older(&packs, i, id)).count();
            serde_json::json!({"key": packs[i].key, "bytes": packs[i].bytes, "live": live_bytes, "hidden": hidden, "unreachable": unreachable, "duplicates": duplicates})
        })
        .collect();
    eprintln!("scan {repo}: {} packs, {} reachable objects ({} only kept), {missing} roots missing, in {:?}", packs.len(), reach.len(), kept.len(), t.elapsed());
    let mut v = serde_json::json!({"packs": out, "reachable": reach.len(), "missing": missing, "split": r.split.visible.is_some()});
    if let Some(k) = &r.reach {
        v["reach"] = serde_json::json!(k);
    }
    Ok(v)
}

/// A rewrite's job, kept beside its output key (`rewrites/` in the repository's data): what the
/// Repo DO collects by key, however many calls that takes and whether or not the one that started
/// it is still open. `.json` is the record, written last; `.reach` the ids reachable from its
/// roots (20 B each), which a later collect walks the moved roots against; `.error` a failure,
/// answered once.
fn job(cfg: &Cfg, repo: &str, key: &str) -> PathBuf {
    cfg.data.join(repo).join("rewrites").join(key.replace('/', "_"))
}

fn with_ext(base: &Path, ext: &str) -> PathBuf {
    base.with_extension(ext)
}

/// Write `bytes` to `path` whole or not at all: a collect that reads it never sees half.
fn write_whole(path: &Path, bytes: &[u8]) -> Res<()> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension(format!("{}.tmp", path.extension().and_then(|e| e.to_str()).unwrap_or("")));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// The jobs this process is running or collecting, by job path: a call for one answers "running"
/// (202) rather than starting or collecting it twice.
static RUNNING: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

/// Holds a job's place in RUNNING until it ends, a panic included.
struct Running(PathBuf);

impl Running {
    /// The job's place, or None when it is taken.
    fn take(base: &Path) -> Option<Running> {
        let mut r = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        r.insert(base.to_owned()).then(|| Running(base.to_owned()))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

/// A pack a collect wrote for objects of `pack` that roots which moved since the rewrite now
/// reach and its output dropped.
#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct Extra {
    key: String,
    objects: u32,
    bytes: u64,
    /// Listed hidden: what only kept roots reach (`extra_kept`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    hidden: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Record {
    /// The pack rewritten.
    pack: String,
    /// The roots `.reach` holds everything reachable from.
    roots: Vec<String>,
    /// How many of `roots`, from the first, are visible: `.apart` holds what only the rest reach.
    /// Absent (a job from before it): all of them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    visible: Option<usize>,
    objects: u32,
    bytes: u64,
    deduplicated: usize,
    extras: Vec<Extra>,
    /// The pack of what only roots past `visible` reach, when the job was asked to keep it apart
    /// (`kept`, null when there was none of it); absent when it wasn't asked. Read with
    /// `present`: serde's own reading of a null is the outer None, which lost "asked, none apart"
    /// on every collect, and the Repo DO took each such rewrite for an engine from before the split
    /// (every pack marked, every cover dropped: githost/githost, 2026-12-17).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    kept: Option<Option<Extra>>,
}

/// A field that's present, null or not: Some of what it holds. Absent is the field's default.
fn present<'de, D: serde::Deserializer<'de>, T: serde::Deserialize<'de>>(d: D) -> Result<Option<Option<T>>, D::Error> {
    <Option<T> as serde::Deserialize>::deserialize(d).map(Some)
}

/// `POST /repos/<repo>/rewrite`: None while the job runs (the call that starts it waits START_WAIT
/// for it first, or until it ends with `wait`), else its answer as of the roots this call names
/// (`collect`). A failed job's error is answered once, and the next call starts it again.
pub(crate) fn rewrite(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<Option<serde_json::Value>> {
    let r: RewriteReq = serde_json::from_slice(body)?;
    if !r.packs.contains(&r.pack) {
        return Err("invalid rewrite request: the pack isn't listed".into());
    }
    let fresh = |k: &String| valid_key(k, repo) && !r.packs.contains(k);
    if !fresh(&r.key) || !fresh(&r.extra) || r.key == r.extra {
        return Err("invalid rewrite request".into());
    }
    if let Some(k) = &r.kept
        && (!fresh(k) || *k == r.key || *k == r.extra || r.split.visible.is_none())
    {
        return Err("invalid rewrite request: its kept key".into());
    }
    if let Some(k) = &r.extra_kept
        && (!fresh(k) || *k == r.key || *k == r.extra || r.kept.as_ref() == Some(k) || r.split.visible.is_none())
    {
        return Err("invalid rewrite request: its extra_kept key".into());
    }
    let base = job(cfg, repo, &r.key);
    let Some(running) = Running::take(&base) else {
        return Ok(None);
    };
    if let Some(v) = finished(cfg, repo, &r, &base)? {
        return Ok(Some(v));
    }
    let wait = r.wait;
    let (done, ended) = std::sync::mpsc::channel();
    {
        let (cfg, repo, r, base) = (cfg.clone(), repo.to_owned(), r.clone(), base.clone());
        std::thread::spawn(move || {
            if let Err(e) = run(&cfg, &repo, &r, &base) {
                eprintln!("rewrite {repo}: {e}");
                write_whole(&with_ext(&base, "error"), e.to_string().as_bytes()).ok();
            }
            drop(running);
            done.send(()).ok();
        });
    }
    // A small rewrite is answered by the call that starts it.
    let ended = if wait { ended.recv().is_ok() } else { ended.recv_timeout(START_WAIT).is_ok() };
    if !ended {
        return Ok(None);
    }
    let Some(_running) = Running::take(&base) else {
        return Ok(None);
    };
    finished(cfg, repo, &r, &base)
}

/// How long the call that starts a rewrite waits for it before answering 202.
const START_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// A finished job's answer (`collect`), or its error once; None when it hasn't run.
fn finished(cfg: &Cfg, repo: &str, r: &RewriteReq, base: &Path) -> Res<Option<serde_json::Value>> {
    if let Ok(e) = std::fs::read_to_string(with_ext(base, "error")) {
        std::fs::remove_file(with_ext(base, "error"))?;
        return Err(e.into());
    }
    if with_ext(base, "json").exists() {
        // A job recorded before `visible` and `.apart` can't tell a kept root that's visible now
        // from one it walked as visible: asked to keep roots apart, it's run again (as `older`).
        let rec: Record = serde_json::from_slice(&std::fs::read(with_ext(base, "json"))?)?;
        if r.kept.is_some() && rec.visible.is_none() {
            std::fs::remove_file(with_ext(base, "json"))?;
            return Ok(None);
        }
        return collect(cfg, repo, r, base).map(Some);
    }
    Ok(None)
}

/// The rewrite itself: `pack`'s reachable entries that no older pack holds, copied into a pack
/// under `key`. `pack` stays in this engine's cache until the Repo DO's forget: a collect after
/// roots moved needs its objects.
fn run(cfg: &Cfg, repo: &str, r: &RewriteReq, base: &Path) -> Res<()> {
    let i = r.packs.iter().position(|k| *k == r.pack).ok_or("the pack isn't listed")?;
    let t = std::time::Instant::now();
    let mut filled = Filled::default();
    let _using = ensure_packs_counted(cfg, repo, &r.packs, &mut filled)?;
    crate::verify_filled(cfg, repo, &r.packs)?;
    let db = odb(cfg, repo)?;
    let at = std::time::Instant::now();
    let split = r.kept.as_ref().and(r.split.visible);
    let Reach { all: reach, kept, .. } = reach_split(&db, &r.roots, split)?;
    let walked = at.elapsed();
    let packs = listed(cfg, repo, &r.packs, &r.split.hidden)?;
    let all = entries(&packs[i]);
    let live_ids: Vec<ObjectId> = all.iter().filter(|(id, _)| live(&packs, i, id, &reach)).map(|(id, _)| *id).collect();
    // What only roots past `visible` reach goes into a pack of its own, listed hidden.
    let (apart, keep): (Vec<ObjectId>, Vec<ObjectId>) = live_ids.into_iter().partition(|id| kept.contains(id));
    // Reachable entries left to the older pack holding them: the copy's links may then lead to
    // objects neither it nor its cut's bottom holds, so the Repo DO drops its cut (fetch/plan.ts).
    let deduplicated = all.iter().filter(|(id, _)| reach.contains(id)).count() - keep.len() - apart.len();
    let n = keep.len();
    let kept_pack = match (&r.kept, split) {
        (Some(k), Some(_)) if !apart.is_empty() => {
            let counts = count(&db, apart.clone(), AsIs)?;
            let (o, bytes, _) = store_counts(cfg, repo, k, &db, counts)?;
            Some(Some(Extra { key: k.clone(), objects: o.index.num_objects, bytes, hidden: false }))
        }
        (Some(_), Some(_)) => Some(None),
        _ => None,
    };
    let (objects, bytes, stored) = if keep.is_empty() {
        (0, 0, None)
    } else {
        let counts = count(&db, keep, AsIs)?;
        let (o, bytes, stored) = store_counts(cfg, repo, &r.key, &db, counts)?;
        (o.index.num_objects, bytes, Some(stored))
    };
    write_ids(&with_ext(base, "reach"), &reach)?;
    // What only kept roots reach, apart: a visible root that later reaches into it walks it again,
    // so what it needs is copied where a clone is given it (`collect`).
    write_ids(&with_ext(base, "apart"), &kept)?;
    let visible = split.map(|v| v.min(r.roots.len()));
    let rec = Record { pack: r.pack.clone(), roots: r.roots.clone(), visible, objects, bytes, deduplicated, extras: Vec::new(), kept: kept_pack };
    write_whole(&with_ext(base, "json"), &serde_json::to_vec(&rec)?)?;
    eprintln!(
        "rewrite {repo}: kept {n} of {} objects ({} more apart), {} → {bytes} bytes, in {:?} ({filled}; walk {walked:?}{})",
        all.len(),
        apart.len(),
        packs[i].bytes,
        t.elapsed(),
        stored.map(|s| format!(", {s}")).unwrap_or_default()
    );
    Ok(())
}

/// A finished job's answer as of the roots this call names. Roots the rewrite didn't walk (a push
/// that landed meanwhile) are walked only as far as what it reached: anything new they reach that
/// only `pack` holds (the output dropped it as unreachable then) is copied into a pack under
/// `extra`, so the output and its extras cover every root named here, and the Repo DO swaps them
/// in rather than throwing the rewrite away. The walk and the copy grow with what the moved roots
/// reach beyond the rewrite's set, never with the repository.
fn collect(cfg: &Cfg, repo: &str, r: &RewriteReq, base: &Path) -> Res<serde_json::Value> {
    let mut rec: Record = serde_json::from_slice(&std::fs::read(with_ext(base, "json"))?)?;
    if rec.pack != r.pack {
        return Err("invalid rewrite request: another pack's job has this key".into());
    }
    // Walked as visible, and walked only as kept. A root the run walked as kept that's visible now
    // (a kept tip restored as it was) is moved as far as the visible side goes.
    let was_shown = rec.visible.unwrap_or(rec.roots.len()).min(rec.roots.len());
    let walked_shown: HashSet<&str> = rec.roots[..was_shown].iter().map(String::as_str).collect();
    let walked: HashSet<&str> = rec.roots.iter().map(String::as_str).collect();
    // The roots past `visible` only keep what they reach: what they newly reach goes apart, hidden.
    let visible = r.split.visible.map_or(r.roots.len(), |v| v.min(r.roots.len()));
    let moved_shown: Vec<String> = r.roots[..visible].iter().filter(|x| !walked_shown.contains(x.as_str())).cloned().collect();
    let moved_kept: Vec<String> = r.roots[visible..].iter().filter(|x| !walked.contains(x.as_str())).cloned().collect();
    if !moved_shown.is_empty() || !moved_kept.is_empty() {
        let t = std::time::Instant::now();
        let mut reach = read_ids(&with_ext(base, "reach"))?;
        // A job from before `.apart`: nothing was kept apart.
        let mut apart = if with_ext(base, "apart").exists() { read_ids(&with_ext(base, "apart"))? } else { HashSet::new() };
        // Exactly the listed packs, never what else this engine's cache holds (an old pick, a
        // collected pack): an object only such a pack holds is missing here, and the collect fails
        // rather than answer for it. The view lives as long as the walk and the copy.
        let view = crate::View::of(cfg, repo, &r.packs)?;
        crate::verify_filled(cfg, repo, &r.packs)?;
        let db = view.odb()?;
        // A moved root that isn't stored is skipped, as `beyond` does: a ref at a missing object is
        // a fault the check reports, and one shouldn't stall reclaim. Said here, so it's seen.
        let unstored: Vec<&String> = moved_shown.iter().chain(&moved_kept).filter(|x| ObjectId::from_hex(x.as_bytes()).map_or(true, |id| !gix::objs::Exists::exists(&db, &id))).collect();
        if !unstored.is_empty() {
            eprintln!("rewrite {repo}: {} moved roots aren't stored in the listed packs, skipped: {:?}", unstored.len(), unstored.iter().take(5).collect::<Vec<_>>());
        }
        // A visible root walks against what visible roots reached, not past it into what only kept
        // roots did: what it reaches there (a branch at a kept tip's parent) is a clone's now.
        let shown_known: HashSet<ObjectId> = reach.difference(&apart).copied().collect();
        let shown = beyond(&db, &parse_oids(&moved_shown), &shown_known)?;
        reach.extend(shown.iter().copied());
        apart.retain(|id| !shown.contains(id));
        let kept = beyond(&db, &parse_oids(&moved_kept), &reach)?;
        reach.extend(kept.iter().copied());
        apart.extend(kept.iter().copied());
        let packs = listed(cfg, repo, &r.packs, &r.split.hidden)?;
        let i = r.packs.iter().position(|k| *k == r.pack).ok_or("the pack isn't listed")?;
        // Held by another listed pack, as a clone sees it: for what a visible root reaches, a hidden
        // pack holds nothing (as `held_older`); for what only kept roots reach, any pack does.
        let elsewhere = |id: &ObjectId, by_shown: bool| {
            packs.iter().enumerate().any(|(j, p)| j != i && (!by_shown || packs[i].hidden || !p.hidden) && p.index.lookup(id).is_some())
        };
        // Only what `pack` holds is this rewrite's to copy. A visible root reaching an object only an
        // older hidden pack holds wasn't hidden by this rewrite: the scan's mark on a hidden pack a
        // visible root reaches into, and the `apart` repair pick, answer for that (githost#28).
        let lost = |set: &HashSet<ObjectId>, by_shown: bool| -> Vec<ObjectId> {
            set.iter().filter(|id| packs[i].index.lookup(id).is_some() && !elsewhere(id, by_shown)).copied().collect()
        };
        let (lost_shown, lost_kept) = (lost(&shown, true), lost(&kept, false));
        let (n, m) = (lost_shown.len(), lost_kept.len());
        if !lost_shown.is_empty() {
            let counts = count(&db, lost_shown, AsIs)?;
            let (o, bytes, _) = store_counts(cfg, repo, &r.extra, &db, counts)?;
            rec.extras.push(Extra { key: r.extra.clone(), objects: o.index.num_objects, bytes, hidden: false });
        }
        if !lost_kept.is_empty() {
            let k = r.extra_kept.as_ref().ok_or("kept roots that moved reach objects only the rewritten pack holds, and the request has no extra_kept key")?;
            let counts = count(&db, lost_kept, AsIs)?;
            let (o, bytes, _) = store_counts(cfg, repo, k, &db, counts)?;
            rec.extras.push(Extra { key: k.clone(), objects: o.index.num_objects, bytes, hidden: true });
        }
        write_ids(&with_ext(base, "reach"), &reach)?;
        write_ids(&with_ext(base, "apart"), &apart)?;
        rec.roots = r.roots.clone();
        rec.visible = Some(visible);
        write_whole(&with_ext(base, "json"), &serde_json::to_vec(&rec)?)?;
        eprintln!(
            "rewrite {repo}: {} roots moved ({} kept), reaching {} objects beyond the rewrite's ({} only from kept roots), {n} + {m} of them only in {}, in {:?}",
            moved_shown.len() + moved_kept.len(),
            moved_kept.len(),
            shown.len() + kept.len(),
            kept.len(),
            r.pack,
            t.elapsed()
        );
    }
    let mut out = serde_json::json!({"key": r.key, "objects": rec.objects, "bytes": rec.bytes, "deduplicated": rec.deduplicated, "extras": rec.extras});
    if let Some(k) = &rec.kept {
        out["kept"] = serde_json::json!(k);
    }
    Ok(out)
}

/// A set of ids, 20 bytes each, written whole.
fn write_ids(path: &Path, ids: &HashSet<ObjectId>) -> Res<()> {
    write_whole(path, &ids.iter().flat_map(|id| id.as_bytes().to_vec()).collect::<Vec<u8>>())
}

fn read_ids(path: &Path) -> Res<HashSet<ObjectId>> {
    Ok(std::fs::read(path)?.as_chunks::<20>().0.iter().map(|c| ObjectId::from_bytes_or_panic(c)).collect())
}

/// What `roots` reach that `known` doesn't: the walk stops at anything in `known` (its closure is
/// in it too). A root that isn't stored here is skipped, as `reachable` does; a missing object
/// below one fails.
fn beyond(db: &gix::odb::Handle, roots: &[ObjectId], known: &HashSet<ObjectId>) -> Res<HashSet<ObjectId>> {
    let mut buf = Vec::new();
    let mut found = HashSet::new();
    let mut todo: Vec<(ObjectId, bool)> = roots.iter().map(|r| (*r, true)).collect();
    while let Some((id, root)) = todo.pop() {
        if known.contains(&id) || found.contains(&id) {
            continue;
        }
        let Some(o) = db.try_find(&id, &mut buf)? else {
            if root {
                continue;
            }
            return Err(format!("missing object {id} reached from a moved root").into());
        };
        found.insert(id);
        match o.kind {
            Kind::Blob => {}
            Kind::Tag => todo.push((o.decode()?.into_tag().ok_or("bad tag")?.target(), false)),
            Kind::Commit => {
                let c = o.decode()?.into_commit().ok_or("bad commit")?;
                todo.push((c.tree(), false));
                todo.extend(c.parents().map(|p| (p, false)));
            }
            Kind::Tree => {
                let t = o.decode()?.into_tree().ok_or("bad tree")?;
                todo.extend(t.entries.iter().filter(|e| !e.mode.is_commit()).map(|e| (e.oid.to_owned(), false)));
            }
        }
    }
    Ok(found)
}

/// `POST /repos/<repo>/check` `{packs, roots}`: a read-only connectivity check, run as a job
/// (jobs.rs: `x-githost-job`, collected by id, reported to repo by queue). It walks every object
/// every root reaches, as `reachable` does, but never stops at a gap: each object a root reaches
/// that no listed pack holds is named with the root it hangs from, the first CHECK_MISSING of
/// them, and `missing_total` counts them all. A root that isn't stored is named too (`is_root`),
/// as is everything below it that is. So the answer says, of a repository that lost objects, which
/// ids to push back and from where. `complete` is false when more were missing than it names. It
/// writes nothing. The gateway's reclaim.rs `check`, whose own job record (`checks/<id>`) jobs.rs
/// keeps here.
pub(crate) fn check(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: CheckReq = serde_json::from_slice(body)?;
    // Exactly the listed packs, never whatever else this engine's cache holds (a pack from before a
    // rewrite, a fork's linked for mergeability): a check answers for what repo lists, the same on a
    // warm engine as a cold one.
    let all = crate::View::of(cfg, repo, &r.packs)?;
    let shown_keys: Vec<String> = r.packs.iter().filter(|k| !r.split.hidden.contains(k)).cloned().collect();
    let shown = crate::View::of(cfg, repo, &shown_keys)?;
    let t = std::time::Instant::now();
    let v = walk_missing(&all.odb()?, &shown.odb()?, &r.roots, r.split.visible)?;
    eprintln!(
        "check {repo}: {} objects, {} missing, {} set apart, in {:?}",
        v["objects"], v["missing_total"], v["set_apart_total"], t.elapsed()
    );
    Ok(v)
}

#[derive(serde::Deserialize)]
struct CheckReq {
    packs: Vec<String>,
    roots: Vec<String>,
    #[serde(flatten)]
    split: Split,
}

/// Missing objects a check names, at most, of each kind: its answer is a queue message to repo
/// (PackJobReport), at most 128 KB, and each named object is about 100 bytes of JSON. The gateway
/// named 1000, in an answer no queue carried.
const CHECK_MISSING: usize = 250;

/// Every object `roots` reach, walked without stopping at a gap, in `all` (every listed pack):
/// `{objects, roots, missing_total, complete, missing, set_apart_total, set_apart}`.
/// - `missing`: no listed pack holds it.
/// - `set_apart`: only a hidden pack holds it, and one of the first `visible` roots (what a clone
///   may reach) reaches it: a clone or a push that needs it fails, though it's stored. A root past
///   `visible` reaching what a hidden pack holds is what hidden packs are for.
///
/// The visible roots are walked first, so an object both kinds reach is judged as a visible one's.
/// Blobs are checked by header, never read. Each named object comes with the root it hangs from
/// (`is_root`: the root itself).
fn walk_missing(all: &gix::odb::Handle, shown: &gix::odb::Handle, roots: &[String], visible: Option<usize>) -> Res<serde_json::Value> {
    use gix::objs::FindHeader;
    let ids = parse_oids(roots);
    let visible = visible.map_or(ids.len(), |v| v.min(ids.len()));
    let mut seen: HashSet<ObjectId> = HashSet::new();
    let mut missing: Vec<serde_json::Value> = Vec::new();
    let mut apart: Vec<serde_json::Value> = Vec::new();
    let (mut missing_total, mut apart_total) = (0usize, 0usize);
    // The entries of the trees walked whose names a push is refused for (githost_commit's check_name), by
    // NameFault: counts alone, never a name, a path or which tree.
    let mut names = [0usize; 4];
    let mut buf = Vec::new();
    let named = |id: &ObjectId, root: usize| {
        let r = ids[root];
        serde_json::json!({"id": id.to_string(), "root": r.to_string(), "is_root": *id == r})
    };
    // Found in `all`: whether a visible root's object is where a clone is given it.
    let mut found = |id: &ObjectId, root: usize, apart: &mut Vec<serde_json::Value>| -> Res<()> {
        if root < visible && shown.try_header(id)?.is_none() {
            apart_total += 1;
            if apart.len() < CHECK_MISSING {
                apart.push(named(id, root));
            }
        }
        Ok(())
    };
    let mut gone = |id: &ObjectId, root: usize, missing: &mut Vec<serde_json::Value>| {
        missing_total += 1;
        if missing.len() < CHECK_MISSING {
            missing.push(named(id, root));
        }
    };
    // One stack per kind of root, the visible drained first.
    for part in [0..visible, visible..ids.len()] {
        let mut stack: Vec<(ObjectId, usize)> = part.map(|i| (ids[i], i)).rev().collect();
        while let Some((id, root)) = stack.pop() {
            if !seen.insert(id) {
                continue;
            }
            let Some(o) = all.try_find(&id, &mut buf)? else {
                gone(&id, root, &mut missing);
                continue;
            };
            found(&id, root, &mut apart)?;
            match o.kind {
                Kind::Commit => {
                    let c = o.decode()?.into_commit().ok_or("bad commit")?;
                    stack.push((c.tree(), root));
                    stack.extend(c.parents().map(|p| (p, root)));
                }
                Kind::Tree => {
                    let t = o.decode()?.into_tree().ok_or("bad tree")?;
                    let mut blobs = Vec::new();
                    for e in &t.entries {
                        // Counted before anything's skipped: a submodule's name is checked out too.
                        if let Some(kind) = githost_commit::commit::name_fault(e.filename, e.mode.is_link()) {
                            names[kind as usize] += 1;
                        }
                        if e.mode.is_commit() {
                            continue;
                        }
                        if e.mode.is_tree() {
                            stack.push((e.oid.to_owned(), root));
                        } else {
                            blobs.push(e.oid.to_owned());
                        }
                    }
                    for b in blobs {
                        if !seen.insert(b) {
                            continue;
                        }
                        if all.try_header(&b)?.is_none() {
                            gone(&b, root, &mut missing);
                        } else {
                            found(&b, root, &mut apart)?;
                        }
                    }
                }
                Kind::Tag => {
                    let t = o.decode()?.into_tag().ok_or("bad tag")?;
                    stack.push((t.target(), root));
                }
                Kind::Blob => {}
            }
        }
    }
    Ok(serde_json::json!({
        "objects": seen.len(),
        "roots": ids.len(),
        "missing_total": missing_total,
        "set_apart_total": apart_total,
        "complete": missing_total <= CHECK_MISSING && apart_total <= CHECK_MISSING,
        "missing": missing,
        "set_apart": apart,
        "names": {"dot_git": names[0], "linked_gitmodules": names[1], "too_long": names[2], "other": names[3]},
    }))
}

/// Remove the jobs that rewrote `keys` (forget: their packs are gone, and so is anything to collect).
fn drop_jobs(cfg: &Cfg, repo: &str, keys: &[String]) {
    let Ok(dir) = std::fs::read_dir(cfg.data.join(repo).join("rewrites")) else {
        return;
    };
    for e in dir.flatten() {
        let p = e.path();
        if p.extension().is_none_or(|x| x != "json") {
            continue;
        }
        let Some(rec) = std::fs::read(&p).ok().and_then(|b| serde_json::from_slice::<Record>(&b).ok()) else {
            continue;
        };
        if keys.contains(&rec.pack) {
            for ext in ["reach", "apart", "error", "json"] {
                std::fs::remove_file(with_ext(&p, ext)).ok();
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn a_record_keeps_asked_with_none_apart() {
        // A rewrite asked to keep roots apart that found nothing to keep apart answers `kept: null`;
        // its record, read back by every collect, must still say so, or the Repo DO takes it for an
        // engine from before the split and marks every pack in doubt.
        let rec = Record { pack: "p".into(), roots: vec![], visible: Some(0), objects: 0, bytes: 0, deduplicated: 0, extras: vec![], kept: Some(None) };
        let back: Record = serde_json::from_slice(&serde_json::to_vec(&rec).unwrap()).unwrap();
        assert_eq!(back.kept.map(|k| k.is_none()), Some(true));
        let asked_not: Record = serde_json::from_str(r#"{"pack":"p","roots":[],"objects":0,"bytes":0,"deduplicated":0,"extras":[]}"#).unwrap();
        assert!(asked_not.kept.is_none());
    }

    /// Run git in `dir` with `input` on stdin → its trimmed output.
    pub(crate) fn git(dir: &Path, args: &[&str], input: &str) -> String {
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

    /// A pack of `ids` from `src`, in the cache of `repo` under `key`.
    pub(crate) fn pack(cfg: &Cfg, repo: &str, src: &Path, key: &str, ids: &[&str]) {
        let name = git(src, &["pack-objects", "-q", "objects/pack/pack"], &format!("{}\n", ids.join("\n")));
        let dir = objects_dir(cfg, repo).join("pack");
        std::fs::create_dir_all(&dir).unwrap();
        for e in ["pack", "idx"] {
            std::fs::copy(src.join(format!("objects/pack/pack-{name}.{e}")), dir.join(format!("pack-{name}.{e}"))).unwrap();
        }
        let m = marker(cfg, repo, key);
        std::fs::create_dir_all(m.parent().unwrap()).unwrap();
        std::fs::write(m, &name).unwrap();
    }

    /// Call rewrite until its job answers (a few seconds at most for these packs).
    fn answer(cfg: &Cfg, repo: &str, body: &serde_json::Value) -> serde_json::Value {
        let body = serde_json::to_vec(body).unwrap();
        for _ in 0..400 {
            if let Some(v) = rewrite(cfg, repo, &body).unwrap() {
                return v;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        panic!("the rewrite never finished");
    }

    /// The read-only check names every object a root reaches that no listed pack holds, with the
    /// root it hangs from, past the first gap: a lost blob under a commit, and a root not stored at
    /// all. With the pack that holds the blob listed, it finds nothing but the root.
    #[test]
    fn a_check_names_each_missing_object_with_its_root() {
        let root = std::env::temp_dir().join(format!("check-job-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, _seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let kept = blob("kept\n");
        let lost = blob("lost\n");
        let tree_a = git(&src, &["mktree"], &format!("100644 blob {kept}\tkept\n100644 blob {lost}\tlost\n"));
        let a = git(&src, &["commit-tree", &tree_a, "-m", "a"], "");
        let tree_b = git(&src, &["mktree"], &format!("100644 blob {kept}\tkept\n"));
        let b = git(&src, &["commit-tree", &tree_b, "-p", &a, "-m", "b"], "");
        let (repo, k) = ("r", |n: &str| format!("r/{n}.pack"));
        // Every object but `lost`, which the history still reaches through `a`.
        pack(&cfg, repo, &src, &k("p"), &[&a, &tree_a, &kept, &b, &tree_b]);
        let gone = "1".repeat(40);
        let run = |packs: &[&str]| {
            let body = serde_json::to_vec(&serde_json::json!({"packs": packs.iter().map(|p| k(p)).collect::<Vec<_>>(), "roots": [b.clone(), gone.clone()]})).unwrap();
            check(&cfg, repo, &body).unwrap()
        };
        let out = run(&["p"]);
        assert_eq!(out["missing_total"], 2, "{out}");
        assert_eq!(out["complete"], true);
        let mut named: Vec<(String, String, bool)> = out["missing"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| (m["id"].as_str().unwrap().to_owned(), m["root"].as_str().unwrap().to_owned(), m["is_root"].as_bool().unwrap()))
            .collect();
        named.sort();
        let mut want = vec![(gone.clone(), gone.clone(), true), (lost.clone(), b.clone(), false)];
        want.sort();
        assert_eq!(named, want);

        // The blob's pack listed: only the root never stored is missing.
        pack(&cfg, repo, &src, &k("q"), &[&lost]);
        let out = run(&["p", "q"]);
        assert_eq!(out["missing_total"], 1, "{out}");
        assert_eq!(out["missing"][0]["id"], gone.as_str());
        std::fs::remove_dir_all(&root).ok();
    }

    /// A check counts the entries of the trees it walks whose names a push is now refused for, by kind,
    /// each tree once however many commits reach it, and names none of them: what's stored before the
    /// receive checked names, counted without opening anyone's files.
    #[test]
    fn a_check_counts_stored_names_a_push_is_refused_for_by_kind() {
        let root = std::env::temp_dir().join(format!("check-names-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, _seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = git(&src, &["hash-object", "-w", "--stdin"], "x\n");
        let sub = git(&src, &["mktree"], &format!("100644 blob {blob}\tconfig\n"));
        // A folder whose own tree holds a `.GIT`: reached from both commits, counted once.
        let nested = git(&src, &["mktree"], &format!("040000 tree {sub}\t.GIT\n100644 blob {blob}\tREADME\n"));
        let long = "x".repeat(256);
        let tree_a = git(
            &src,
            &["mktree"],
            &format!("040000 tree {sub}\tgit~1\n040000 tree {nested}\tdocs\n120000 blob {blob}\t.gitmodules\n100644 blob {blob}\t{long}\n100644 blob {blob}\taux\n"),
        );
        let a = git(&src, &["commit-tree", &tree_a, "-m", "a"], "");
        let tree_b = git(&src, &["mktree"], &format!("040000 tree {nested}\tdocs\n100644 blob {blob}\tREADME\n"));
        let b = git(&src, &["commit-tree", &tree_b, "-p", &a, "-m", "b"], "");
        let (repo, key) = ("r", "r/p.pack");
        pack(&cfg, repo, &src, key, &[&a, &tree_a, &b, &tree_b, &nested, &sub, &blob]);
        let body = serde_json::to_vec(&serde_json::json!({"packs": [key], "roots": [b.clone()]})).unwrap();
        let out = check(&cfg, repo, &body).unwrap();
        assert_eq!(out["missing_total"], 0, "{out}");
        assert_eq!(out["names"], serde_json::json!({"dot_git": 2, "linked_gitmodules": 1, "too_long": 1, "other": 0}), "{out}");
        assert!(!out.to_string().contains(".GIT") && !out.to_string().contains(&long[..40]), "never a name: {out}");

        // A plain repository counts nothing.
        let clean = git(&src, &["mktree"], &format!("100644 blob {blob}\tREADME\n040000 tree {sub}\t.github\n"));
        let c = git(&src, &["commit-tree", &clean, "-m", "c"], "");
        pack(&cfg, "s", &src, "s/p.pack", &[&c, &clean, &sub, &blob]);
        let body = serde_json::to_vec(&serde_json::json!({"packs": ["s/p.pack"], "roots": [c]})).unwrap();
        let out = check(&cfg, "s", &body).unwrap();
        assert_eq!(out["names"], serde_json::json!({"dot_git": 0, "linked_gitmodules": 0, "too_long": 0, "other": 0}), "{out}");
        std::fs::remove_dir_all(&root).ok();
    }

    /// r59's shape: an object only a hidden pack holds, reached from a visible root, is set apart (a
    /// clone and a push fail on it, though it's stored); reached only from a kept root, it's where it
    /// belongs. And an object in a pack this engine has cached but repo doesn't list (one from before
    /// a rewrite) is missing: the check walks the listed packs alone, so a warm engine and a cold one
    /// answer alike.
    #[test]
    fn a_check_tells_what_a_hidden_pack_alone_holds_from_what_no_listed_pack_holds() {
        let root = std::env::temp_dir().join(format!("check-apart-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, _seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let (keep, old) = (blob(""), blob("old\n"));
        let tree_main = git(&src, &["mktree"], &format!("100644 blob {keep}\t.keep\n"));
        let main = git(&src, &["commit-tree", &tree_main, "-m", "main"], "");
        let tree_kept = git(&src, &["mktree"], &format!("100644 blob {keep}\t.keep\n100644 blob {old}\told\n"));
        let kept = git(&src, &["commit-tree", &tree_kept, "-m", "kept"], "");
        let (repo, k) = ("r", |n: &str| format!("r/{n}.pack"));
        // Visible: main's commit and tree. Hidden: the kept tip's history and the empty blob, which
        // main's tree also holds.
        pack(&cfg, repo, &src, &k("shown"), &[&main, &tree_main]);
        pack(&cfg, repo, &src, &k("hidden"), &[&kept, &tree_kept, &keep, &old]);
        let run = |packs: &[&str], hidden: &[&str]| {
            let body = serde_json::json!({
                "packs": packs.iter().map(|p| k(p)).collect::<Vec<_>>(),
                "roots": [main.clone(), kept.clone()],
                "visible": 1,
                "hidden": hidden.iter().map(|p| k(p)).collect::<Vec<_>>(),
            });
            check(&cfg, repo, &serde_json::to_vec(&body).unwrap()).unwrap()
        };
        let out = run(&["shown", "hidden"], &["hidden"]);
        assert_eq!(out["missing_total"], 0, "{out}");
        assert_eq!(out["set_apart_total"], 1, "{out}");
        assert_eq!(out["set_apart"][0]["id"], keep.as_str());
        assert_eq!(out["set_apart"][0]["root"], main.as_str());

        // The same packs, none hidden: nothing to say.
        let out = run(&["shown", "hidden"], &[]);
        assert_eq!((out["missing_total"].as_u64(), out["set_apart_total"].as_u64()), (Some(0), Some(0)), "{out}");

        // The hidden pack cached here but not listed: what only it held is missing, not found in it.
        let out = run(&["shown"], &[]);
        assert_eq!(out["missing_total"], 2, "the kept tip and the empty blob: {out}");
        let ids: HashSet<String> = out["missing"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect();
        assert!(ids.contains(&keep) && ids.contains(&kept), "{out}");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A deleted branch's commits stay for the restore window, kept by its kept tip, but no clone
    /// may be given them. The scan says how much of a pack only such roots reach; the rewrite puts
    /// that in a pack of its own, to be listed hidden, and the rest in the output. Then a newer pack
    /// holding an object the hidden one also holds is no duplicate (a clone has only the first),
    /// while the hidden pack's copy of something a visible pack holds is one.
    #[test]
    fn a_rewrite_keeps_what_only_kept_roots_reach_apart() {
        let root = std::env::temp_dir().join(format!("rewrite-split-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, _seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let shared = blob("shared\n");
        let tree_a = git(&src, &["mktree"], &format!("100644 blob {shared}\tshared\n"));
        let a = git(&src, &["commit-tree", &tree_a, "-m", "a"], "");
        let secret = blob("secret\n");
        let tree_b = git(&src, &["mktree"], &format!("100644 blob {shared}\tshared\n100644 blob {secret}\tsecret\n"));
        let b = git(&src, &["commit-tree", &tree_b, "-p", &a, "-m", "b"], "");
        let gone = blob("gone\n");
        let (repo, k) = ("r", |n: &str| format!("r/{n}.pack"));
        pack(&cfg, repo, &src, &k("old"), &[&a, &tree_a, &shared, &b, &tree_b, &secret, &gone]);
        // `a` a branch's, `b` only a kept tip's.
        let roots = serde_json::json!([a, b]);
        let scan_of = |packs: &[&str], hidden: &[&str]| {
            let body = serde_json::json!({"packs": packs.iter().map(|p| k(p)).collect::<Vec<_>>(), "roots": roots, "visible": 1, "hidden": hidden.iter().map(|p| k(p)).collect::<Vec<_>>()});
            scan(&cfg, repo, &serde_json::to_vec(&body).unwrap()).unwrap()
        };
        let s = scan_of(&["old"], &[]);
        let p = &s["packs"][0];
        assert!(p["hidden"].as_u64().unwrap() > 0 && p["unreachable"].as_u64().unwrap() > 0, "{s}");
        assert!(p["live"].as_u64().unwrap() > p["hidden"].as_u64().unwrap(), "{s}");

        let req = serde_json::json!({"packs": [k("old")], "pack": k("old"), "roots": roots, "key": k("out"), "extra": k("x"), "kept": k("kept"), "visible": 1});
        let out = answer(&cfg, repo, &req);
        assert_eq!(out["objects"].as_u64(), Some(3), "a, its tree and the shared blob: {out}");
        assert_eq!(out["kept"]["key"], serde_json::json!(k("kept")), "{out}");
        assert_eq!(out["kept"]["objects"].as_u64(), Some(3), "b, its tree and the secret: {out}");
        let idx = |key: &str| {
            let name = std::fs::read_to_string(marker(&cfg, repo, key)).unwrap();
            gix_pack::index::File::at(objects_dir(&cfg, repo).join(format!("pack/pack-{}.idx", name.trim())), gix::hash::Kind::Sha1).unwrap()
        };
        let has = |key: &str, id: &str| idx(key).lookup(ObjectId::from_hex(id.as_bytes()).unwrap()).is_some();
        for id in [&a, &tree_a, &shared] {
            assert!(has(&k("out"), id) && !has(&k("kept"), id), "{id} only in the output");
        }
        for id in [&b, &tree_b, &secret] {
            assert!(has(&k("kept"), id) && !has(&k("out"), id), "{id} only in the kept pack");
        }
        assert!(!has(&k("out"), &gone) && !has(&k("kept"), &gone), "nothing reaches it");

        // After the swap: the output, then the kept pack, hidden. Nothing of the first is hidden, and
        // all the second holds is.
        let s = scan_of(&["out", "kept"], &["kept"]);
        assert_eq!(s["packs"][0]["hidden"], 0, "{s}");
        assert_eq!(s["packs"][1]["hidden"], s["packs"][1]["live"], "{s}");
        // A push brings the secret back on a branch: its pack holds it again. That's no duplicate of
        // the hidden pack's, which no clone is given, so a clone of the visible packs is whole.
        let tree_c = git(&src, &["mktree"], &format!("100644 blob {secret}\tsecret\n"));
        let c = git(&src, &["commit-tree", &tree_c, "-p", &a, "-m", "c"], "");
        pack(&cfg, repo, &src, &k("push"), &[&c, &tree_c, &secret]);
        let body = serde_json::json!({"packs": [k("out"), k("kept"), k("push")], "roots": [a, c, b], "visible": 2, "hidden": [k("kept")]});
        let s = scan(&cfg, repo, &serde_json::to_vec(&body).unwrap()).unwrap();
        assert_eq!(s["packs"][2]["duplicates"], 0, "{s}");
        assert!(s["packs"][1]["hidden"].as_u64().unwrap() < s["packs"][1]["live"].as_u64().unwrap(), "the hidden pack holds a visible object now: {s}");

        // A caller from before the split: no `visible`, so nothing is kept apart.
        let old = serde_json::json!({"packs": [k("old")], "pack": k("old"), "roots": [a, b], "key": k("whole"), "extra": k("y")});
        let out = answer(&cfg, repo, &old);
        assert_eq!((out["objects"].as_u64(), out.get("kept")), (Some(6), None), "{out}");
        std::fs::remove_dir_all(root).ok();
    }

    /// A scan stores its reachable set; a read by id is then given what it holds, or what a fresh
    /// pack does, and anything else is answered as never pushed (readable.rs).
    #[test]
    fn a_read_by_id_is_given_what_the_scan_reached_or_a_fresh_pack_holds() {
        let root = std::env::temp_dir().join(format!("scan-reach-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let kept = blob("kept\n");
        let tree_a = git(&src, &["mktree"], &format!("100644 blob {kept}\tkept\n"));
        let a = git(&src, &["commit-tree", &tree_a, "-m", "a"], "");
        let other = blob("other\n");
        let tree_b = git(&src, &["mktree"], &format!("100644 blob {other}\tother\n"));
        let b = git(&src, &["commit-tree", &tree_b, "-p", &a, "-m", "b"], "");
        let (repo, k) = ("r", |n: &str| format!("r/{n}.pack"));
        pack(&cfg, repo, &src, &k("old"), &[&a, &tree_a, &kept, &b, &tree_b, &other]);
        let set = "r/1-s.reach".to_owned();
        let body = serde_json::json!({"packs": [k("old")], "roots": [a], "reach": set});
        let s = scan(&cfg, repo, &serde_json::to_vec(&body).unwrap()).unwrap();
        assert_eq!(s["reach"], serde_json::json!(set), "{s}");
        let put = seen.lock().unwrap().iter().find(|(m, p, _)| m == "PUT" && p.ends_with(&set)).map(|c| c.2.clone()).expect("the set went to R2");
        assert_eq!(put.len(), 3 * 20, "a, its tree and its blob, 20 bytes each");
        assert!(put.as_chunks::<20>().0.is_sorted(), "sorted, for the binary search");

        let read = |oid: &str, readable: serde_json::Value| {
            let body = serde_json::json!({"repo": repo, "packs": [k("old")], "oid": oid, "readable": readable});
            match crate::code::handle(&cfg, "commit", &serde_json::to_vec(&body).unwrap(), None) {
                crate::api::Out::Json(status, v) => (status, v["error"].as_str().unwrap_or("").to_owned()),
                _ => (0, String::new()),
            }
        };
        assert_eq!(read(&a, serde_json::json!({"reach": set, "ids": [a]})).0, 200, "what the scan reached");
        let (status, error) = read(&b, serde_json::json!({"reach": set, "ids": [b]}));
        assert_eq!((status, error), (404, crate::readable::absent(&b)), "what it didn't, as never pushed");
        assert_eq!(read(&b, serde_json::json!({"reach": set, "fresh": [k("old")], "ids": [b]})).0, 200, "held by a fresh pack");
        assert_eq!(read(&b, serde_json::json!({"fresh": [k("old")], "ids": [b]})).0, 200, "before any scan, the packs it counts");
        assert_eq!(read(&b, serde_json::json!({"ids": [b]})).0, 404, "before any scan, nothing else");
        assert_eq!(read(&b, serde_json::json!({"reach": set, "ids": []})).0, 200, "only the ids named are checked");
        let elsewhere = read(&a, serde_json::json!({"reach": "q/1-s.reach", "ids": [a]}));
        assert_eq!(elsewhere.0, 500, "another repository's set: {}", elsewhere.1);
        for bad in [k("old"), "q/1-s.reach".to_owned(), "r/1-s.removed".to_owned()] {
            let body = serde_json::json!({"packs": [k("old")], "roots": [a], "reach": bad});
            assert!(scan(&cfg, repo, &serde_json::to_vec(&body).unwrap()).is_err(), "{bad}");
        }
        std::fs::remove_dir_all(root).ok();
    }

    /// The dogfood threw away four rewrites in five (843 MB each, minutes of work) because a push
    /// had moved a root while each ran, and ran the same one again. Here the job is collected by
    /// key whatever happened to the call that started it, and roots that moved since are walked
    /// only beyond what it reached: a branch pushed back that reaches objects the copy dropped
    /// gets them in one small extra pack, and a push of new work costs no copy at all.
    #[test]
    fn a_rewrite_is_collected_by_key_and_roots_that_moved_meanwhile_are_covered_not_refused() {
        let root = std::env::temp_dir().join(format!("rewrite-job-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let kept = blob("kept\n");
        let tree_a = git(&src, &["mktree"], &format!("100644 blob {kept}\tkept\n"));
        let a = git(&src, &["commit-tree", &tree_a, "-m", "a"], "");
        // A branch deleted before the rewrite: only the old pack holds its objects.
        let secret = blob("secret\n");
        let tree_b = git(&src, &["mktree"], &format!("100644 blob {kept}\tkept\n100644 blob {secret}\tsecret\n"));
        let b = git(&src, &["commit-tree", &tree_b, "-p", &a, "-m", "b"], "");
        let (repo, k) = ("r", |n: &str| format!("r/{n}.pack"));
        pack(&cfg, repo, &src, &k("old"), &[&a, &tree_a, &kept, &b, &tree_b, &secret]);
        let req = |roots: &[&str], packs: &[&str], extra: &str| {
            serde_json::json!({"packs": packs.iter().map(|p| k(p)).collect::<Vec<_>>(), "pack": k("old"), "roots": roots, "key": k("out"), "extra": k(extra)})
        };

        // A call while the job runs (here: holds its place) starts nothing and answers running.
        let base = job(&cfg, repo, &k("out"));
        let held = Running::take(&base).unwrap();
        assert!(rewrite(&cfg, repo, &serde_json::to_vec(&req(&[&a], &["old"], "x1")).unwrap()).unwrap().is_none());
        assert!(!with_ext(&base, "json").exists(), "nothing started");
        drop(held);

        // The first call starts the job and returns at once; a later one collects it by key.
        let first = serde_json::to_vec(&req(&[&a], &["old"], "x1")).unwrap();
        let started = std::time::Instant::now();
        let out = rewrite(&cfg, repo, &first).unwrap().expect("a small rewrite is answered by the call that starts it");
        assert!(started.elapsed() < START_WAIT, "and that call returned as the job ended");
        assert_eq!(out, answer(&cfg, repo, &req(&[&a], &["old"], "x1")), "a later call collects the same by key");
        assert_eq!((out["objects"].as_u64(), out["extras"].as_array().map(Vec::len)), (Some(3), Some(0)), "{out}");
        let puts = || seen.lock().unwrap().iter().filter(|c| c.0 == "PUT" || c.0 == "POST").count();
        let stored = puts();
        assert!(stored > 0, "the output went to R2");
        assert!(objects_dir(&cfg, repo).join("pack").read_dir().unwrap().count() >= 4, "the old pack stays in the cache until the forget");

        // A push of new work lands meanwhile (its own pack, listed): covered, nothing copied.
        let new = blob("new\n");
        let tree_c = git(&src, &["mktree"], &format!("100644 blob {kept}\tkept\n100644 blob {new}\tnew\n"));
        let c = git(&src, &["commit-tree", &tree_c, "-p", &a, "-m", "c"], "");
        pack(&cfg, repo, &src, &k("pushed"), &[&c, &tree_c, &new]);
        let out = answer(&cfg, repo, &req(&[&a, &c], &["old", "pushed"], "x2"));
        assert_eq!(out["extras"].as_array().map(Vec::len), Some(0), "{out}");
        assert_eq!(puts(), stored, "nothing uploaded");

        // The deleted branch is pushed back: what it reaches that only the old pack held is copied.
        let out = answer(&cfg, repo, &req(&[&a, &b, &c], &["old", "pushed"], "x3"));
        assert_eq!(out["objects"].as_u64(), Some(3), "the output is the same: never thrown away");
        assert_eq!(out["extras"], serde_json::json!([{"key": k("x3"), "objects": 3, "bytes": out["extras"][0]["bytes"]}]), "b, its tree and the secret");
        let extra_name = std::fs::read_to_string(marker(&cfg, repo, &k("x3"))).unwrap();
        let idx = gix_pack::index::File::at(objects_dir(&cfg, repo).join(format!("pack/pack-{}.idx", extra_name.trim())), gix::hash::Kind::Sha1).unwrap();
        for id in [&b, &tree_b, &secret] {
            assert!(idx.lookup(ObjectId::from_hex(id.as_bytes()).unwrap()).is_some(), "{id} in the extra pack");
        }
        // Asked again with the same roots: the same answer, nothing walked or copied.
        let uploads = puts();
        let again = answer(&cfg, repo, &req(&[&a, &b, &c], &["old", "pushed"], "x4"));
        assert_eq!((again["extras"].as_array().map(Vec::len), puts()), (Some(1), uploads));

        // A caller that holds its call through the job (`wait`) gets the answer from the call that starts it.
        let held = serde_json::json!({"packs": [k("old"), k("pushed")], "pack": k("old"), "roots": [&a], "key": k("held"), "extra": k("x5"), "wait": true});
        let out = rewrite(&cfg, repo, &serde_json::to_vec(&held).unwrap()).unwrap().expect("answered when it ended");
        assert_eq!(out["key"], serde_json::json!(k("held")));

        // The forget of the old pack ends the job.
        let f = serde_json::json!({"keys": [k("old")], "packs": [k("out"), k("pushed"), k("x3")]});
        forget(&cfg, repo, &serde_json::to_vec(&f).unwrap()).unwrap();
        assert!(!with_ext(&base, "json").exists() && !with_ext(&base, "reach").exists(), "the job's files go with its pack");
        std::fs::remove_dir_all(root).ok();
    }

    /// r105, 2026-12-17: a rewrite's pack forgotten here before a push began, by a list made before
    /// the Repo DO's swap. Opened for that push (open_listed), it's left out rather than failing
    /// the push, and never read from R2; opened for anything else, it fails as before.
    #[test]
    fn a_listed_pack_forgotten_before_the_request_is_left_out_not_read() {
        let root = std::env::temp_dir().join(format!("forgotten-listed-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let (one, two) = (blob("one\n"), blob("two\n"));
        let (repo, k) = ("r", |n: &str| format!("r/{n}.pack"));
        pack(&cfg, repo, &src, &k("old"), &[&one]);
        pack(&cfg, repo, &src, &k("pushed"), &[&two]);
        // No request holds the packs: the forget leaves no in-use record of the marker it drops.
        let f = serde_json::json!({"keys": [k("old")], "packs": [k("out"), k("pushed")]});
        forget(&cfg, repo, &serde_json::to_vec(&f).unwrap()).unwrap();
        assert!(!marker(&cfg, repo, &k("old")).exists() && tombstone(&cfg, repo, &k("old")).exists());
        let gets = || seen.lock().unwrap().iter().filter(|c| c.0 == "GET").count();
        let before = gets();
        let _using = crate::Using::new(&cfg, repo);
        let packs = crate::ranged::open_listed(&cfg, repo, &[k("old"), k("pushed")]).expect("the push goes on");
        assert_eq!(packs.iter().map(|p| p.key().to_owned()).collect::<Vec<_>>(), vec![k("pushed")]);
        assert_eq!(gets(), before, "nothing read from R2 for it");
        // A repack or a fork's copy, which leave out what a kept pack holds or slice by position,
        // fail instead (rev-eng): their meaning never changes quietly.
        assert!(crate::ranged::open(&cfg, repo, &[k("old"), k("pushed")]).is_err());
        assert_eq!(gets(), before, "nor for them");

        // Put back (the update's guard): its tombstone lifted, said so, and it's fetched again. A
        // key the same call forgets isn't revived.
        let back = serde_json::json!({"keys": [], "packs": [k("pushed")], "revive": [k("old"), "elsewhere/x.pack"]});
        let out = forget(&cfg, repo, &serde_json::to_vec(&back).unwrap()).unwrap();
        assert_eq!(out["revived"], serde_json::json!([k("old")]));
        assert!(!tombstone(&cfg, repo, &k("old")).exists());
        // The gateway here holds no bytes for it, so the open itself fails: what matters is that it's
        // fetched again, where before the tombstone left it out without a read.
        let _ = crate::ranged::open(&cfg, repo, &[k("old"), k("pushed")]);
        assert!(gets() > before, "fetched from R2 again");
        let both = serde_json::json!({"keys": [k("pushed")], "packs": [], "revive": [k("pushed")]});
        let out = forget(&cfg, repo, &serde_json::to_vec(&both).unwrap()).unwrap();
        assert_eq!(out["revived"], serde_json::json!([]));
        std::fs::remove_dir_all(root).ok();
    }

    /// rev-eng on githost#28: a collect answers for exactly the listed packs, as a clone sees them.
    /// A moved root reaching an object only an unlisted cached pack holds fails it; what a visible
    /// root newly reaches that the pick and a hidden pack hold is copied (a clone isn't given the
    /// hidden one); and what only a kept root newly reaches goes into a hidden extra, never one a
    /// clone is given.
    #[test]
    fn a_collect_answers_for_the_listed_packs_as_a_clone_sees_them() {
        let root = std::env::temp_dir().join(format!("rewrite-collect-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, _seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let kept = blob("kept\n");
        let tree_a = git(&src, &["mktree"], &format!("100644 blob {kept}\tkept\n"));
        let a = git(&src, &["commit-tree", &tree_a, "-m", "a"], "");
        // Deleted before the rewrite: the old pack holds it, and a hidden pack does too.
        let secret = blob("secret\n");
        let tree_b = git(&src, &["mktree"], &format!("100644 blob {kept}\tkept\n100644 blob {secret}\tsecret\n"));
        let b = git(&src, &["commit-tree", &tree_b, "-p", &a, "-m", "b"], "");
        let (repo, k) = ("r", |n: &str| format!("r/{n}.pack"));
        pack(&cfg, repo, &src, &k("old"), &[&a, &tree_a, &kept, &b, &tree_b, &secret]);
        pack(&cfg, repo, &src, &k("hid"), &[&b, &tree_b, &secret]);
        let ids = |set: &[&str]| -> Vec<ObjectId> { set.iter().map(|i| ObjectId::from_hex(i.as_bytes()).unwrap()).collect() };
        let in_pack = |key: &str, set: &[&str]| {
            let name = std::fs::read_to_string(marker(&cfg, repo, &k(key))).unwrap();
            let idx = gix_pack::index::File::at(objects_dir(&cfg, repo).join(format!("pack/pack-{}.idx", name.trim())), gix::hash::Kind::Sha1).unwrap();
            ids(set).iter().all(|id| idx.lookup(id).is_some())
        };

        // A branch is made at b, a visible root: the hidden pack holds b's objects, but no clone is
        // given it, so they're copied into the visible extra.
        let req = |key: &str, roots: &[&str], visible: usize, extra: &str, extra_kept: Option<&str>| {
            let mut v = serde_json::json!({"packs": [k("old"), k("hid")], "hidden": [k("hid")], "pack": k("old"), "roots": roots, "visible": visible, "key": k(key), "extra": k(extra), "kept": k(&format!("{key}-kept"))});
            if let Some(x) = extra_kept {
                v["extra_kept"] = serde_json::json!(k(x));
            }
            v
        };
        answer(&cfg, repo, &req("o1", &[&a], 1, "x0", None));
        let out = answer(&cfg, repo, &req("o1", &[&a, &b], 2, "x1", Some("xk1")));
        assert_eq!(out["extras"], serde_json::json!([{"key": k("x1"), "objects": 3, "bytes": out["extras"][0]["bytes"]}]), "visible, not hidden: {out}");
        assert!(in_pack("x1", &[&b, &tree_b, &secret]));

        // A kept tip is restored to b, past `visible`: what it newly reaches goes apart, hidden. The
        // hidden pack holding it counts for a kept root, so only what the old pack alone held would
        // be copied; here the hidden pack isn't listed, so all of it is.
        let only_old = |key: &str, roots: &[&str], extra: &str, extra_kept: Option<&str>| {
            let mut v = serde_json::json!({"packs": [k("old")], "pack": k("old"), "roots": roots, "visible": 1, "key": k(key), "extra": k(extra), "kept": k(&format!("{key}-kept"))});
            if let Some(x) = extra_kept {
                v["extra_kept"] = serde_json::json!(k(x));
            }
            v
        };
        answer(&cfg, repo, &only_old("o2", &[&a], "x2", None));
        let body = serde_json::to_vec(&only_old("o2", &[&a, &b], "x3", None)).unwrap();
        let refused = rewrite(&cfg, repo, &body).err().map(|e| e.to_string()).unwrap_or_default();
        assert!(refused.contains("no extra_kept key"), "without a hidden key it fails, never lists them for clones: {refused}");
        let out = answer(&cfg, repo, &only_old("o2", &[&a, &b], "x3", Some("xk3")));
        assert_eq!(out["extras"], serde_json::json!([{"key": k("xk3"), "objects": 3, "bytes": out["extras"][0]["bytes"], "hidden": true}]), "{out}");
        assert!(in_pack("xk3", &[&b, &tree_b, &secret]));

        // A push whose commit is listed, but whose tree only a pack this engine has cached and repo
        // doesn't list holds: missing, so the collect fails rather than answer for it.
        let lone = blob("lone\n");
        let tree_d = git(&src, &["mktree"], &format!("100644 blob {lone}\tlone\n"));
        let d = git(&src, &["commit-tree", &tree_d, "-p", &a, "-m", "d"], "");
        pack(&cfg, repo, &src, &k("pushed"), &[&d]);
        pack(&cfg, repo, &src, &k("unlisted"), &[&tree_d, &lone]);
        let push = serde_json::json!({"packs": [k("old"), k("pushed")], "pack": k("old"), "roots": [&a, &d], "key": k("o2"), "extra": k("x4"), "kept": k("o2-kept"), "visible": 2, "extra_kept": k("xk4")});
        let failed = rewrite(&cfg, repo, &serde_json::to_vec(&push).unwrap()).err().map(|e| e.to_string()).unwrap_or_default();
        assert!(failed.contains("missing object"), "{failed}");
        std::fs::remove_dir_all(root).ok();
    }

    /// rev-eng on githost#28: what only kept roots reached at the run sits in the hidden kept pack.
    /// A visible root that later reaches into it (a branch at a kept tip's parent, or the kept tip
    /// restored as it was) walks it again, and what it needs that the pick held goes into the
    /// visible extra, so no visible ref reaches what only a hidden pack holds.
    #[test]
    fn a_visible_root_that_reaches_into_what_only_kept_roots_did_gets_it_copied_where_clones_see_it() {
        let root = std::env::temp_dir().join(format!("rewrite-promote-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, _seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let shared = blob("shared\n");
        let tree_a = git(&src, &["mktree"], &format!("100644 blob {shared}\tshared\n"));
        let a = git(&src, &["commit-tree", &tree_a, "-m", "a"], "");
        // A force-pushed branch, kept: its tip and the tip's parent only the kept tip reaches.
        let old = blob("old work\n");
        let tree_p = git(&src, &["mktree"], &format!("100644 blob {shared}\tshared\n100644 blob {old}\told\n"));
        let p = git(&src, &["commit-tree", &tree_p, "-p", &a, "-m", "p"], "");
        let more = blob("more\n");
        let tree_k = git(&src, &["mktree"], &format!("100644 blob {more}\tmore\n100644 blob {old}\told\n"));
        let kt = git(&src, &["commit-tree", &tree_k, "-p", &p, "-m", "k"], "");
        let (repo, k) = ("r", |n: &str| format!("r/{n}.pack"));
        pack(&cfg, repo, &src, &k("old"), &[&a, &tree_a, &shared, &p, &tree_p, &old, &kt, &tree_k, &more]);
        let req = |key: &str, roots: &[&str], visible: usize, extra: &str| {
            serde_json::json!({"packs": [k("old")], "pack": k("old"), "roots": roots, "visible": visible, "key": k(key), "extra": k(extra), "kept": k(&format!("{key}-kept")), "extra_kept": k(&format!("{extra}-kept"))})
        };
        let in_pack = |key: &str, set: &[&str]| {
            let name = std::fs::read_to_string(marker(&cfg, repo, &k(key))).unwrap();
            let idx = gix_pack::index::File::at(objects_dir(&cfg, repo).join(format!("pack/pack-{}.idx", name.trim())), gix::hash::Kind::Sha1).unwrap();
            set.iter().all(|id| idx.lookup(ObjectId::from_hex(id.as_bytes()).unwrap()).is_some())
        };

        // The run: a visible, the kept tip past it. p, k and what only they reach go apart.
        let out = answer(&cfg, repo, &req("o1", &[&a, &kt], 1, "x0"));
        assert_eq!(out["kept"]["objects"].as_u64(), Some(6), "{out}");
        // A branch is made at the kept tip's parent: what it reaches is copied where clones see it.
        let out = answer(&cfg, repo, &req("o1", &[&a, &p, &kt], 2, "x1"));
        assert_eq!(out["extras"], serde_json::json!([{"key": k("x1"), "objects": 3, "bytes": out["extras"][0]["bytes"]}]), "p, its tree and the old blob: {out}");
        assert!(in_pack("x1", &[&p, &tree_p, &old]));

        // Another rewrite of the same pack; the kept tip is restored as it was, the same root now
        // visible: everything it reaches that only kept roots did is copied too.
        answer(&cfg, repo, &req("o2", &[&a, &kt], 1, "x2"));
        let out = answer(&cfg, repo, &req("o2", &[&a, &kt], 2, "x3"));
        assert_eq!(out["extras"], serde_json::json!([{"key": k("x3"), "objects": 6, "bytes": out["extras"][0]["bytes"]}]), "{out}");
        assert!(in_pack("x3", &[&kt, &tree_k, &more, &p, &tree_p, &old]));
        // Asked again: nothing more to copy.
        let again = answer(&cfg, repo, &req("o2", &[&a, &kt], 2, "x4"));
        assert_eq!(again["extras"].as_array().map(Vec::len), Some(1), "{again}");

        // A job recorded before `visible` would miss the promotion: it's run again.
        let at = with_ext(&job(&cfg, repo, &k("o3")), "json");
        answer(&cfg, repo, &req("o3", &[&a, &kt], 1, "x5"));
        let mut rec: serde_json::Value = serde_json::from_slice(&std::fs::read(&at).unwrap()).unwrap();
        rec.as_object_mut().unwrap().remove("visible");
        std::fs::write(&at, rec.to_string()).unwrap();
        let out = answer(&cfg, repo, &req("o3", &[&a, &kt], 2, "x6"));
        assert_eq!(out["extras"], serde_json::json!([]), "run again with every root as named: {out}");
        assert!(std::fs::read_to_string(&at).unwrap().contains("\"visible\":2"));
        std::fs::remove_dir_all(root).ok();
    }
}

#[cfg(test)]
mod reach_tests {
    use super::*;
    use tests::git;

    /// A directory that a commit puts back as it was (`entries/` = just `.keep`, then `.keep` and
    /// `foo`, then `.keep` again): the commit that puts it back is walked before the root, and its
    /// diff names the directory's tree, so a count that takes the tree as seen never looks inside it.
    #[test]
    fn a_directory_put_back_as_it_was_still_reaches_what_it_holds() {
        let dir = std::env::temp_dir().join(format!("reach-back-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q", "--bare", "."], "");
        let blob = |s: &str| git(&dir, &["hash-object", "-w", "--stdin"], s);
        let (keep, foo) = (blob(""), blob("foo\n"));
        let tree = |lines: &str| git(&dir, &["mktree"], lines);
        let entries1 = tree(&format!("100644 blob {keep}\t.keep\n"));
        let entries2 = tree(&format!("100644 blob {keep}\t.keep\n100644 blob {foo}\tfoo\n"));
        let readme = blob("hi\n");
        let root1 = tree(&format!("040000 tree {entries1}\tentries\n100644 blob {readme}\tREADME\n"));
        let root2 = tree(&format!("040000 tree {entries2}\tentries\n100644 blob {readme}\tREADME\n"));
        let r = git(&dir, &["commit-tree", &root1, "-m", "r"], "");
        let a = git(&dir, &["commit-tree", &root2, "-p", &r, "-m", "a"], "");
        let b = git(&dir, &["commit-tree", &root1, "-p", &a, "-m", "b"], "");
        let db = crate::odb_at(&dir.join("objects")).unwrap();
        let (seen, _) = reachable(&db, &[ObjectId::from_hex(b.as_bytes()).unwrap()]).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(seen.contains(&ObjectId::from_hex(keep.as_bytes()).unwrap()), "the empty blob in entries/ is reached");
        assert_eq!(seen.len(), 3 + 4 + 3, "3 commits, 4 trees, 3 blobs");
    }
}
