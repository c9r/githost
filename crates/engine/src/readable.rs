//! What a read by id may be given (program design/clone-carries.md, steps 3 and 4).
//!
//! A repository's packs can hold objects nothing in the repository reaches: a refused push's, a commit a kept tip
//! held until it was let go. Read by its id (a fetch's want, the git database API, a commit or blob
//! page), such an object is answered as one that was never pushed. What may be read, by id:
//! - what the last scan found reachable from every root, kept as a sorted file of 20-byte ids (the
//!   scan's `reach`, stored in R2 beside the packs), looked up by binary search: about 23 reads of a
//!   memory-mapped file for 8M objects, whatever the repository's history;
//! - what a pack listed since that scan holds, when the Repo DO counts the pack (`fresh`): a push
//!   that landed since, never one that left a ref refused (stray) and never a merge of what the
//!   scan judged with what it didn't.
//!
//! The Repo DO leaves out of `ids` what a ref, a kept tip or a pull request is at: those are read
//! by id whatever this says. Nothing here walks history.

use std::path::{Path, PathBuf};

use gix::ObjectId;
use std::collections::HashSet;

use crate::{Cfg, Res, View, internal_get, listed_name, upload};

/// What a read by id is checked against: the Repo DO's, in a code call's params or a fetch's head.
#[derive(serde::Deserialize, Default, Clone, Debug)]
pub(crate) struct Readable {
    /// The last scan's reachable set, an R2 key under the repository's prefix; none before the
    /// first, when every pack in `fresh` is all there is to go by.
    #[serde(default)]
    pub(crate) reach: Option<String>,
    /// Listed packs whose every object may be read: those listed since the scan that aren't stray.
    #[serde(default)]
    pub(crate) fresh: Vec<String>,
    /// The ids the caller named that the Repo DO couldn't vouch for itself.
    #[serde(default)]
    pub(crate) ids: Vec<String>,
}

impl Readable {
    /// The `readable` of a code call's params, if it has one.
    pub(crate) fn of(o: &serde_json::Value) -> Res<Option<Readable>> {
        match o.get("readable") {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(v) => Ok(Some(serde_json::from_value(v.clone()).map_err(|e| format!("readable: {e}"))?)),
        }
    }
}

/// The check, ready: the reachable set mapped, and the fresh packs' indices.
pub(crate) struct Judge {
    reach: Option<Set>,
    fresh: Vec<gix_pack::index::File>,
}

impl Judge {
    /// `r`'s set and packs, under `view`. A pack `fresh` names that the view doesn't hold is passed over.
    pub(crate) fn of(cfg: &Cfg, repo: &str, view: &View, r: &Readable) -> Res<Judge> {
        let dir = view.dir().join("objects").join("pack");
        let mut fresh = Vec::new();
        for k in &r.fresh {
            // Rewritten since the list was read: its output is listed in its place.
            let Ok(name) = listed_name(cfg, repo, k) else { continue };
            let idx = dir.join(format!("pack-{name}.idx"));
            // Not in the view: listed after the call's packs were, or a hidden pack it left out.
            // Nothing is read from it here, so it vouches for nothing.
            if !idx.try_exists()? {
                continue;
            }
            fresh.push(gix_pack::index::File::at(idx, gix::hash::Kind::Sha1)?);
        }
        Ok(Judge { reach: reach(cfg, repo, r)?, fresh })
    }

    /// `r`'s set and packs, among `packs` (ranged.rs `open`, which opened every pack `fresh` names
    /// that's still listed).
    pub(crate) fn of_packs(cfg: &Cfg, repo: &str, packs: &[crate::ranged::Pack], r: &Readable) -> Res<Judge> {
        let mut fresh = Vec::new();
        for k in &r.fresh {
            // Rewritten since the list was read: its output is listed in its place.
            let Some(p) = packs.iter().find(|p| p.key() == k.as_str()) else { continue };
            fresh.push(gix_pack::index::File::at(p.idx.path(), gix::hash::Kind::Sha1)?);
        }
        Ok(Judge { reach: reach(cfg, repo, r)?, fresh })
    }

    /// May `id` be read by its id?
    pub(crate) fn holds(&self, id: &gix::oid) -> bool {
        self.reach.as_ref().is_some_and(|s| in_sorted(s.bytes(), id.as_bytes())) || self.fresh.iter().any(|i| i.lookup(id).is_some())
    }

    /// The first of `ids` that may not be read, if any; an id that doesn't parse is one.
    pub(crate) fn refused<'a>(&self, ids: &'a [String]) -> Option<&'a str> {
        ids.iter().find(|s| ObjectId::from_hex(s.as_bytes()).map_or(true, |id| !self.holds(&id))).map(String::as_str)
    }
}

#[cfg(test)]
impl Judge {
    /// A check by a reachable set of `ids` alone, stored at `at` (make.rs's tests).
    pub(crate) fn of_reach(ids: &[ObjectId], at: &Path) -> Judge {
        let mut sorted: Vec<&[u8]> = ids.iter().map(|i| i.as_bytes()).collect();
        sorted.sort_unstable();
        std::fs::write(at, sorted.concat()).unwrap();
        let file = std::fs::File::open(at).unwrap();
        // SAFETY: written whole above and never again.
        Judge { reach: Some(Set::Mapped(unsafe { memmap2::Mmap::map(&file).unwrap() })), fresh: Vec::new() }
    }
}

