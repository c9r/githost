//! A receive's view of the packs its cache doesn't hold: their indexes, and the objects it reads,
//! by range.
//!
//! A receive used to fill the cache first (`ensure_packs`): on a cold Container a push downloaded
//! the whole repository, and every other push waited on the fill locks (25 pushes at once after a
//! cold start took a median 26.6 s, against 1.3 s warm, on a 1.2 GB repository). It needs much less:
//! each listed pack's index, to answer "is this object stored", and the few objects its checks read
//! (tips, the trees along changed paths, a protected ref's ancestry). So a pack the cache lacks is
//! opened here: its index comes from R2, stored beside the pack by whoever stored the pack
//! (`<repo>/<id>.idx`, a few percent of the pack, fetched once per Container), and its objects are
//! read with ranged gets at the index's offsets. Nothing here fills the pack cache; fetches, merges
//! and maintenance still do when they need whole packs.
//!
//! A pack stored before indexes were has none in R2: the first receive that needs it fills it whole
//! and stores its index (`open`), so no later cold start pays for it again.

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use gix::objs::Kind;
use gix_pack::data::entry::Header;

use super::{Cfg, Res, fill_lock, internal_get, listed_index, objects_dir, reclaim, upload};

/// Reads of packs in R2, by range.
pub(crate) trait Ranges: Sync {
    /// Bytes `start..end` of the pack under `key`, fewer when it ends first, and its length.
    fn read(&self, key: &str, start: u64, end: u64) -> Res<(Vec<u8>, u64)>;
}

/// What one get reads at least, aligned: git writes a pack's commits together, then its trees, so
/// what a walk reads next is often here already.
const BLOCK: u64 = 64 << 10;

/// Most blocks one get reads ahead. A pack's read-ahead doubles with each get, so a long walk (an
/// unrelated force push's ancestry) costs gets that grow with the log of what it reads, not with it.
const AHEAD_MAX: u64 = 64;

/// Most bytes of blocks, and of decoded objects, that one receive keeps.
const KEPT: usize = 16 << 20;

/// Longest delta chain followed: far past what git or a repack writes (50).
const MAX_DEPTH: usize = 4096;

/// Indexes fetched at once.
const FETCHES: usize = 8;

/// Cached indexes of packs no receive listed for this long are deleted.
const INDEX_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 3600);

/// One listed pack.
pub(crate) struct Pack {
    key: String,
    pub(crate) idx: gix_pack::index::File,
    /// Its file in the cache; None: read from R2.
    file: Option<PathBuf>,
    /// The pack's length, once a read has told it.
    len: OnceLock<u64>,
    /// Blocks the next get reads ahead.
    ahead: AtomicU64,
}

impl Pack {
    pub(crate) fn new(key: &str, idx: gix_pack::index::File, file: Option<PathBuf>) -> Self {
        Pack { key: key.to_owned(), idx, file, len: OnceLock::new(), ahead: AtomicU64::new(0) }
    }
}

type Object = (Kind, Arc<Vec<u8>>);

/// Values kept up to KEPT bytes, the oldest dropped first.
struct Kept<V> {
    map: HashMap<(usize, u64), V>,
    order: VecDeque<((usize, u64), usize)>,
    bytes: usize,
}

impl<V> Default for Kept<V> {
    fn default() -> Self {
        Kept { map: HashMap::new(), order: VecDeque::new(), bytes: 0 }
    }
}

impl<V: Clone> Kept<V> {
    fn put(&mut self, at: (usize, u64), v: V, size: usize) {
        if size > KEPT / 4 || self.map.contains_key(&at) {
            return;
        }
        self.map.insert(at, v);
        self.order.push_back((at, size));
        self.bytes += size;
        while self.bytes > KEPT {
            let Some((old, n)) = self.order.pop_front() else { break };
            self.map.remove(&old);
            self.bytes -= n;
        }
    }
}

