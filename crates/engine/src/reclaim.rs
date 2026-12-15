//! Reclaiming unreachable and duplicated objects from stored packs (ARCHITECTURE.md "Frozen-pack
//! rewrite"; program projects/code/notebooks/scale-line.md has the design).
//!
//! A repack merges only unfrozen packs and drops duplicates, never unreachable objects, so the
//! blobs of a force-pushed or deleted branch stay in whatever pack holds them. Two endpoints, each
//! one call from the Repo DO's alarm:
//!
//! - `POST /repos/<repo>/scan` `{packs, roots}` → `{packs: [{key, bytes, live, unreachable, duplicates}], reachable, missing}`:
//!   one reachability pass from the roots the Repo DO sends (repo.ts reclaimRoots), then per live
//!   pack the bytes of its entries that are reachable and that no older pack holds (`live`), and
//!   of those nothing reaches (`unreachable`); and how many of its entries an older pack holds
//!   (`duplicates`, exact: it settles the Repo DO's may-overlap mark). An entry's size is read
//!   from the index (the next entry's offset minus its own), so no object is inflated.
//! - `POST /repos/<repo>/rewrite` `{packs, pack, roots, key}` → `{key, objects, bytes, deduplicated}`: the same
//!   pass, then `pack`'s reachable entries that no older pack holds are copied into a new pack
//!   under `key` (entries and their deltas copied as they are, no delta search; a delta whose base
//!   isn't kept is written whole, so no unreachable object survives as a base). Stored in R2 and
//!   indexed as a repack's output is; `pack` leaves this engine's cache. `objects: 0`: nothing of
//!   it is live, and nothing is stored. The Repo DO swaps it in only if no root moved meanwhile.
//! - `POST /repos/<repo>/forget` `{keys, packs}` → `{forgotten}`: delete this engine's copies of
//!   packs a rewrite replaced, and never fetch them again. The engine serves reads from every pack
//!   on its disk, and a read that raced the swap, still naming the old pack, may have fetched it
//!   back from R2 while R2 still holds it. The Repo DO sends this right after the swap, before any
//!   request sees the new list: each key gets a tombstone (`tombstone`), so a fill that begins
//!   after skips the key. It never waits on a fill (the Repo DO holds every request while it
//!   runs): a key whose fill lock is free is unmarked here; one being filled is left to its fill,
//!   which sees the tombstone when it ends and retires its copy (main.rs ensure_packs). A key still
//!   in `packs` (the live list) is kept, and so is a file another key's marker names.
//!
//! Scan and rewrite need every listed pack on disk (ensure_packs). Memory is the reachable id set, about
//! 40 B an object, and the pass costs what `git rev-list --objects --all` does.

use std::collections::HashSet;

use gix::ObjectId;
use gix::objs::{Find, Kind};
use gix_pack::data::output::count::objects::ObjectExpansion::{AsIs, TreeAdditionsComparedToAncestor, TreeContents};

use crate::{Cfg, Filled, RepackReq, Res, count, drop_merged, ensure_packs, ensure_packs_counted, marker, objects_dir, odb, parse_oids, store_counts, valid_key};

#[derive(serde::Deserialize)]
struct ScanReq {
    /// Every live pack, oldest first.
    packs: Vec<String>,
    /// Object ids everything live is reachable from.
    roots: Vec<String>,
}

#[derive(serde::Deserialize)]
struct ForgetReq {
    /// Packs replaced by a rewrite, gone from R2.
    keys: Vec<String>,
    /// Every live pack: never forgotten.
    packs: Vec<String>,
}

