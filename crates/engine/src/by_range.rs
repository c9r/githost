//! A code read by id on a cold cache, answered by range (platform: a cold engine answers within
//! seconds, whatever the repository's size).
//!
//! A file at a commit is a handful of objects: the commit, a tree per directory on its path, and
//! the blob. With the repository's packs not in the cache, `View::of` downloaded every one of them
//! before reading those few; here each object is read from R2 by range through its pack's stored
//! index, deltas through ranged reads of their bases (ranged.rs `Store`), and nothing is filled.
//! Only the reads that name a path at a commit and walk no history come here: `blob`, `blobs`
//! and `contents` of a file, a page of `log`, `prefix` (commits by abbreviated ids: the packs'
//! indexes and a few headers), and a `commit`'s page (its diff against its first parent, up to
//! COMMIT_FILES files: on githost, 9.5 s to fill every pack for a diff of six). A directory's
//! listing sizes every entry, and everything else walks history, so those fill (code.rs `handle`).
//!
//! The answers are code.rs's, word for word. Whatever this can't answer the same way (an object
//! it couldn't find or read, a path written unusually) it leaves to the fill, which answers it.
//!
//! A fetch with haves is read the same way (`upload_pack`): what a client a few commits behind lacks
//! is a few thousand objects, near each other in the pack, read ahead a round of gets at a time
//! (ranged.rs `Store::prefetch`). Before, it waited for every listed pack to be filled whole: on
//! llvm, 40 s for a pack answered in 0.6 s once filled (githost.ai, 2026-12-17).

use gix::ObjectId;
use gix::bstr::ByteSlice;
use gix::objs::tree::EntryMode;
use serde_json::{Value, json};

use crate::api::{self, Out};
use crate::code::{INLINE, MAX_BLOB, MAX_BLOB_TEXT, MAX_BLOBS, MAX_BLOBS_TEXT, base64};
use crate::ranged::{self, Live, Store};
use crate::readable::{self, Judge, Readable};
use crate::{Cfg, Res, Using, adopt_local, cached, reclaim};

/// The actions read here when the cache doesn't hold every listed pack.
pub(crate) const ACTIONS: [&str; 6] = ["blob", "blobs", "commit", "contents", "log", crate::code::PREFIX];

/// The most ranged gets one read makes: a path of a few trees and a blob, each down its delta
/// chain, is tens. Past it (a pathological chain), the fill answers: one download, not minutes of
/// gets one after another.
const MOST_GETS: usize = 2_000;

/// `action` on `keys` by range → its answer, or None when the fill should answer it.
pub(crate) fn read(cfg: &Cfg, repo: &str, action: &str, o: &Value, keys: &[String]) -> Res<Option<Out>> {
    // A page of history from commits named, all parents: a file's history (`path`, `cursor`) and a
    // read at a `commit` fill.
    if action == "log" && ["path", "cursor", "commit"].iter().any(|k| o.get(k).is_some()) {
        return Ok(None);
    }
    let started = std::time::Instant::now();
    // Held while it reads: no pack it lists is deleted or evicted under it.
    let _using = Using::new(cfg, repo);
    // Rewritten since the list was read (as View::of skips them): what it alone held is gone.
    let keys: Vec<String> = keys.iter().filter(|k| cached(cfg, repo, k) || !reclaim::tombstone(cfg, repo, k).exists()).cloned().collect();
    let packs = match adopt_local(cfg, repo, &keys).and_then(|()| ranged::open(cfg, repo, &keys)) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("code {action} {repo}: packs not opened by range ({e}): filled instead");
            return Ok(None);
        }
    };
    let judge = match Readable::of(o)? {
        Some(r) => Some((Judge::of_packs(cfg, repo, &packs, &r)?, r.ids)),
        None => None,
    };
    if let Some((j, ids)) = &judge
        && let Some(id) = j.refused(ids)
    {
        return Ok(Some(Out::Json(404, json!({"error": readable::absent(id)}))));
    }
    let opened = started.elapsed();
    let gateway = ranged::Gateway(cfg);
    let most = if action == "commit" { COMMIT_GETS } else { MOST_GETS };
    let store = Store::new(packs, &gateway, &cfg.fill.1).most_gets(most);
    let out = match action {
        "blob" => blob(&store, o),
        "blobs" => blobs(&store, o),
        "commit" => commit(cfg, &store, o),
        "contents" => contents(&store, o),
        "log" => log(&store, o).map(Some),
        crate::code::PREFIX => prefix(&store, o, judge.as_ref().map(|(j, _)| j)).map(Some),
        _ => Ok(None),
    };
    let (gets, bytes) = store.cost();
    if let Some(f) = store.failure() {
        eprintln!("code {action} {repo}: a ranged read failed ({f}): filled instead");
        return Ok(None);
    }
    let out = out?;
    let how = if out.is_some() { "by range" } else { "filled instead" };
    eprintln!("code {action} {repo}: {how}, packs opened in {opened:?}, {gets} gets of {bytes} bytes, {:?} in all", started.elapsed());
    Ok(out)
}