/// The listed packs as one object database.
pub(crate) struct Store<'a> {
    pub(crate) packs: Vec<Pack>,
    ranges: &'a dyn Ranges,
    blocks: Mutex<Kept<Arc<Vec<u8>>>>,
    objects: Mutex<Kept<Object>>,
    gets: AtomicUsize,
    got: AtomicU64,
    /// The first read that failed (`failure`).
    failure: OnceLock<String>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl<'a> Store<'a> {
    pub(crate) fn new(packs: Vec<Pack>, ranges: &'a dyn Ranges) -> Self {
        Store { packs, ranges, blocks: Mutex::default(), objects: Mutex::default(), gets: AtomicUsize::new(0), got: AtomicU64::new(0), failure: OnceLock::new() }
    }

    /// Ranged gets made so far, and the bytes they read.
    pub(crate) fn cost(&self) -> (usize, u64) {
        (self.gets.load(Ordering::Relaxed), self.got.load(Ordering::Relaxed))
    }

    /// The first stored object that couldn't be read. The checks take a failed read for an answer
    /// (an ancestry walk that breaks off says "force push"): true enough of a local file that can't
    /// be read, but a get can fail by itself, so a receive whose reads failed fails whole.
    pub(crate) fn failure(&self) -> Option<&str> {
        self.failure.get().map(String::as_str)
    }

    fn failed(&self, id: &gix::oid, e: &dyn std::error::Error) -> gix::Error {
        let m = format!("{id} unreadable: {e}");
        self.failure.get_or_init(|| m.clone());
        gix::error::Message::from(m).into()
    }

    /// The pack and offset holding `id`, in list order.
    fn locate(&self, id: &gix::oid) -> Option<(usize, u64)> {
        self.packs.iter().enumerate().find_map(|(p, pack)| pack.idx.lookup(id).map(|e| (p, pack.idx.pack_offset_at_index(e))))
    }

    /// Bytes `start..end` of pack `p`, fewer when the pack ends first.
    fn bytes(&self, p: usize, start: u64, end: u64) -> Res<Vec<u8>> {
        let pack = &self.packs[p];
        if let Some(path) = &pack.file {
            let f = std::fs::File::open(path)?;
            let len = f.metadata()?.len();
            pack.len.get_or_init(|| len);
            let mut out = vec![0; usize::try_from(end.min(len).saturating_sub(start))?];
            f.read_exact_at(&mut out, start)?;
            return Ok(out);
        }
        let end = pack.len.get().map_or(end, |l| end.min(*l));
        if end <= start {
            return Ok(Vec::new());
        }
        let (first, last) = (start / BLOCK, (end - 1) / BLOCK);
        let cut = |bytes: &[u8], from: u64| -> Vec<u8> {
            let at = |o: u64| usize::try_from(o - from).unwrap_or(usize::MAX).min(bytes.len());
            bytes[at(start)..at(end)].to_vec()
        };
        {
            let k = lock(&self.blocks);
            let held: Option<Vec<_>> = (first..=last).map(|b| k.map.get(&(p, b)).cloned()).collect();
            if let Some(held) = held {
                drop(k);
                let all: Vec<u8> = held.iter().flat_map(|b| b.iter().copied()).collect();
                return Ok(cut(&all, first * BLOCK));
            }
        }
        let ahead = pack.ahead.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |a| Some((a * 2).clamp(1, AHEAD_MAX))).unwrap_or(0);
        let from = first * BLOCK;
        let (bytes, len) = self.ranges.read(&pack.key, from, (last + 1 + ahead) * BLOCK)?;
        self.gets.fetch_add(1, Ordering::Relaxed);
        self.got.fetch_add(bytes.len() as u64, Ordering::Relaxed);
        let len = *pack.len.get_or_init(|| len);
        if from + (bytes.len() as u64) < end.min(len) {
            return Err(format!("{}: {} bytes at {from}, of {len}", pack.key, bytes.len()).into());
        }
        let mut k = lock(&self.blocks);
        for (i, b) in bytes.chunks(BLOCK as usize).enumerate() {
            let at = from + i as u64 * BLOCK;
            // A short block is whole only when the pack ends in it.
            if b.len() as u64 == BLOCK || at + b.len() as u64 == len {
                k.put((p, first + i as u64), Arc::new(b.to_vec()), b.len());
            }
        }
        drop(k);
        Ok(cut(&bytes, from))
    }

    /// The entry at `offset` of pack `p`, and the first `most` bytes of its data, inflated.
    fn entry(&self, (p, offset): (usize, u64), most: u64) -> Res<(gix_pack::data::Entry, Vec<u8>)> {
        // An entry's length isn't in the index. Deflate rarely makes data longer, so its inflated
        // size bounds what to read; a client may have deflated it badly, so more is read if not.
        let mut want = 4 << 10;
        loop {
            let bytes = self.bytes(p, offset, offset + want)?;
            let whole = (bytes.len() as u64) < want;
            let e = gix_pack::data::Entry::from_bytes(&bytes, offset, gix::hash::Kind::Sha1)?;
            let size = e.decompressed_size.min(most);
            let mut out = Vec::new();
            let read = flate2::read::ZlibDecoder::new(bytes.get(e.header_size()..).unwrap_or_default()).take(size).read_to_end(&mut out);
            if out.len() as u64 == size {
                return Ok((e, out));
            }
            if whole {
                return Err(format!("{}: entry at {offset} inflates to {} of {size} bytes: {read:?}", self.packs[p].key, out.len()).into());
            }
            want = (want * 2).max(size + size / 1024 + 64);
        }
    }

    /// Where a delta's base is: None when the entry isn't a delta.
    fn base(&self, (p, offset): (usize, u64), e: &gix_pack::data::Entry) -> Res<Option<(usize, u64)>> {
        match e.header {
            // Checked: a distance past the pack's start would wrap.
            Header::OfsDelta { base_distance } => Ok(Some((p, offset.checked_sub(base_distance).filter(|b| *b < offset && *b >= 12).ok_or("bad delta distance")?))),
            Header::RefDelta { base_id } => Ok(Some(self.locate(&base_id).ok_or_else(|| format!("delta base {base_id} isn't stored"))?)),
            _ => Ok(None),
        }
    }

    /// The object at `at`, its deltas applied.
    fn object(&self, mut at: (usize, u64)) -> Res<Object> {
        let mut deltas = Vec::new();
        let (kind, mut data) = loop {
            if let Some(o) = lock(&self.objects).map.get(&at) {
                break o.clone();
            }
            if deltas.len() > MAX_DEPTH {
                return Err("delta chain too long".into());
            }
            let (e, data) = self.entry(at, u64::MAX)?;
            match self.base(at, &e)? {
                Some(base) => {
                    deltas.push((at, data));
                    at = base;
                }
                None => {
                    let o = (e.header.as_kind().ok_or("bad entry")?, Arc::new(data));
                    lock(&self.objects).put(at, o.clone(), o.1.len());
                    break o;
                }
            }
        };
        while let Some((at, delta)) = deltas.pop() {
            data = Arc::new(apply_delta(&data, &delta)?);
            lock(&self.objects).put(at, (kind, data.clone()), data.len());
        }
        Ok((kind, data))
    }

    /// The object's kind and size, from its entries' first bytes: a blob past a cap is never read.
    fn header(&self, mut at: (usize, u64)) -> Res<gix::objs::Header> {
        let mut size = None;
        for _ in 0..=MAX_DEPTH {
            // A delta begins with its base's size and its own, at most 10 bytes each.
            let (e, head) = self.entry(at, 20)?;
            match self.base(at, &e)? {
                Some(base) => {
                    if size.is_none() {
                        size = Some(varint(&head, varint(&head, 0)?.1)?.0);
                    }
                    at = base;
                }
                None => return Ok(gix::objs::Header { kind: e.header.as_kind().ok_or("bad entry")?, size: size.unwrap_or(e.decompressed_size) }),
            }
        }
        Err("delta chain too long".into())
    }
}

