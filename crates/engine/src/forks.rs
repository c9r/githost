//! Forks (code-releases). A fork's Repo DO lists its parent's packs as its own (they are
//! shared in R2, never copied); this module only helps the cache and pull requests.
//!
//! - `link_from_owner`: a borrowed pack already in its owner's cache is hard-linked into the
//!   borrower's instead of downloaded again (local: one engine process; in production each
//!   repository's Container downloads once).
//! - `POST /repos/<target>/adopt {source, from, packs, head, have, key, ancestor?, maxBytes?}`:
//!   bring objects from another repository of the network (a fork's PR head into its base, or the
//!   parent's branch into a fork for merge-upstream). Writes a pack of everything reachable from
//!   `head` (in `source`, whose live packs are `from`) that isn't reachable from `have` (the
//!   target's tips), stores it in R2 under the target's `key` and indexes it into the target's
//!   cache. → `{key, objects, bytes, duplicates, commits, fastForward, tooLarge, headMissing}`. `objects: 0`:
//!   nothing new, nothing stored. With `ancestor`, `fastForward` says whether it is an ancestor of
//!   `head[0]`; if not, nothing is stored. With `maxBytes`, a pack that would be larger isn't
//!   stored either, and `tooLarge` says so. `headMissing`: neither's listed packs hold a head, so
//!   asking again with the same packs answers the same.
//!
//! An adopt may run on each push to a fork with an open pull, so on a cold cache it reads both
//! repositories' packs as a receive does, by range (ranged.rs), never whole. It walks them as one:
//! a base's tip the fork lacks still bounds the walk. Neither's packs go into the other's cache, so
//! the target's connectivity checks only see packs it lists (the gateway records the adopted pack
//! even if its ref update loses a race).

use std::io::{BufReader, Write};

use gix::objs::{Find, FindExt, FindHeader, Kind};
use gix_pack::data::output::{Count, count::PackLocation};
use serde_json::{Value, json};

use super::{Cfg, RemoveOnDrop, Res, Using, Written, adopt_local, delete_object, index_into, marker, new_objects, objects_dir, odb, parse_oids, record, upload, valid_key, valid_repo, write_counts};
use crate::protect::Both;
use crate::ranged::{self, Live};

/// If `key` belongs to another repository whose cache has it, link it into `repo`'s cache.
pub fn link_from_owner(cfg: &Cfg, repo: &str, key: &str) -> Res<bool> {
    let Some(owner) = key.split('/').next() else { return Ok(false) };
    if owner == repo || !valid_repo(owner) {
        return Ok(false);
    }
    let Ok(name) = std::fs::read_to_string(marker(cfg, owner, key)) else { return Ok(false) };
    let name = name.trim();
    let from = objects_dir(cfg, owner).join("pack");
    let to = objects_dir(cfg, repo).join("pack");
    std::fs::create_dir_all(&to)?;
    let _files = crate::pack_files();
    // .pack before .idx, so a reader never sees an index without its pack.
    for ext in ["pack", "idx"] {
        let f = format!("pack-{name}.{ext}");
        match std::fs::hard_link(from.join(&f), to.join(&f)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Ok(false),
        }
    }
    let m = marker(cfg, repo, key);
    std::fs::create_dir_all(m.parent().ok_or("bad marker")?)?;
    crate::write_marker(cfg, repo, &m, name)?;
    Ok(true)
}

#[derive(serde::Deserialize)]
struct AdoptReq {
    /// The repository the head lives in.
    source: String,
    /// The source's live packs.
    from: Vec<String>,
    /// The target's live packs (to count duplicates).
    #[serde(default)]
    packs: Vec<String>,
    /// Must be an ancestor of `head[0]` (fast-forward check), if given.
    #[serde(default)]
    ancestor: Option<String>,
    head: Vec<String>,
    /// The base's ref tips: objects reachable from them are left out.
    #[serde(default)]
    have: Vec<String>,
    /// Key for the new pack, under the base's name.
    key: String,
    /// Most bytes the new pack may have, if given.
    #[serde(default, rename = "maxBytes")]
    max_bytes: Option<u64>,
}

/// A file that takes `left` more bytes, then fails and says it was `over`.
struct Capped<W> {
    inner: W,
    left: u64,
    over: bool,
}

impl<W: Write> Write for Capped<W> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        if b.len() as u64 > self.left {
            self.over = true;
            return Err(std::io::Error::other("past the byte limit"));
        }
        let n = self.inner.write(b)?;
        self.left -= n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