/// The most files a commit's page reads by range: past them (a merge's first-parent diff can touch
/// thousands), the fill answers. Each is a blob or two, read a round of gets at a time.
const COMMIT_FILES: usize = 100;
/// The most gets a commit's page makes by range: its trees level by level, then its blobs, each a
/// round of gets at once (`Store::prefetch`). Past it, the fill answers, before the gets one after
/// another (60-120 ms each on githost.ai) would take longer than the fill.
const COMMIT_GETS: usize = 400;
/// The most bytes of objects a commit's page holds by range; past it, the fill answers.
const COMMIT_BYTES: usize = 32 << 20;

/// code.rs `commit`, word for word: its diff against its first parent. The objects it reads are
/// few and known before it runs: the commit, its parent, the trees where the two differ (a tree
/// diff enters no other), and the changed files' blobs. So they're read here by range, level by
/// level, into the object memory of an empty repository, and code.rs's own `commit` runs on that.
/// An object it wanted and this didn't read fails it, and the fill answers instead.
fn commit(cfg: &Cfg, store: &Store, o: &Value) -> Res<Option<Out>> {
    use gix::objs::Kind;
    let id = api::oid(o, "oid")?;
    let mut held = Held::default();
    // Another kind of object, or none here: the fill's answer (code.rs `at_another_kind`).
    if held.read(store, &id)? != Some(Kind::Commit) {
        return Ok(None);
    }
    let (tree, parent) = {
        let c = gix::objs::CommitRef::from_bytes(held.bytes(&id), gix::hash::Kind::Sha1)?;
        (c.tree(), c.parents().next())
    };
    let base = match parent {
        None => None,
        Some(p) => {
            if held.read(store, &p)? != Some(Kind::Commit) {
                return Ok(None);
            }
            Some(gix::objs::CommitRef::from_bytes(held.bytes(&p), gix::hash::Kind::Sha1)?.tree())
        }
    };
    // The trees where the two differ, a level at a time; the changed files' blobs as they're met.
    let mut level: Vec<(Option<ObjectId>, Option<ObjectId>)> = vec![(base, Some(tree))];
    let (mut blobs, mut files) = (Vec::new(), 0);
    while !level.is_empty() {
        let ids: Vec<ObjectId> = level.iter().flat_map(|(a, b)| [*a, *b]).flatten().collect();
        store.prefetch(&ids);
        let mut next = Vec::new();
        for (a, b) in level {
            let (Some(old), Some(new)) = (held.tree(store, a)?, held.tree(store, b)?) else { return Ok(None) };
            for (old, new) in paired(&old, &new) {
                if old == new {
                    continue;
                }
                let tree_of = |s: Side| s.filter(|(_, m)| m.is_tree()).map(|(i, _)| i);
                let (ta, tb) = (tree_of(old), tree_of(new));
                if ta.is_some() || tb.is_some() {
                    next.push((ta, tb));
                }
                let blob_of = |s: Side| s.filter(|(_, m)| m.is_blob() || m.is_link()).map(|(i, _)| i);
                let (ba, bb) = (blob_of(old), blob_of(new));
                if ba.is_some() || bb.is_some() || [old, new].iter().flatten().any(|(_, m)| m.is_commit()) {
                    files += 1;
                }
                blobs.extend([ba, bb].into_iter().flatten());
                if files > COMMIT_FILES {
                    return Ok(None);
                }
            }
        }
        level = next;
    }
    store.prefetch(&blobs);
    for b in &blobs {
        if held.read(store, b)?.is_none() || held.bytes > COMMIT_BYTES {
            return Ok(None);
        }
    }
    let mut g = api::open(&cfg.data.join(".by-range"))?;
    g.objects.set_object_memory(held.objects);
    match crate::code::commit(cfg, &g, o) {
        Ok(out) => Ok(Some(out)),
        Err(e) => {
            eprintln!("code commit by range: {e}: filled instead");
            Ok(None)
        }
    }
}