/// What receive's checks read the listed packs through (protect.rs `Both`): the cache's own object
/// database when it holds them all, else a `Store`.
pub(crate) trait Live {
    /// Whether a listed pack holds `id`, without looking for packs that arrived since.
    fn holds(&self, id: &gix::oid) -> bool;
    fn find<'b>(&self, id: &gix::oid, buffer: &'b mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'b>>>;
    fn header_of(&self, id: &gix::oid) -> gix::Result<Option<gix::objs::Header>>;
}

impl Live for gix::odb::Handle {
    fn holds(&self, id: &gix::oid) -> bool {
        self.exists_without_refresh(id)
    }
    fn find<'b>(&self, id: &gix::oid, buffer: &'b mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'b>>> {
        gix::objs::Find::try_find(self, id, buffer)
    }
    fn header_of(&self, id: &gix::oid) -> gix::Result<Option<gix::objs::Header>> {
        gix::objs::FindHeader::try_header(self, id)
    }
}

impl Live for Store<'_> {
    fn holds(&self, id: &gix::oid) -> bool {
        self.locate(id).is_some()
    }
    fn find<'b>(&self, id: &gix::oid, buffer: &'b mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'b>>> {
        let Some(at) = self.locate(id) else { return Ok(None) };
        let (kind, data) = self.object(at).map_err(|e| self.failed(id, &*e))?;
        buffer.clear();
        buffer.extend_from_slice(&data);
        Ok(Some(gix::objs::Data::new(buffer, kind, gix::hash::Kind::Sha1)))
    }
    fn header_of(&self, id: &gix::oid) -> gix::Result<Option<gix::objs::Header>> {
        let Some(at) = self.locate(id) else { return Ok(None) };
        Ok(Some(self.header(at).map_err(|e| self.failed(id, &*e))?))
    }
}

