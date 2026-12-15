//! Forks (code-releases). A fork's Repo DO lists its parent's packs as its own (they are
//! shared in R2, never copied); this module only helps the cache and pull requests.
//!
//! - `link_from_owner`: a borrowed pack already in its owner's cache is hard-linked into the
//!   borrower's instead of downloaded again (local: one engine process; in production each
//!   repository's Container downloads once).
//! - `POST /repos/<target>/adopt {source, from, packs, head, have, key, ancestor?}`: bring
//!   objects from another repository of the network (a fork's PR head into its base, or the
//!   parent's branch into a fork for merge-upstream). Writes a pack of everything reachable from
//!   `head` (in `source`, whose live packs are `from`) that isn't reachable from `have` (the
//!   target's tips), stores it in R2 under the target's `key` and indexes it into the target's
//!   cache. → `{key, objects, bytes, duplicates, commits, fastForward}`. `objects: 0`: nothing
//!   new, nothing stored. With `ancestor`, `fastForward` says whether it is an ancestor of
//!   `head[0]`; if not, nothing is stored. The source's packs are read into the source's own
//!   cache directory, never the target's, so the target's connectivity checks only see packs
//!   it lists (the gateway records the adopted pack even if its ref update loses a race).

use std::io::{BufReader, Write};

use gix::objs::{Exists, FindHeader, Kind};
use serde_json::{Value, json};

use super::{Cfg, RemoveOnDrop, Res, commit_parents, ensure_packs, index_into, marker, objects_dir, odb, parse_oids, record, upload, valid_key, valid_repo, write_pack_between};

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
}

pub fn adopt(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<Value> {
    let r: AdoptReq = serde_json::from_slice(body)?;
    if !valid_repo(&r.source) || r.source == repo || !valid_key(&r.key, repo) {
        return Err("invalid adopt request".into());
    }
    let _source = ensure_packs(cfg, &r.source, &r.from)?;
    let _using = ensure_packs(cfg, repo, &r.packs)?;
    let db = odb(cfg, &r.source)?;
    let wants = parse_oids(&r.head);
    if wants.is_empty() || wants.len() != r.head.len() {
        return Err("bad head".into());
    }
    if let Some(w) = wants.iter().find(|w| !db.exists(w)) {
        return Err(format!("{w} is not in {}", r.source).into());
    }
    if let Some(a) = &r.ancestor {
        let a = gix::ObjectId::from_hex(a.as_bytes())?;
        if !is_ancestor(&db, a, wants[0])? {
            return Ok(json!({"key": r.key, "objects": 0, "bytes": 0, "duplicates": 0, "commits": [], "fastForward": false}));
        }
    }
    // Base tips the fork lacks can't bound the walk; leaving them out only makes the pack larger.
    let common: Vec<_> = parse_oids(&r.have).into_iter().filter(|h| db.exists(h)).collect();
    let tmp = cfg.data.join("tmp");
    std::fs::create_dir_all(&tmp)?;
    let path = tmp.join(format!("adopt-{}.pack", r.key.replace('/', "_")));
    let _cleanup = RemoveOnDrop(path.clone());
    {
        let mut file = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&path)?);
        write_pack_between(&db, &wants, &common, &mut file)?;
        file.flush()?;
    }
    let bytes = std::fs::metadata(&path)?.len();
    let mut head = [0u8; 12];
    std::io::Read::read_exact(&mut std::fs::File::open(&path)?, &mut head)?;
    if u32::from_be_bytes(head[8..12].try_into()?) == 0 {
        return Ok(json!({"key": r.key, "objects": 0, "bytes": 0, "duplicates": 0, "commits": [], "fastForward": true}));
    }
    upload(cfg, &r.key, &path)?;
    let o = index_into(cfg, repo, &mut BufReader::with_capacity(1 << 20, std::fs::File::open(&path)?))?;
    if let Some(i) = &o.index_path {
        crate::ranged::store_index(cfg, &r.key, i);
    }
    record(cfg, repo, &r.key, &o)?;
    let idx = gix_pack::index::File::at(o.index_path.as_ref().ok_or("no index path")?, gix::hash::Kind::Sha1)?;
    let target = odb(cfg, repo)?;
    let known: Vec<gix_pack::index::File> = r
        .packs
        .iter()
        .filter_map(|k| crate::listed_index(cfg, repo, k).ok().map(|(_, f)| f))
        .collect();
    let (mut commits, mut duplicates) = (Vec::new(), 0u32);
    for e in idx.iter() {
        if known.iter().any(|f| f.lookup(&e.oid).is_some()) {
            duplicates += 1;
        }
        if target.try_header(&e.oid)?.is_some_and(|h| h.kind == Kind::Commit) {
            commits.push(e.oid.to_string());
        }
    }
    Ok(json!({"key": r.key, "objects": o.index.num_objects, "bytes": bytes, "duplicates": duplicates, "commits": commits, "fastForward": true}))
}

/// Whether `a` is reachable from `b` (both commits in `db`): a walk over parents, in the engine.
fn is_ancestor(db: &gix::odb::Handle, a: gix::ObjectId, b: gix::ObjectId) -> Res<bool> {
    let mut seen = std::collections::HashSet::new();
    let mut stack = vec![b];
    let mut buf = Vec::new();
    while let Some(id) = stack.pop() {
        if id == a {
            return Ok(true);
        }
        if seen.insert(id) {
            stack.extend(commit_parents(db, &id, &mut buf)?);
        }
    }
    Ok(false)
}