/// A tree's entries: each one's name, id and mode.
type Entries = Vec<(Vec<u8>, ObjectId, EntryMode)>;
/// One side of a name in two trees: its id and mode, or None where that tree has no entry.
type Side = Option<(ObjectId, EntryMode)>;

/// The objects a commit's page read by range, for an empty repository's object memory.
#[derive(Default)]
struct Held {
    objects: gix::odb::memory::Storage,
    bytes: usize,
}

impl Held {
    /// Read `id` into what's held → its kind; None: not here.
    fn read(&mut self, store: &Store, id: &ObjectId) -> Res<Option<gix::objs::Kind>> {
        if let Some((kind, _)) = self.objects.get(id) {
            return Ok(Some(*kind));
        }
        let mut buf = Vec::new();
        let Some(d) = store.find(id, &mut buf)? else { return Ok(None) };
        let kind = d.kind;
        self.bytes += d.data.len();
        self.objects.insert(*id, (kind, d.data.to_vec()));
        Ok(Some(kind))
    }

    /// The bytes of `id`, read already.
    fn bytes(&self, id: &ObjectId) -> &[u8] {
        self.objects.get(id).map_or(&[], |(_, b)| b.as_slice())
    }

    /// The entries of tree `id` (none for None) → None: not here, or not a tree.
    fn tree(&mut self, store: &Store, id: Option<ObjectId>) -> Res<Option<Entries>> {
        let Some(id) = id else { return Ok(Some(Vec::new())) };
        if self.read(store, &id)? != Some(gix::objs::Kind::Tree) {
            return Ok(None);
        }
        let t = gix::objs::TreeRef::from_bytes(self.bytes(&id), gix::hash::Kind::Sha1)?;
        Ok(Some(t.entries.iter().map(|e| (e.filename.to_vec(), e.oid.to_owned(), e.mode)).collect()))
    }
}

/// Two trees' entries paired by name: each name's (old, new) sides.
fn paired(old: &Entries, new: &Entries) -> Vec<(Side, Side)> {
    let mut by: std::collections::BTreeMap<&[u8], (Side, Side)> = std::collections::BTreeMap::new();
    for (n, i, m) in old {
        by.entry(n).or_default().0 = Some((*i, *m));
    }
    for (n, i, m) in new {
        by.entry(n).or_default().1 = Some((*i, *m));
    }
    by.into_values().collect()
}

/// Commits by abbreviated ids (code.rs `prefix_answer`): the candidates from each pack's index,
/// the first PREFIX_HEADERS of each, and their kinds read by range, a few gets. A cold engine
/// answered a short id's page only after filling every pack: on llvm, a download of gigabytes.
fn prefix(store: &Store, o: &Value, judge: Option<&Judge>) -> Res<Out> {
    crate::code::prefix_answer(
        o,
        |prefix| {
            let mut ids = Vec::new();
            for p in &store.packs {
                let mut found = 0..0;
                p.idx.lookup_prefix(prefix, Some(&mut found));
                ids.extend(found.take(crate::code::PREFIX_HEADERS).map(|i| p.idx.oid_at_index(i).to_owned()));
            }
            Ok(ids)
        },
        // A failed read fails the answer (the fill answers then): a candidate left out could
        // make an ambiguous prefix look unique.
        |id| Ok(gix::objs::FindHeader::try_header(store, id)?.map(|h| h.kind)),
        |id| judge.is_none_or(|j| j.holds(id)),
    )
}

/// The most ranged gets one fetch makes. A fetch 145 commits behind on githost (2,258 objects)
/// made 126, in rounds; past this, it's a client back after months, and the fill answers it.
const FETCH_GETS: usize = 1_000;