/// A delta's leading varint at `at`, and where it ends.
fn varint(d: &[u8], mut at: usize) -> Res<(u64, usize)> {
    let (mut v, mut shift) = (0u64, 0);
    loop {
        let b = *d.get(at).ok_or("truncated delta")?;
        at += 1;
        v |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            return Ok((v, at));
        }
        shift += 7;
        if shift > 63 {
            return Err("bad delta size".into());
        }
    }
}

/// `delta` applied to `base` (git's pack delta format: two sizes, then copy and insert ops).
pub(crate) fn apply_delta(base: &[u8], delta: &[u8]) -> Res<Vec<u8>> {
    let (src, mut at) = varint(delta, 0)?;
    if src != base.len() as u64 {
        return Err(format!("delta base is {} bytes, expected {src}", base.len()).into());
    }
    let (size, next) = varint(delta, at)?;
    at = next;
    let mut out = Vec::with_capacity(usize::try_from(size)?);
    while at < delta.len() {
        let op = delta[at];
        at += 1;
        if op & 0x80 != 0 {
            let (mut off, mut len) = (0usize, 0usize);
            for i in 0..4 {
                if op & (1 << i) != 0 {
                    off |= usize::from(*delta.get(at).ok_or("truncated delta")?) << (8 * i);
                    at += 1;
                }
            }
            for i in 0..3 {
                if op & (0x10 << i) != 0 {
                    len |= usize::from(*delta.get(at).ok_or("truncated delta")?) << (8 * i);
                    at += 1;
                }
            }
            if len == 0 {
                len = 0x10000;
            }
            out.extend_from_slice(base.get(off..off + len).ok_or("delta copies past its base")?);
        } else if op != 0 {
            let n = usize::from(op);
            out.extend_from_slice(delta.get(at..at + n).ok_or("truncated delta")?);
            at += n;
        } else {
            return Err("bad delta op".into());
        }
    }
    if out.len() as u64 != size {
        return Err(format!("delta made {} bytes, expected {size}", out.len()).into());
    }
    Ok(out)
}

/// Ranged gets through the gateway's /internal, one R2 get each.
pub(crate) struct Gateway<'a>(pub(crate) &'a Cfg);

impl Ranges for Gateway<'_> {
    fn read(&self, key: &str, start: u64, end: u64) -> Res<(Vec<u8>, u64)> {
        let get = || internal_get(self.0, &format!("{}/internal/packs/{key}", self.0.gateway), key).header("range", format!("bytes={start}-{}", end - 1)).call();
        // Once more on a failure that may pass: one get in hundreds shouldn't cost the push.
        let resp = match get() {
            Err(ureq::Error::StatusCode(s)) if s < 500 => return Err(ureq::Error::StatusCode(s).into()),
            Err(_) => get()?,
            Ok(r) => r,
        };
        // `bytes <first>-<last>/<length>`.
        let range = resp.headers().get("content-range").and_then(|v| v.to_str().ok()).ok_or("a ranged get without a content-range")?;
        let len = range.strip_prefix(&format!("bytes {start}-")).and_then(|r| r.split_once('/')).and_then(|(_, l)| l.parse().ok()).ok_or_else(|| format!("content-range {range}, asked from {start}"))?;
        let mut out = Vec::new();
        resp.into_body().into_reader().take(end - start).read_to_end(&mut out)?;
        Ok((out, len))
    }
}

/// Where the index of the pack under `key` (`<repo>/<id>.pack`) is stored: beside it.
fn index_key(key: &str) -> Option<String> {
    Some(format!("{}.idx", key.strip_suffix(".pack")?))
}