/// The last scan's reachable set that `r` names, mapped.
fn reach(cfg: &Cfg, repo: &str, r: &Readable) -> Res<Option<Set>> {
    Ok(match &r.reach {
        None => None,
        Some(k) if !valid_key(k, repo) => return Err(format!("readable: {k} isn't this repository's").into()),
        Some(k) => {
            let path = fetched(cfg, repo, k)?;
            let file = std::fs::File::open(&path)?;
            if file.metadata()?.len() == 0 {
                // Nothing reachable (a repository with no refs): a map of no bytes isn't one.
                Some(Set::Empty)
            } else {
                // SAFETY: the file is written whole under another name and renamed into place,
                // and never written again (`install`), so no mapping sees it change.
                Some(Set::Mapped(unsafe { memmap2::Mmap::map(&file)? }))
            }
        }
    })
}

/// A stored set's ids, sorted.
enum Set {
    Empty,
    Mapped(memmap2::Mmap),
}

impl Set {
    fn bytes(&self) -> &[u8] {
        match self {
            Set::Empty => &[],
            Set::Mapped(m) => m,
        }
    }
}

/// Is the 20-byte `id` in `set`, a sorted run of 20-byte ids?
fn in_sorted(set: &[u8], id: &[u8]) -> bool {
    set.as_chunks::<20>().0.binary_search_by(|c| c.as_slice().cmp(id)).is_ok()
}

/// A reachable set's key: `<repo>/<id>.reach`, beside the packs (packstore.ts validReachKey).
pub(crate) fn valid_key(key: &str, repo: &str) -> bool {
    key.strip_prefix(repo).and_then(|k| k.strip_prefix('/')).and_then(|k| k.strip_suffix(".reach")).is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

/// What a call answers for an id it may not read: what it answers for one no pack holds.
pub(crate) fn absent(id: &str) -> String {
    format!("no object {id} in this repository: it was never pushed here, or it's gone")
}

/// Where this engine keeps the set stored under `key`.
fn local(cfg: &Cfg, repo: &str, key: &str) -> PathBuf {
    cfg.data.join(repo).join("reach").join(key.replace('/', "_"))
}

/// The set under `key` on this engine's disk, fetched from R2 the first time; one fetch at a time
/// per key.
fn fetched(cfg: &Cfg, repo: &str, key: &str) -> Res<PathBuf> {
    let path = local(cfg, repo, key);
    if path.exists() {
        return Ok(path);
    }
    let lock = crate::fill_lock(cfg, repo, key);
    let _g = lock.lock().unwrap_or_else(|e| e.into_inner());
    if path.exists() {
        return Ok(path);
    }
    let resp = internal_get(cfg, &format!("{}/internal/packs/{key}", cfg.gateway), key).call()?;
    let tmp = path.with_extension("tmp");
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::io::copy(&mut resp.into_body().into_reader(), &mut std::fs::File::create(&tmp)?)?;
    if std::fs::metadata(&tmp)?.len() % 20 != 0 {
        std::fs::remove_file(&tmp).ok();
        return Err(format!("readable: {key} isn't a set of ids").into());
    }
    install(&tmp, &path)?;
    Ok(path)
}

/// Move a set written whole at `tmp` into place, and drop the sets this engine kept before it: one
/// a request still names is fetched again.
fn install(tmp: &Path, path: &Path) -> Res<()> {
    std::fs::rename(tmp, path)?;
    let Some(dir) = path.parent() else { return Ok(()) };
    let stale = std::time::Duration::from_secs(3600);
    for e in std::fs::read_dir(dir)?.flatten() {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > stale);
        if e.path() != path && old {
            std::fs::remove_file(e.path()).ok();
        }
    }
    Ok(())
}

/// A scan's reachable set, stored in R2 under `key` and kept on this engine's disk.
pub(crate) fn store(cfg: &Cfg, repo: &str, key: &str, set: &HashSet<ObjectId>) -> Res<()> {
    let mut ids: Vec<&ObjectId> = set.iter().collect();
    ids.sort_unstable();
    let path = local(cfg, repo, key);
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("tmp");
    {
        let mut w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
        for id in ids {
            std::io::Write::write_all(&mut w, id.as_bytes())?;
        }
        std::io::Write::flush(&mut w)?;
    }
    upload(cfg, key, &tmp)?;
    install(&tmp, &path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(b: u8) -> ObjectId {
        ObjectId::from_bytes_or_panic(&[b; 20])
    }

    #[test]
    fn a_sorted_set_finds_what_it_holds_and_nothing_else() {
        let mut set: Vec<u8> = Vec::new();
        for b in [1u8, 3, 5, 200] {
            set.extend_from_slice(id(b).as_bytes());
        }
        for b in [1u8, 3, 5, 200] {
            assert!(in_sorted(&set, id(b).as_bytes()), "{b}");
        }
        for b in [0u8, 2, 4, 6, 255] {
            assert!(!in_sorted(&set, id(b).as_bytes()), "{b}");
        }
        assert!(!in_sorted(&[], id(1).as_bytes()));
    }
}