/// upload-pack of a fetch with haves on `keys`, by range → the request, unanswered, when the fill
/// should answer it (main.rs `upload_pack_from`: anything but a fetch with haves, a pack past its
/// bounds, a read that failed), before any byte of it is sent.
#[allow(clippy::too_many_arguments)]
pub(crate) fn upload_pack(cfg: &Cfg, repo: &str, keys: &[String], body: &[u8], v2: bool, tags: &str, not: Option<&str>, readable: Option<&Readable>, follow: bool, req: tiny_http::Request) -> Option<tiny_http::Request> {
    let started = std::time::Instant::now();
    // Held while it reads and answers: no pack it lists is deleted or evicted under it.
    let _using = Using::new(cfg, repo);
    // Rewritten since the list was read (as View::of skips them): what it alone held is gone.
    let keys: Vec<String> = keys.iter().filter(|k| cached(cfg, repo, k) || !reclaim::tombstone(cfg, repo, k).exists()).cloned().collect();
    let packs = match adopt_local(cfg, repo, &keys).and_then(|()| ranged::open(cfg, repo, &keys)) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("upload-pack {repo}: packs not opened by range ({e}): filled instead");
            return Some(req);
        }
    };
    let judge = match readable.map(|r| Judge::of_packs(cfg, repo, &packs, r).map(|j| (j, r.ids.clone()))).transpose() {
        Ok(j) => j,
        Err(e) => {
            eprintln!("upload-pack {repo}: readable not judged by range ({e}): filled instead");
            return Some(req);
        }
    };
    let opened = started.elapsed();
    let gateway = ranged::Gateway(cfg);
    let store = Store::new(packs, &gateway, &cfg.fill.1).most_gets(FETCH_GETS);
    crate::upload_pack_from(cfg, &store, &crate::Objects::Range(&store, opened), repo, body, v2, tags, not, judge.as_ref(), follow, req)
}

/// Whether an upload-pack body says what the client has: only a fetch with haves is read by range.
pub(crate) fn has_haves(body: &[u8]) -> bool {
    body.windows(5).any(|w| w == b"have ")
}

/// A page of history (api.rs `log`), its commits read by range under the same caps: search's walk
/// of a repository's history a page at a time (plat-git) filled the whole of it first, 40 s on
/// llvm, and was then refused at the caps anyway. Commits lie together in a pack, newest first,
/// so a page is a few gets read ahead.
fn log(store: &Store, o: &Value) -> Res<Out> {
    let caps = Counted { store, started: std::time::Instant::now(), read: 0.into(), hit: None.into() };
    let page = api::log_page(&caps, store, o);
    if let Some(cap) = caps.hit.get() {
        let what = "listing this page of history";
        eprintln!("{what}: over the {cap:?} cap after {} commits, {:?}, by range", caps.read.get(), caps.started.elapsed());
        return Ok(Out::Json(422, crate::code::timeout_json(what, (cap, api::LOG_TIME, api::LOG_COMMITS, caps.read.get(), caps.started.elapsed()), api::LOG_ADVICE)));
    }
    Ok(Out::Json(200, Value::Array(page?)))
}

/// A store whose commit reads count against the log's caps (code.rs `Caps`, over the cache).
struct Counted<'a> {
    store: &'a Store<'a>,
    started: std::time::Instant,
    read: std::cell::Cell<usize>,
    hit: std::cell::Cell<Option<crate::code::Cap>>,
}

impl gix::objs::Find for Counted<'_> {
    fn try_find<'b>(&self, id: &gix::oid, buffer: &'b mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'b>>> {
        let over = if self.started.elapsed() > api::LOG_TIME {
            Some(crate::code::Cap::Time)
        } else if self.read.get() >= api::LOG_COMMITS {
            Some(crate::code::Cap::Commits)
        } else {
            None
        };
        if let Some(cap) = self.hit.get().or(over) {
            self.hit.set(Some(cap));
            return Err(gix::error::Message::from(format!("over the log's {cap:?} cap")).into());
        }
        let found = Live::find(self.store, id, buffer)?;
        if found.as_ref().is_some_and(|d| d.kind == gix::objs::Kind::Commit) {
            self.read.set(self.read.get() + 1);
        }
        Ok(found)
    }
}

/// What a path at a commit names here.
enum At {
    /// An answer already: the commit's id is another kind of object (code.rs `at_another_kind`).
    Answered(Out),
    /// No entry at the path.
    Nothing,
    /// The entry: its id and mode.
    Entry(ObjectId, EntryMode),
}

/// The root tree of the commit `o` names, or the answer for a `commit` that's another object
/// here; None: not here, or not readable as one.
fn root(store: &Store, o: &Value) -> Res<Option<Result<ObjectId, Out>>> {
    let commit = api::oid(o, "commit")?;
    let Some(h) = store.header_of(&commit)? else { return Ok(None) };
    if h.kind != gix::object::Kind::Commit {
        // In the words of an id not here, as code.rs `at_another_kind` answers.
        return Ok(Some(Err(Out::Json(404, json!({"error": format!("no object {commit} in this repository: it was never pushed here, or it's gone")})))));
    }
    let mut buf = Vec::new();
    let Some(data) = store.find(&commit, &mut buf)? else { return Ok(None) };
    Ok(gix::objs::CommitRefIter::from_bytes(data.data, gix::hash::Kind::Sha1).tree_id().ok().map(Ok))
}