/// Store the index at `idx` of the pack under `key`. Best effort: without it, the next cold
/// receive fills that pack whole and tries again.
pub(crate) fn store_index(cfg: &Cfg, key: &str, idx: &Path) {
    let Some(k) = index_key(key) else { return };
    if let Err(e) = upload(cfg, &k, idx) {
        eprintln!("index of {key}: not stored: {e}");
    }
}

fn index_dir(cfg: &Cfg, repo: &str) -> PathBuf {
    cfg.data.join(repo).join("indexes")
}

/// The index of the pack under `key`, from the cache or R2. None: R2 has none.
fn index(cfg: &Cfg, repo: &str, key: &str) -> Res<Option<gix_pack::index::File>> {
    let Some(k) = index_key(key) else { return Ok(None) };
    let path = index_dir(cfg, repo).join(k.replace('/', "_"));
    let held = || -> Option<gix_pack::index::File> {
        let f = gix_pack::index::File::at(&path, gix::hash::Kind::Sha1).ok()?;
        // Used now: the sweep counts its age from here.
        std::fs::File::options().append(true).open(&path).and_then(|f| f.set_modified(std::time::SystemTime::now())).ok();
        Some(f)
    };
    if let Some(f) = held() {
        return Ok(Some(f));
    }
    let l = fill_lock(cfg, repo, &k);
    let _g = lock(&l);
    if let Some(f) = held() {
        return Ok(Some(f));
    }
    let resp = match internal_get(cfg, &format!("{}/internal/packs/{k}", cfg.gateway), &k).call() {
        Ok(r) => r,
        Err(ureq::Error::StatusCode(404)) => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    std::fs::create_dir_all(index_dir(cfg, repo))?;
    let part = path.with_extension("part");
    std::io::copy(&mut resp.into_body().into_reader(), &mut std::fs::File::create(&part)?)?;
    let f = gix_pack::index::File::at(&part, gix::hash::Kind::Sha1)?;
    f.verify_checksum(&mut gix::progress::Discard, &std::sync::atomic::AtomicBool::new(false)).map_err(|e| format!("index {k}: {e}"))?;
    std::fs::rename(&part, &path)?;
    Ok(Some(f))
}

/// Delete the cached indexes no receive has used for INDEX_MAX_AGE (packs since merged away, or
/// filled). An open one keeps its mapping.
fn sweep(cfg: &Cfg, repo: &str) {
    for e in std::fs::read_dir(index_dir(cfg, repo)).into_iter().flatten().flatten() {
        if e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > INDEX_MAX_AGE) {
            std::fs::remove_file(e.path()).ok();
        }
    }
}

/// Run `f` on each of `keys`, FETCHES at a time → the answers in order.
fn each<T: Send>(keys: &[&String], f: impl Fn(&str) -> T + Sync) -> Vec<T> {
    let next = AtomicUsize::new(0);
    let mut out: Vec<(usize, T)> = std::thread::scope(|s| {
        let run = || {
            let mut got = Vec::new();
            while let Some((i, k)) = Some(next.fetch_add(1, Ordering::Relaxed)).and_then(|i| Some((i, keys.get(i)?))) {
                got.push((i, f(k)));
            }
            got
        };
        let all: Vec<_> = (0..FETCHES.min(keys.len())).map(|_| s.spawn(run)).collect();
        all.into_iter().flat_map(|h| h.join().unwrap_or_else(|p| std::panic::resume_unwind(p))).collect()
    });
    out.sort_by_key(|(i, _)| *i);
    out.into_iter().map(|(_, t)| t).collect()
}