pub fn adopt(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<Value> {
    let r: AdoptReq = serde_json::from_slice(body)?;
    if !valid_repo(&r.source) || r.source == repo || !valid_key(&r.key, repo) {
        return Err("invalid adopt request".into());
    }
    let t = std::time::Instant::now();
    let (_source, _using) = (Using::new(cfg, &r.source), Using::new(cfg, repo));
    adopt_local(cfg, &r.source, &r.from)?;
    adopt_local(cfg, repo, &r.packs)?;
    // Copied as stored into the fork's own pack, which it keeps once the base lets go: a cached
    // pack a fill took by ranges is read through first (main.rs `verify_filled`).
    crate::verify_filled(cfg, &r.source, &r.from)?;
    crate::verify_filled(cfg, repo, &r.packs)?;
    let mut packs = ranged::open(cfg, &r.source, &r.from)?;
    packs.extend(ranged::open(cfg, repo, &r.packs)?);
    let gateway = ranged::Gateway(cfg);
    let store = ranged::Store::new(packs, &gateway, &cfg.fill.1);
    let target = &store.packs[r.from.len()..];
    let db = Both { live: &store, new: None };
    let wants = parse_oids(&r.head);
    if wants.is_empty() || wants.len() != r.head.len() {
        return Err("bad head".into());
    }
    // A fork's branch may be at a commit only its base's packs hold.
    let missing = wants.iter().any(|w| !store.holds(w));
    let nothing = |fast_forward: bool, too_large: bool| json!({"key": r.key, "objects": 0, "bytes": 0, "duplicates": 0, "commits": [], "fastForward": fast_forward, "tooLarge": too_large, "headMissing": missing});
    if missing {
        return Ok(nothing(false, false));
    }
    if let Some(a) = &r.ancestor {
        let a = gix::ObjectId::from_hex(a.as_bytes())?;
        if !is_ancestor(&db, a, wants[0])? {
            return Ok(nothing(false, false));
        }
    }
    // Only what the target's own packs hold is left out: they hold all it reaches. A commit only the
    // source has (a head the target borrowed) would leave the target a pack with objects missing.
    let mut common = Vec::new();
    for h in parse_oids(&r.have) {
        if target.iter().any(|p| p.idx.lookup(h).is_some()) && db.try_header(&h)?.is_some_and(|o| o.kind == Kind::Commit) {
            common.push(h);
        }
    }
    let mut commits = Vec::new();
    for c in gix::traverse::commit::Simple::new(wants, db).hide(common)? {
        commits.push(c?.id);
    }
    if commits.is_empty() {
        return Ok(nothing(true, false));
    }
    let counts = new_objects(&db, &commits, &|ids| store.prefetch(ids))?.into_iter().map(|id| Count { id, entry_pack_location: PackLocation::NotLookedUp }).collect();
    let tmp = cfg.data.join("tmp");
    std::fs::create_dir_all(&tmp)?;
    let path = tmp.join(format!("adopt-{}.pack", r.key.replace('/', "_")));
    let _cleanup = RemoveOnDrop(path.clone());
    {
        let file = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&path)?);
        let mut file = Capped { inner: file, left: r.max_bytes.unwrap_or(u64::MAX), over: false };
        let written = write_counts(&store, counts, &mut file, &mut Written::default(), None);
        if file.over {
            return Ok(nothing(true, true));
        }
        written?;
    }
    let (gets, got) = store.cost();
    eprintln!("adopt {repo} {}: {} commits of {} written in {:?}, {gets} ranged gets of {got} bytes", r.key, commits.len(), r.source, t.elapsed());
    let bytes = std::fs::metadata(&path)?.len();
    upload(cfg, &r.key, &path)?;
    let o = index_into(cfg, repo, &mut BufReader::with_capacity(1 << 20, std::fs::File::open(&path)?))?;
    // Stored with its index, or not at all (the delete takes both).
    if let Some(i) = &o.index_path
        && let Err(e) = ranged::store_index(cfg, &r.key, i)
    {
        delete_object(cfg, &r.key);
        return Err(e);
    }
    record(cfg, repo, &r.key, &o)?;
    let idx = gix_pack::index::File::at(o.index_path.as_ref().ok_or("no index path")?, gix::hash::Kind::Sha1)?;
    let adopted = odb(cfg, repo)?;
    let (mut commits, mut duplicates) = (Vec::new(), 0u32);
    for e in idx.iter() {
        if target.iter().any(|p| p.idx.lookup(e.oid).is_some()) {
            duplicates += 1;
        }
        if adopted.try_header(&e.oid)?.is_some_and(|h| h.kind == Kind::Commit) {
            commits.push(e.oid.to_string());
        }
    }
    Ok(json!({"key": r.key, "objects": o.index.num_objects, "bytes": bytes, "duplicates": duplicates, "commits": commits, "fastForward": true, "tooLarge": false, "headMissing": false}))
}

/// Whether `a` is reachable from `b` (both commits in `db`): a walk over parents, in the engine.
fn is_ancestor(db: &impl Find, a: gix::ObjectId, b: gix::ObjectId) -> Res<bool> {
    let mut seen = std::collections::HashSet::new();
    let mut stack = vec![b];
    let mut buf = Vec::new();
    while let Some(id) = stack.pop() {
        if id == a {
            return Ok(true);
        }
        if seen.insert(id) {
            stack.extend(db.find_commit(&id, &mut buf)?.parents());
        }
    }
    Ok(false)
}