/// The entry at `path` under `tree`; None: a tree on the way isn't here, or `path` isn't one
/// gix's lookup (`lookup_entry_by_path`) reads component by component as written.
fn lookup(store: &Store, tree: ObjectId, path: &str) -> Res<Option<At>> {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.iter().any(|p| p.is_empty() || *p == "." || *p == "..") {
        return Ok(None);
    }
    let mut at = tree;
    let mut buf = Vec::new();
    for (i, part) in parts.iter().enumerate() {
        let Some(data) = store.find(&at, &mut buf)? else { return Ok(None) };
        if data.kind != gix::object::Kind::Tree {
            return Ok(None);
        }
        let mut found = None;
        for e in gix::objs::TreeRefIter::from_bytes(data.data, gix::hash::Kind::Sha1) {
            let Ok(e) = e else { return Ok(None) };
            if e.filename == part.as_bytes().as_bstr() {
                found = Some((e.oid.to_owned(), e.mode));
                break;
            }
        }
        let Some((id, mode)) = found else { return Ok(Some(At::Nothing)) };
        if i + 1 == parts.len() {
            return Ok(Some(At::Entry(id, mode)));
        }
        if !mode.is_tree() {
            return Ok(Some(At::Nothing));
        }
        at = id;
    }
    Ok(None)
}

/// The path `o` names at its commit.
fn at(store: &Store, o: &Value, path: &str) -> Res<Option<At>> {
    match root(store, o)? {
        None => Ok(None),
        Some(Err(out)) => Ok(Some(At::Answered(out))),
        Some(Ok(tree)) => lookup(store, tree, path),
    }
}

/// `id`'s size and bytes; None: not here.
fn size_of(store: &Store, id: &ObjectId) -> Res<Option<u64>> {
    Ok(store.header_of(id)?.map(|h| h.size))
}

fn bytes_of(store: &Store, id: &ObjectId) -> Res<Option<Vec<u8>>> {
    let mut buf = Vec::new();
    Ok(store.find(id, &mut buf)?.map(|d| d.data.to_vec()))
}

/// api.rs `blob`.
fn blob(store: &Store, o: &Value) -> Res<Option<Out>> {
    let path = api::clean_path(o);
    let (id, mode) = match at(store, o, &path)? {
        None => return Ok(None),
        Some(At::Answered(out)) => return Ok(Some(out)),
        Some(At::Nothing) => return Ok(Some(api::not_found("file"))),
        Some(At::Entry(id, mode)) => (id, mode),
    };
    if !(mode.is_blob() || mode.is_link()) {
        return Ok(Some(api::not_found("file")));
    }
    let Some(size) = size_of(store, &id)? else { return Ok(None) };
    if size > MAX_BLOB {
        return Ok(Some(Out::Json(413, json!({"error": "blob too large", "size": size, "oid": id.to_string()}))));
    }
    // A large read counts against the builds' memory until it's answered (flight.rs), as api.rs's.
    let permit = match crate::flight::blob_permit(size, false) {
        Ok(p) => p,
        Err(busy) => return Ok(Some(api::busy_answer(&busy))),
    };
    let Some(mut data) = bytes_of(store, &id)? else { return Ok(None) };
    let size = data.len();
    let n = o.get("head").and_then(Value::as_u64).map_or(size, |h| (h as usize).min(size));
    data.truncate(n);
    Ok(Some(Out::Blob { data, oid: id.to_string(), size, permit }))
}