/// The listed packs opened for a receive that holds `repo`'s packs in use: those in the cache from
/// their files, the rest through their indexes. A key a rewrite replaced (reclaim.rs `forget`) is
/// never read from R2: its dropped objects must not vouch for a push.
pub(crate) fn open(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<Vec<Pack>> {
    let t = std::time::Instant::now();
    sweep(cfg, repo);
    let away = |k: &str| !super::cached(cfg, repo, k) && !reclaim::tombstone(cfg, repo, k).exists();
    let remote: Vec<&String> = keys.iter().filter(|k| away(k)).collect();
    let mut found: HashMap<&str, gix_pack::index::File> = HashMap::new();
    let mut without = Vec::new();
    for (k, i) in remote.iter().zip(each(&remote, |k| index(cfg, repo, k))) {
        match i? {
            Some(i) => {
                found.insert(k, i);
            }
            None => without.push((*k).clone()),
        }
    }
    if !without.is_empty() {
        eprintln!("receive {repo}: {} packs have no index stored: filled whole, and their indexes stored", without.len());
        let _using = super::ensure_packs(cfg, repo, &without)?;
        let own = format!("{repo}/");
        let own: Vec<&String> = without.iter().filter(|k| k.starts_with(&own)).collect();
        each(&own, |k| {
            if let Ok((_, f)) = listed_index(cfg, repo, k) {
                store_index(cfg, k, f.path());
            }
        });
    }
    let packs = keys
        .iter()
        .map(|k| match found.remove(k.as_str()) {
            Some(i) => Ok(Pack::new(k, i, None)),
            None => {
                let (name, i) = listed_index(cfg, repo, k)?;
                Ok(Pack::new(k, i, Some(objects_dir(cfg, repo).join("pack").join(format!("pack-{name}.pack")))))
            }
        })
        .collect();
    eprintln!("receive {repo}: {} of {} packs read from R2 by range, their indexes ready in {:?}", remote.len() - without.len(), keys.len(), t.elapsed());
    packs
}

#[cfg(test)]
mod tests {
    use super::*;
    use gix::ObjectId;
    use gix::objs::{Find, FindHeader};

    fn git(dir: &Path, args: &[&str], input: &[u8]) -> Vec<u8> {
        let mut c = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "gc.auto=0"])
            .args(args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut stdin = c.stdin.take().unwrap();
        let input = input.to_vec();
        let feed = std::thread::spawn(move || std::io::Write::write_all(&mut stdin, &input).ok());
        let out = c.wait_with_output().unwrap();
        feed.join().unwrap();
        assert!(out.status.success(), "git {args:?}");
        out.stdout
    }

    fn line(dir: &Path, args: &[&str], input: &[u8]) -> String {
        String::from_utf8(git(dir, args, input)).unwrap().trim().to_owned()
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ranged-{name}-{}", std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A repository of `n` commits over a growing file (so its versions are deltas) and a blob too
    /// large for a block and incompressible, in one pack → its directory, the pack, and its tip.
    fn repository(root: &Path, n: usize, delta: &[&str]) -> (PathBuf, PathBuf, String) {
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], b"");
        let mut x = 7u64;
        let noise: Vec<u8> = (0..300_000)
            .map(|_| {
                x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                (x >> 33) as u8
            })
            .collect();
        let noise = line(&src, &["hash-object", "-w", "--stdin"], &noise);
        let (mut text, mut tip) = (String::new(), String::new());
        for i in 0..n {
            for j in 0..40 {
                text.push_str(&format!("line {j} of version {i}: {}\n", i * 7919 + j * 104729));
            }
            let blob = line(&src, &["hash-object", "-w", "--stdin"], text.as_bytes());
            let tree = line(&src, &["mktree"], format!("100644 blob {blob}\tgrowing.txt\n100644 blob {noise}\tnoise.bin\n").as_bytes());
            let parent: Vec<&str> = if tip.is_empty() { vec![] } else { vec!["-p", &tip] };
            tip = line(&src, &[&["commit-tree", &tree, "-m", "v"][..], &parent[..]].concat(), b"");
        }
        let name = line(&src, &[&["pack-objects", "--revs", "-q"][..], delta, &[root.join("p").to_str().unwrap()]].concat(), format!("{tip}\n").as_bytes());
        let pack = root.join(format!("p-{name}.pack"));
        (src, pack, tip)
    }

    /// Ranges of one file, and how many were read; every read after the first `good` fails.
    struct FileRanges {
        path: PathBuf,
        reads: AtomicUsize,
        good: usize,
    }

    impl Ranges for FileRanges {
        fn read(&self, _: &str, start: u64, end: u64) -> Res<(Vec<u8>, u64)> {
            if self.reads.fetch_add(1, Ordering::Relaxed) >= self.good {
                return Err("the gateway is away".into());
            }
            let f = std::fs::File::open(&self.path)?;
            let len = f.metadata()?.len();
            assert!(start < len, "a read past the pack's end");
            let mut out = vec![0; (end.min(len) - start) as usize];
            f.read_exact_at(&mut out, start)?;
            Ok((out, len))
        }
    }

    fn index_of(pack: &Path) -> gix_pack::index::File {
        gix_pack::index::File::at(pack.with_extension("idx"), gix::hash::Kind::Sha1).unwrap()
    }

    /// Every object, read by range and from a cached pack file alike, is git's, kind, size and bytes,
    /// through offset and reference deltas.
    #[test]
    fn every_object_reads_as_git_reads_it() {
        for (name, delta) in [("ofs", &["--delta-base-offset", "--depth=40"][..]), ("ref", &["--depth=40"][..])] {
            let root = scratch(name);
            let (src, pack, _) = repository(&root, 60, delta);
            let ranges = FileRanges { path: pack.clone(), reads: AtomicUsize::new(0), good: usize::MAX };
            let ids: Vec<ObjectId> = index_of(&pack).iter().map(|e| e.oid).collect();
            assert!(ids.len() >= 180);
            let names: String = ids.iter().map(|i| format!("{i}\n")).collect();
            let batch = git(&src, &["cat-file", "--batch"], names.as_bytes());
            for file in [None, Some(pack.clone())] {
                let s = Store::new(vec![Pack::new("r/a.pack", index_of(&pack), file)], &ranges);
                let db = crate::protect::Both { live: &s, new: None };
                let mut buf = Vec::new();
                let mut rest = &batch[..];
                for id in &ids {
                    // `<oid> <kind> <size>`, the object, a newline.
                    let (head, after) = rest.split_at(rest.iter().position(|b| *b == b'\n').unwrap() + 1);
                    let head: Vec<&str> = std::str::from_utf8(head).unwrap().split_whitespace().collect();
                    let (want, next) = after.split_at(head[2].parse().unwrap());
                    rest = &next[1..];
                    let (hex, kind) = (id.to_string(), head[1].to_owned());
                    assert_eq!(hex, head[0]);
                    let h = db.try_header(id).unwrap().unwrap();
                    assert_eq!((h.kind.to_string(), h.size), (kind.clone(), want.len() as u64), "{hex}");
                    let o = db.try_find(id, &mut buf).unwrap().unwrap();
                    assert_eq!((o.kind.to_string(), o.data), (kind, want), "{hex}");
                }
                assert!(db.try_find(&ObjectId::null(gix::hash::Kind::Sha1), &mut buf).unwrap().is_none());
                assert!(s.failure().is_none());
            }
            std::fs::remove_dir_all(&root).ok();
        }
    }

    /// A read that fails is an error the receive sees, whatever the check made of it.
    #[test]
    fn a_failed_read_fails_the_receive_not_the_answer() {
        let root = scratch("fail");
        let (_, pack, tip) = repository(&root, 3, &[]);
        let ranges = FileRanges { path: pack.clone(), reads: AtomicUsize::new(0), good: 0 };
        let s = Store::new(vec![Pack::new("r/a.pack", index_of(&pack), None)], &ranges);
        let id = ObjectId::from_hex(tip.as_bytes()).unwrap();
        assert!(s.find(&id, &mut Vec::new()).is_err());
        assert!(s.failure().is_some_and(|e| e.contains("the gateway is away")));
        std::fs::remove_dir_all(&root).ok();
    }

    /// The gateway's pack routes over `stored`, recording each request as "METHOD key range".
    fn gateway(stored: HashMap<String, Vec<u8>>) -> (String, Arc<Mutex<Vec<String>>>, Arc<Mutex<HashMap<String, Vec<u8>>>>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let (log, stored) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(stored)));
        let (l, st) = (log.clone(), stored.clone());
        std::thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let key = req.url().trim_start_matches("/internal/packs/").to_owned();
                let range = req.headers().iter().find(|h| h.field.equiv("range")).map(|h| h.value.to_string());
                lock(&l).push(format!("{} {key} {}", req.method(), range.as_deref().unwrap_or("whole")));
                let mut body = Vec::new();
                req.as_reader().read_to_end(&mut body).unwrap();
                if req.method() == &tiny_http::Method::Put {
                    lock(&st).insert(key, body);
                    req.respond(tiny_http::Response::empty(201)).ok();
                    continue;
                }
                let Some(all) = lock(&st).get(&key).cloned() else {
                    req.respond(tiny_http::Response::empty(404)).ok();
                    continue;
                };
                let Some(range) = range else {
                    req.respond(tiny_http::Response::from_data(all)).ok();
                    continue;
                };
                let (a, b) = range.trim_start_matches("bytes=").split_once('-').unwrap();
                let (a, b): (usize, usize) = (a.parse().unwrap(), b.parse::<usize>().unwrap().min(all.len() - 1));
                let h = tiny_http::Header::from_bytes("content-range", format!("bytes {a}-{b}/{}", all.len())).unwrap();
                req.respond(tiny_http::Response::from_data(&all[a..=b]).with_status_code(206).with_header(h)).ok();
            }
        });
        (url, log, stored)
    }

    /// A push of one commit on `tip` to a repository whose only pack is `r/old.pack`.
    fn push(cfg: &Cfg, src: &Path, tip: &str, key: &str) -> crate::ReceiveRes {
        let tree = line(src, &["rev-parse", &format!("{tip}^{{tree}}")], b"");
        let new = line(src, &["commit-tree", &tree, "-p", tip, "-m", key], b"");
        let pack = git(src, &["pack-objects", "--revs", "-q", "--stdout"], format!("{new}\n^{tip}\n").as_bytes());
        let name = "refs/heads/main".to_owned();
        let r = crate::ReceiveReq {
            body_len: Some(pack.len() as u64),
            key: key.to_owned(),
            packs: vec!["r/old.pack".to_owned()],
            tips: vec![new.clone()],
            protect: vec![(name, tip.to_owned(), new)],
            ..Default::default()
        };
        crate::receive(cfg, "r", r, &mut &pack[..]).unwrap()
    }

    /// On a cold cache a push reads the listed pack's index and a few ranges of the pack, never the
    /// pack; a fill of that pack under way doesn't hold it up; and it stores its own index.
    #[test]
    fn a_cold_receive_reads_indexes_and_ranges_never_packs() {
        let root = scratch("cold");
        let (src, pack, tip) = repository(&root, 60, &["--delta-base-offset"]);
        let stored = HashMap::from([("r/old.pack".to_owned(), std::fs::read(&pack).unwrap()), ("r/old.idx".to_owned(), std::fs::read(pack.with_extension("idx")).unwrap())]);
        let (url, log, stored) = gateway(stored);
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let filling = fill_lock(&cfg, "r", "r/old.pack");
        let _held = lock(&filling);
        let res = push(&cfg, &src, &tip, "r/new.pack");
        assert!(res.stored);
        assert_eq!(res.used, ["r/old.pack"]);
        assert!(res.protected.iter().all(|c| !c.forced), "a fast-forward");
        assert_eq!(res.cut.map(|c| c.bottom), Some(vec![tip]));
        let log = lock(&log).clone();
        let gets: Vec<&String> = log.iter().filter(|l| l.starts_with("GET")).collect();
        assert_eq!(gets.iter().filter(|l| **l == "GET r/old.idx whole").count(), 1, "{log:?}");
        assert!(gets.iter().all(|l| !(l.contains("old.pack") && l.ends_with("whole"))), "{log:?}");
        assert!(gets.len() <= 4, "{log:?}");
        assert!(lock(&stored).contains_key("r/new.idx"), "{log:?}");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A pack stored before indexes were is filled whole once, and its index stored then, so the
    /// next cold start reads it by range.
    #[test]
    fn a_pack_without_an_index_gets_one() {
        let root = scratch("without");
        let (src, pack, tip) = repository(&root, 5, &[]);
        let (url, log, stored) = gateway(HashMap::from([("r/old.pack".to_owned(), std::fs::read(&pack).unwrap())]));
        let at = |d: &str| Cfg { data: root.join(d), ..crate::upload_tests::cfg(&url) };
        assert!(push(&at("one"), &src, &tip, "r/new.pack").stored);
        assert_eq!(lock(&stored).get("r/old.idx"), Some(&std::fs::read(pack.with_extension("idx")).unwrap()));
        lock(&log).clear();
        assert!(push(&at("two"), &src, &tip, "r/new2.pack").stored);
        let log = lock(&log).clone();
        assert!(!log.iter().any(|l| l == "GET r/old.pack whole"), "{log:?}");
        std::fs::remove_dir_all(&root).ok();
    }
}