pub(crate) fn forget(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: ForgetReq = serde_json::from_slice(body)?;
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
        if let Some(n) = name_of(&m) {
            if crate::unmark(cfg, repo, &m, &n) {
                names.push(n);
            }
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
    eprintln!("forget {repo}: {forgotten} of {} replaced packs were in the cache", r.keys.len());
    Ok(serde_json::json!({"forgotten": forgotten}))
}

/// The tombstone of a pack key a rewrite replaced (`forget`): while it exists, no fill brings the
/// key's pack into the cache. Keys are never reused, so tombstones stay with the repository.
pub(crate) fn tombstone(cfg: &Cfg, repo: &str, key: &str) -> std::path::PathBuf {
    cfg.data.join(repo).join("forgotten").join(key.replace('/', "_"))
}

#[derive(serde::Deserialize)]
struct RewriteReq {
    packs: Vec<String>,
    /// The pack to rewrite: one of `packs`.
    pack: String,
    roots: Vec<String>,
    /// Key for the rewritten pack.
    key: String,
}

/// A live pack's index and its data file's length.
struct Listed {
    key: String,
    index: gix_pack::index::File,
    bytes: u64,
}

fn listed(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<Vec<Listed>> {
    let dir = objects_dir(cfg, repo).join("pack");
    keys.iter()
        .map(|k| {
            let name = std::fs::read_to_string(marker(cfg, repo, k))?;
            let name = name.trim();
            Ok(Listed {
                key: k.clone(),
                index: gix_pack::index::File::at(dir.join(format!("pack-{name}.idx")), gix::hash::Kind::Sha1)?,
                bytes: std::fs::metadata(dir.join(format!("pack-{name}.pack")))?.len(),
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
    for c in count(db, walked, TreeAdditionsComparedToAncestor)? {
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

/// Is entry `id` of pack `i` live: reachable, and held by no older pack?
fn live(packs: &[Listed], i: usize, id: &ObjectId, reach: &HashSet<ObjectId>) -> bool {
    reach.contains(id) && !packs[..i].iter().any(|o| o.index.lookup(id).is_some())
}

pub(crate) fn scan(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: ScanReq = serde_json::from_slice(body)?;
    let t = std::time::Instant::now();
    let _using = ensure_packs(cfg, repo, &r.packs)?;
    let db = odb(cfg, repo)?;
    let (reach, missing) = reachable(&db, &parse_oids(&r.roots))?;
    let packs = listed(cfg, repo, &r.packs)?;
    let out: Vec<serde_json::Value> = (0..packs.len())
        .map(|i| {
            let all = entries(&packs[i]);
            let live_bytes: u64 = all.iter().filter(|(id, _)| live(&packs, i, id, &reach)).map(|(_, n)| n).sum();
            let unreachable: u64 = all.iter().filter(|(id, _)| !reach.contains(id)).map(|(_, n)| n).sum();
            let duplicates = all.iter().filter(|(id, _)| packs[..i].iter().any(|o| o.index.lookup(id).is_some())).count();
            serde_json::json!({"key": packs[i].key, "bytes": packs[i].bytes, "live": live_bytes, "unreachable": unreachable, "duplicates": duplicates})
        })
        .collect();
    eprintln!("scan {repo}: {} packs, {} reachable objects, {missing} roots missing, in {:?}", packs.len(), reach.len(), t.elapsed());
    Ok(serde_json::json!({"packs": out, "reachable": reach.len(), "missing": missing}))
}

pub(crate) fn rewrite(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: RewriteReq = serde_json::from_slice(body)?;
    let Some(i) = r.packs.iter().position(|k| *k == r.pack) else {
        return Err("invalid rewrite request: the pack isn't listed".into());
    };
    if !valid_key(&r.key, repo) || r.packs.contains(&r.key) {
        return Err("invalid rewrite request".into());
    }
    let t = std::time::Instant::now();
    let mut filled = Filled::default();
    let _using = ensure_packs_counted(cfg, repo, &r.packs, &mut filled)?;
    let db = odb(cfg, repo)?;
    let at = std::time::Instant::now();
    let (reach, _) = reachable(&db, &parse_oids(&r.roots))?;
    let walked = at.elapsed();
    let packs = listed(cfg, repo, &r.packs)?;
    let all = entries(&packs[i]);
    let keep: Vec<ObjectId> = all.iter().filter(|(id, _)| live(&packs, i, id, &reach)).map(|(id, _)| *id).collect();
    // Reachable entries left to the older pack holding them: the copy's links may then lead to
    // objects neither it nor its cut's bottom holds, so the Repo DO drops its cut (fetch/plan.ts).
    let deduplicated = all.iter().filter(|(id, _)| reach.contains(id)).count() - keep.len();
    let req = RepackReq { packs: r.packs.clone(), merge: vec![r.pack.clone()], key: r.key.clone() };
    if keep.is_empty() {
        drop_merged(cfg, repo, &req, None);
        eprintln!("rewrite {repo}: {} of {} objects dropped, nothing kept, in {:?}", all.len(), all.len(), t.elapsed());
        return Ok(serde_json::json!({"key": r.key, "objects": 0, "bytes": 0, "deduplicated": deduplicated}));
    }
    let n = keep.len();
    let counts = count(&db, keep, AsIs)?;
    let (o, bytes, stored) = store_counts(cfg, repo, &r.key, &db, counts)?;
    drop(db);
    let freed = drop_merged(cfg, repo, &req, Some(&o.index.data_hash.to_string()));
    eprintln!(
        "rewrite {repo}: kept {n} of {} objects, {} → {bytes} bytes, in {:?} ({filled}; walk {walked:?}, {stored}); {freed} cache bytes freed",
        all.len(),
        packs[i].bytes,
        t.elapsed()
    );
    Ok(serde_json::json!({"key": r.key, "objects": o.index.num_objects, "bytes": bytes, "deduplicated": deduplicated}))
}