/// code.rs `contents`, of a file, a symlink or a submodule; a directory's is the fill's.
fn contents(store: &Store, o: &Value) -> Res<Option<Out>> {
    let path = api::clean_path(o);
    if path.is_empty() {
        return Ok(None);
    }
    let (id, mode) = match at(store, o, &path)? {
        None => return Ok(None),
        Some(At::Answered(out)) => return Ok(Some(out)),
        Some(At::Nothing) => return Ok(Some(api::not_found("path"))),
        Some(At::Entry(id, mode)) => (id, mode),
    };
    let name = path.rsplit('/').next().unwrap_or("").to_owned();
    if mode.is_tree() {
        return Ok(None);
    }
    if mode.is_commit() {
        return Ok(Some(Out::Json(200, json!({"type": "submodule", "name": name, "path": path, "oid": id.to_string()}))));
    }
    let Some(size) = size_of(store, &id)? else { return Ok(None) };
    let mut v = json!({"type": if mode.is_link() { "symlink" } else { "file" }, "name": name, "path": path,
        "oid": id.to_string(), "mode": api::mode_str(mode), "size": size});
    if size <= INLINE || mode.is_link() {
        let Some(data) = bytes_of(store, &id)? else { return Ok(None) };
        if mode.is_link() {
            v["target"] = json!(data.to_str_lossy());
        }
        v["content"] = json!(base64(&data));
    }
    Ok(Some(Out::Json(200, v)))
}

/// code.rs `blobs`. Its `commit` isn't checked for another kind there (a failed read): the fill's.
fn blobs(store: &Store, o: &Value) -> Res<Option<Out>> {
    let paths: Vec<String> = o
        .get("paths")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(|p| p.trim_matches('/').to_owned()).collect())
        .unwrap_or_default();
    if paths.len() > MAX_BLOBS {
        return Ok(Some(Out::Json(422, json!({"error": format!("at most {MAX_BLOBS} paths")}))));
    }
    let tree = match root(store, o)? {
        Some(Ok(tree)) => tree,
        _ => return Ok(None),
    };
    let mut total = 0usize;
    let mut files = Vec::with_capacity(paths.len());
    for path in paths {
        let e = if path.is_empty() {
            At::Nothing
        } else {
            match lookup(store, tree, &path)? {
                Some(at) => at,
                None => return Ok(None),
            }
        };
        let id = match e {
            At::Entry(id, mode) if mode.is_blob() => id,
            _ => {
                files.push(json!({"path": path, "oid": null}));
                continue;
            }
        };
        let Some(size) = size_of(store, &id)? else { return Ok(None) };
        let size = size as usize;
        if size > MAX_BLOB_TEXT || total + size > MAX_BLOBS_TEXT {
            files.push(json!({"path": path, "oid": id.to_string(), "text": null}));
            continue;
        }
        total += size;
        let Some(data) = bytes_of(store, &id)? else { return Ok(None) };
        files.push(json!({"path": path, "oid": id.to_string(), "text": data.to_str_lossy()}));
    }
    Ok(Some(Out::Json(200, json!({ "files": files }))))
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::json;

    use crate::upload_bench::{Net, gateway};
    use crate::{Cfg, View, cached, code};

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git").arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@t.invalid"]).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    }

    /// Bytes that don't compress.
    fn noise(n: usize, seed: u64) -> Vec<u8> {
        let mut x = seed;
        (0..n).map(|_| { x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407); (x >> 33) as u8 }).collect()
    }

    /// A file at a commit on a cold cache is read by range, nothing filled, and answered as the
    /// filled cache answers it: files deltified against older ones, a file past INLINE, a symlink,
    /// a submodule, paths that aren't there, a commit id that's a tree's, an id not readable.
    #[test]
    fn a_file_read_cold_by_range_is_answered_as_the_fill_answers_it() {
        let root = std::env::temp_dir().join(format!("by-range-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let src = root.join("src");
        std::fs::create_dir_all(src.join("a/b")).unwrap();
        git(&src, &["init", "-q"]);
        let text: String = (0..2000).map(|i| format!("line {i}\n")).collect();
        for i in 0..4 {
            std::fs::write(src.join("a/b/text.txt"), format!("{text}change {i}\n")).unwrap();
            std::fs::write(src.join("top.md"), format!("# top {i}\n")).unwrap();
            git(&src, &["add", "."]);
            git(&src, &["commit", "-qm", &format!("c{i}")]);
        }
        std::fs::write(src.join("a/big.bin"), noise((1 << 20) + 5000, 7)).unwrap();
        std::os::unix::fs::symlink("b/text.txt", src.join("a/link")).unwrap();
        git(&src, &["add", "."]);
        git(&src, &["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", "1".repeat(40))]);
        git(&src, &["commit", "-qm", "last"]);
        git(&src, &["repack", "-adfq"]);
        let tip = git(&src, &["rev-parse", "HEAD"]);
        let first = git(&src, &["rev-list", "--max-parents=0", "HEAD"]);
        let tree = git(&src, &["rev-parse", "HEAD^{tree}"]);
        let pack = std::fs::read_dir(src.join(".git/objects/pack")).unwrap().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == "pack")).unwrap();
        let remote = root.join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        std::fs::copy(&pack, remote.join("r_p0.pack")).unwrap();
        std::fs::copy(pack.with_extension("idx"), remote.join("r_p0.idx")).unwrap();
        let gets = Arc::new(AtomicUsize::new(0));
        let url = gateway(remote, Net { rtt: std::time::Duration::ZERO, mbps: None }, gets.clone());
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys = vec!["r/p0.pack".to_owned()];
        let at = |commit: &str, more: serde_json::Value| {
            let mut o = json!({"repo": "r", "packs": keys, "commit": commit});
            o.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            o
        };
        let calls = [
            ("blob", at(&tip, json!({"path": "a/b/text.txt"}))),
            ("blob", at(&first, json!({"path": "/a/b/text.txt/"}))),
            ("blob", at(&tip, json!({"path": "a/b/text.txt", "head": 100}))),
            ("blob", at(&tip, json!({"path": "a/big.bin"}))),
            ("blob", at(&tip, json!({"path": "a/link"}))),
            ("blob", at(&tip, json!({"path": "a/b"}))),
            ("blob", at(&tip, json!({"path": "a/nothing"}))),
            ("blob", at(&tip, json!({"path": "top.md/x"}))),
            ("blob", at(&tree, json!({"path": "top.md"}))),
            ("contents", at(&tip, json!({"path": "a/b/text.txt"}))),
            ("contents", at(&tip, json!({"path": "a/big.bin"}))),
            ("contents", at(&tip, json!({"path": "a/link"}))),
            ("contents", at(&tip, json!({"path": "sub"}))),
            ("contents", at(&tip, json!({"path": "a/none"}))),
            ("contents", at(&tree, json!({"path": "top.md"}))),
            ("blobs", at(&tip, json!({"paths": ["top.md", "a/b/text.txt", "a/big.bin", "a/link", "sub", "", "a", "gone"]}))),
            ("blob", at(&tip, json!({"path": "top.md", "readable": {"fresh": [], "ids": [tip]}}))),
            // Abbreviated ids: a commit's, a tree's (no commit), none, and one not readable.
            ("prefix", json!({"repo": "r", "packs": keys, "prefixes": [&tip[..7], &tree[..9], "0000000"]})),
            ("prefix", json!({"repo": "r", "packs": keys, "prefixes": [&first[..12]], "readable": {"fresh": [], "ids": []}})),
        ];
        let answer = |action: &str, o: &serde_json::Value| format!("{:?}", code::handle(&cfg, action, &serde_json::to_vec(o).unwrap(), None));
        // The first read of all by an id the Repo DO couldn't vouch for, in a pack listed since the
        // last scan: judged by that pack's index, which this read is the first to fetch.
        let by_id = serde_json::to_vec(&at(&tip, json!({"path": "top.md", "readable": {"fresh": keys, "ids": [tip]}}))).unwrap();
        let empty = Cfg { data: root.join("empty"), ..crate::upload_tests::cfg(&url) };
        let first_of_all = format!("{:?}", code::handle(&empty, "blob", &by_id, None));
        assert!(first_of_all.contains("Blob"), "{first_of_all}");
        assert!(!cached(&empty, "r", "r/p0.pack"), "nothing filled");
        let cold: Vec<String> = calls.iter().map(|(a, o)| answer(a, o)).collect();
        assert!(!cached(&cfg, "r", "r/p0.pack"), "nothing filled");
        let got = gets.load(Ordering::Relaxed);
        assert!(got > 1, "read by range: {got} gets");
        drop(View::of(&cfg, "r", &keys).unwrap());
        assert!(cached(&cfg, "r", "r/p0.pack"));
        for ((action, o), cold) in calls.iter().zip(&cold) {
            assert_eq!(cold, &answer(action, o), "{action} {o}");
        }
        assert!(cold[0].contains("Blob") && cold[9].contains("\"content\"") && cold[16].contains("Json(404"), "{cold:?}");
        assert!(cold[17].contains(&format!("Array [String(\"{tip}\")]")) && cold[18].contains("Array []"), "{:?}", &cold[17..]);
        std::fs::remove_dir_all(&root).ok();
    }
}
