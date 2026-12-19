//! A receive's view of the packs its cache doesn't hold: their indexes, and the objects it reads,
//! by range. An adopt (forks.rs) reads a fork's and its base's packs the same way.
//!
//! A receive used to fill the cache first (`ensure_packs`): on a cold Container a push downloaded
//! the whole repository, and every other push waited on the fill locks (25 pushes at once after a
//! cold start took a median 26.6 s, against 1.3 s warm, on a 1.2 GB repository). It needs much less:
//! each listed pack's index, to answer "is this object stored", and the few objects its checks read
//! (tips, the trees along changed paths, a protected ref's ancestry). So a pack the cache lacks is
//! opened here: its index comes from R2, stored beside the pack by whoever stored the pack
//! (`<repo>/<id>.idx`, a few percent of the pack, fetched once per Container), and its objects are
//! read with ranged gets at the index's offsets. Nothing here fills the pack cache; fetches and merges
//! still do, and a repack fills the packs it merges, taking only the indexes of those it keeps.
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

use super::{Located, Cfg, Res, fill_lock, internal_get, listed_index, objects_dir, reclaim, upload};

/// Reads of packs in R2, by range.
pub(crate) trait Ranges: Sync {
    /// Bytes `start..end` of the pack under `key`, fewer when it ends first, and its length.
    fn read(&self, key: &str, start: u64, end: u64) -> Res<(Vec<u8>, u64)>;
}

/// What one get reads at least, aligned: git writes a pack's commits together, then its trees, so
/// what a walk reads next is often here already.
const BLOCK: u64 = 64 << 10;

/// Most blocks one get reads ahead. Only a get that goes on where the last one ended reads ahead, and
/// twice as far each time: a long walk (an unrelated force push's ancestry) then costs few gets, and
/// a delta chain, which jumps about the pack, reads only its own blocks.
const AHEAD_MAX: u64 = 64;

/// Most bytes of blocks, and of decoded objects, that the process keeps.
const KEPT: usize = 64 << 20;

/// Longest delta chain followed: far past what git or a repack writes (50).
const MAX_DEPTH: usize = 4096;

/// Indexes fetched at once.
const FETCHES: usize = 8;

/// How far before a delta's base a prefetch reads (`Store::prefetch`).
const BEHIND: u64 = 512 << 10;

/// Gets a prefetch makes at once (`Store::prefetch`).
const PREFETCHES: usize = 32;

/// Most bytes one prefetch reads: half what the cache keeps, so what it reads is still there when
/// it's asked for.
const PREFETCH_MOST: u64 = (KEPT / 2) as u64;

/// Cached indexes of packs no receive listed for this long are deleted.
const INDEX_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 3600);

/// One listed pack.
pub(crate) struct Pack {
    key: Arc<str>,
    pub(crate) idx: gix_pack::index::File,
    /// Its file in the cache; None: read from R2.
    file: Option<PathBuf>,
    /// The pack's length, once a read has told it.
    len: OnceLock<u64>,
    /// Where the last get ended, in blocks, and how many it read ahead.
    last: Mutex<(u64, u64)>,
    /// Every entry's offset, sorted, once a copy needs where one ends (`end`).
    offsets: OnceLock<Arc<[u64]>>,
}

impl Pack {
    pub(crate) fn new(key: &str, idx: gix_pack::index::File, file: Option<PathBuf>) -> Self {
        Pack { key: key.into(), idx, file, len: OnceLock::new(), last: Mutex::new((u64::MAX, 0)), offsets: OnceLock::new() }
    }

    /// The key it's listed under.
    pub(crate) fn key(&self) -> &str {
        &self.key
    }
}

type Object = (Kind, Arc<Vec<u8>>);

/// A pack's key and an offset (a block's number, or an entry's offset) in it.
type At = (Arc<str>, u64);

/// Values kept up to KEPT bytes, the oldest dropped first.
struct Kept<V> {
    map: HashMap<At, V>,
    order: VecDeque<(At, usize)>,
    bytes: usize,
}

impl<V> Default for Kept<V> {
    fn default() -> Self {
        Kept { map: HashMap::new(), order: VecDeque::new(), bytes: 0 }
    }
}

impl<V: Clone> Kept<V> {
    fn put(&mut self, at: At, v: V, size: usize) {
        self.put_within(at, v, size, KEPT);
    }

    /// `put`, keeping at most `most` bytes.
    fn put_within(&mut self, at: At, v: V, size: usize, most: usize) {
        if size > most / 4 || self.map.contains_key(&at) {
            return;
        }
        self.map.insert(at.clone(), v);
        self.order.push_back((at, size));
        self.bytes += size;
        while self.bytes > most {
            let Some((old, n)) = self.order.pop_front() else { break };
            self.map.remove(&old);
            self.bytes -= n;
        }
    }
}

/// Most bytes of packs' sorted offsets the process keeps (`sorted_offsets`): a 25th of the
/// container's memory (about 490 MiB on standard-4's 12 GiB, 41 MiB on basic's 1 GiB), memory no
/// permit weighs, kept small beside them (rev-eng); 64 MiB where the limit isn't known.
fn offsets_kept() -> usize {
    static MOST: OnceLock<usize> = OnceLock::new();
    *MOST.get_or_init(|| match crate::flight::container().limit {
        0 => 64 << 20,
        l => usize::try_from(l / 25).unwrap_or(usize::MAX),
    })
}

/// A pack's entries' offsets, sorted: where each entry ends. Kept for the process by key, as its
/// index is (a pack's bytes never change under its key): made per request, llvm's 4M were 32 MB and
/// a sort on every cold fetch, beside its weight (rev-eng).
fn sorted_offsets(key: &Arc<str>, idx: &gix_pack::index::File) -> Arc<[u64]> {
    static KEPT_OFFSETS: OnceLock<Mutex<Kept<Arc<[u64]>>>> = OnceLock::new();
    let kept = KEPT_OFFSETS.get_or_init(Mutex::default);
    // With the pack's checksum: a key names one pack's bytes on githost.ai, but tests (and a
    // pack stored again under a key) needn't.
    let sum = idx.pack_checksum();
    let at: At = (key.clone(), u64::from_be_bytes(sum.as_bytes()[..8].try_into().unwrap_or_default()));
    if let Some(o) = lock(kept).map.get(&at) {
        return o.clone();
    }
    let o: Arc<[u64]> = idx.sorted_offsets().into();
    lock(kept).put_within(at, o.clone(), o.len() * 8, offsets_kept());
    o
}

/// What receives have read by range, shared by all of them: pushes at once start from the same few
/// commits and trees (25 that each read them alone took 24 s, longer than a whole fill), and the next
/// push from the same again. A pack's bytes never change under its key, and a receive reads only
/// the packs it lists.
#[derive(Default)]
pub(crate) struct Cache {
    blocks: Mutex<Kept<Arc<Vec<u8>>>>,
    objects: Mutex<Kept<Object>>,
    /// One lock per block being read: a receive that needs it waits for that one get.
    reading: Mutex<HashMap<At, Arc<Mutex<()>>>>,
}

impl Cache {
    fn reading(&self, at: At) -> Arc<Mutex<()>> {
        let mut m = lock(&self.reading);
        m.retain(|_, l| Arc::strong_count(l) > 1);
        m.entry(at).or_default().clone()
    }

    /// Bytes `start..end` of a pack, when every block they fall in is held (`end` within the pack).
    /// Only those bytes are copied: an entry of a few hundred bytes copied its whole 64 KiB block,
    /// which made a fetch's write, one entry at a time, 20 times slower than the gets it made.
    fn held(&self, key: &Arc<str>, start: u64, end: u64) -> Option<Vec<u8>> {
        let (first, last) = (start / BLOCK, (end - 1) / BLOCK);
        let blocks: Vec<_> = {
            let k = lock(&self.blocks);
            (first..=last).map(|b| k.map.get(&(key.clone(), b)).cloned()).collect::<Option<_>>()?
        };
        let mut out = Vec::with_capacity(usize::try_from(end - start).ok()?);
        for (b, block) in (first..).zip(&blocks) {
            let from = usize::try_from(start.saturating_sub(b * BLOCK)).ok()?;
            let to = usize::try_from((end - b * BLOCK).min(BLOCK)).ok()?.min(block.len());
            out.extend_from_slice(block.get(from..to)?);
        }
        (out.len() as u64 == end - start).then_some(out)
    }
}

/// The listed packs as one object database.
pub(crate) struct Store<'a> {
    pub(crate) packs: Vec<Pack>,
    ranges: &'a dyn Ranges,
    cache: &'a Cache,
    gets: AtomicUsize,
    got: AtomicU64,
    /// The most gets it makes (`most_gets`): past them a read fails.
    most: usize,
    /// The first read that failed (`failure`).
    failure: OnceLock<String>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl<'a> Store<'a> {
    pub(crate) fn new(packs: Vec<Pack>, ranges: &'a dyn Ranges, cache: &'a Cache) -> Self {
        Store { packs, ranges, cache, gets: AtomicUsize::new(0), got: AtomicU64::new(0), most: usize::MAX, failure: OnceLock::new() }
    }

    /// At most `n` gets: a read that would make another fails (and `failure` says so).
    pub(crate) fn most_gets(mut self, n: usize) -> Self {
        self.most = n;
        self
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
        if let Some(held) = self.cache.held(&pack.key, start, end) {
            return Ok(held);
        }
        let reading = self.cache.reading((pack.key.clone(), first));
        let _g = lock(&reading);
        if let Some(held) = self.cache.held(&pack.key, start, end) {
            return Ok(held);
        }
        let until = {
            let mut l = lock(&pack.last);
            // An entry across the last get's end starts in a block that's held: it goes on from there.
            let on = l.0 == first || (l.0 > first && l.0 <= last);
            let ahead = if on { (l.1 * 2).clamp(1, AHEAD_MAX) } else { 0 };
            *l = (last + 1 + ahead, ahead);
            l.0
        };
        let from = first * BLOCK;
        let (bytes, len) = self.get(p, first, until)?;
        if from + (bytes.len() as u64) < end.min(len) {
            return Err(format!("{}: {} bytes at {from}, of {len}", pack.key, bytes.len()).into());
        }
        Ok(cut(&bytes, from))
    }

    /// One ranged get of pack `p`'s blocks `first..until`, kept in the cache → its bytes, and the
    /// pack's length.
    fn get(&self, p: usize, first: u64, until: u64) -> Res<(Vec<u8>, u64)> {
        let pack = &self.packs[p];
        if self.gets.fetch_add(1, Ordering::Relaxed) >= self.most {
            self.gets.fetch_sub(1, Ordering::Relaxed);
            return Err(format!("past {} gets", self.most).into());
        }
        let from = first * BLOCK;
        let (bytes, len) = self.ranges.read(&pack.key, from, until * BLOCK)?;
        self.got.fetch_add(bytes.len() as u64, Ordering::Relaxed);
        let len = *pack.len.get_or_init(|| len);
        let mut k = lock(&self.cache.blocks);
        for (i, b) in bytes.chunks(BLOCK as usize).enumerate() {
            let at = from + i as u64 * BLOCK;
            // A short block is whole only when the pack ends in it.
            if b.len() as u64 == BLOCK || at + b.len() as u64 == len {
                k.put((pack.key.clone(), first + i as u64), Arc::new(b.to_vec()), b.len());
            }
        }
        drop(k);
        Ok((bytes, len))
    }

    /// Read ahead what reading `ids` will need: the blocks of their entries, and of their delta
    /// bases, a round of gets at once (PREFETCHES) for each step down the chains. Read one at a
    /// time, a fetch's few thousand objects were hundreds of gets one after another, each a round
    /// trip to R2 (60-120 ms on githost.ai): longer than filling the whole pack. Best effort: what
    /// it doesn't read (past PREFETCH_MOST, a get that failed) is read when it's asked for.
    pub(crate) fn prefetch(&self, ids: &[gix::ObjectId]) {
        let mut budget = PREFETCH_MOST;
        let mut frontier: Vec<(usize, u64)> = ids.iter().filter_map(|id| self.locate(id)).collect();
        for round in 0..=MAX_DEPTH {
            frontier.sort_unstable();
            frontier.dedup();
            // Entries decoded already need nothing; a file's need no gets.
            frontier.retain(|&(p, o)| self.packs[p].file.is_none() && !lock(&self.cache.objects).map.contains_key(&(self.packs[p].key.clone(), o)));
            if frontier.is_empty() {
                return;
            }
            // The blocks the entries lie in, those not held, as runs of neighbors per pack.
            let mut want: Vec<(usize, u64)> = Vec::new();
            // Past the first round these are delta bases, and a base is mostly a little before its
            // delta (git writes it first, within its window): read from BEHIND before each, so the
            // steps after it are mostly read already.
            let behind = if round == 0 { 0 } else { BEHIND };
            for &(p, o) in &frontier {
                let Ok(end) = self.end(p, o) else { continue };
                for b in o.saturating_sub(behind) / BLOCK..=(end.max(o + 1) - 1) / BLOCK {
                    want.push((p, b));
                }
            }
            want.sort_unstable();
            want.dedup();
            {
                let k = lock(&self.cache.blocks);
                want.retain(|(p, b)| !k.map.contains_key(&(self.packs[*p].key.clone(), *b)));
            }
            let mut runs: Vec<(usize, u64, u64)> = Vec::new();
            // A gap of a block between two is read with them: one get, not two.
            for (p, b) in want {
                if let Some(r) = runs.last_mut()
                    && r.0 == p
                    && b <= r.2 + 1
                    && b - r.1 < AHEAD_MAX
                {
                    r.2 = b + 1;
                    continue;
                }
                runs.push((p, b, b + 1));
            }
            let bytes: u64 = runs.iter().map(|(_, f, u)| (u - f) * BLOCK).sum();
            if bytes > budget {
                return;
            }
            budget -= bytes;
            let refs: Vec<&(usize, u64, u64)> = runs.iter().collect();
            each(&refs, PREFETCHES, |&(p, first, until)| self.get(p, first, until).is_ok());
            // Down each delta chain as far as the blocks now held go: the next round reads the first
            // base past them.
            let held_base = |(p, o): (usize, u64)| -> Option<(usize, u64)> {
                let end = self.end(p, o).ok()?;
                let head = self.cache.held(&self.packs[p].key, o, end.min(o + 64))?;
                let e = gix_pack::data::Entry::from_bytes(&head, o, gix::hash::Kind::Sha1).ok()?;
                self.base((p, o), &e).ok().flatten()
            };
            let held_whole = |(p, o): (usize, u64)| self.end(p, o).ok().and_then(|end| self.cache.held(&self.packs[p].key, o, end)).is_some();
            frontier = frontier
                .iter()
                .filter_map(|&at| {
                    let mut base = held_base(at)?;
                    for _ in 0..MAX_DEPTH {
                        if !held_whole(base) {
                            return Some(base);
                        }
                        base = held_base(base)?;
                    }
                    None
                })
                .collect();
        }
    }

    /// The entry at `offset` of pack `p`, and the first `most` bytes of its data, inflated.
    fn entry(&self, (p, offset): (usize, u64), most: u64) -> Res<(gix_pack::data::Entry, Vec<u8>)> {
        // An entry's length isn't in the index. Deflate rarely makes data longer, so its inflated
        // size bounds what to read; a client may have deflated it badly, so more is read if not.
        // Never past the entry's end, where its length is known: a read that ran into the next
        // block cost a get of its own after a prefetch had read the entry's.
        let most_bytes = self.end(p, offset).ok().map(|e| e.saturating_sub(offset)).filter(|n| *n > 0);
        let mut want = most_bytes.map_or(4 << 10, |n| n.min(4 << 10));
        loop {
            let bytes = self.bytes(p, offset, offset + want)?;
            let whole = (bytes.len() as u64) < want || most_bytes == Some(want);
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
            if let Some(n) = most_bytes {
                want = want.min(n.max(1));
            }
        }
    }

    /// Where the entry at `offset` of pack `p` ends: where the next begins or, for the last, where the
    /// pack's checksum does.
    fn end(&self, p: usize, offset: u64) -> Res<u64> {
        let pack = &self.packs[p];
        let all = pack.offsets.get_or_init(|| sorted_offsets(&pack.key, &pack.idx));
        if let Some(next) = all.get(all.partition_point(|o| *o <= offset)) {
            return Ok(*next);
        }
        if pack.len.get().is_none() {
            self.bytes(p, offset, offset + 1)?;
        }
        let len = pack.len.get().ok_or("a pack of unknown length")?;
        Ok(len.checked_sub(20).filter(|e| *e > offset).ok_or("an entry past its pack's end")?)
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
        let named = |(p, o): (usize, u64)| (self.packs[p].key.clone(), o);
        let mut deltas = Vec::new();
        let (kind, mut data) = loop {
            if let Some(o) = lock(&self.cache.objects).map.get(&named(at)) {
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
                    lock(&self.cache.objects).put(named(at), o.clone(), o.1.len());
                    break o;
                }
            }
        };
        while let Some((at, delta)) = deltas.pop() {
            data = Arc::new(apply_delta(&data, &delta)?);
            lock(&self.cache.objects).put(named(at), (kind, data.clone()), data.len());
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

/// What a fetch's walk reads (main.rs `write_pack`, through `&Store`): the objects as `Live` finds
/// them, a read that fails an error.
impl gix::objs::Find for Store<'_> {
    fn try_find<'b>(&self, id: &gix::oid, buffer: &'b mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'b>>> {
        Live::find(self, id, buffer)
    }
}

impl gix::objs::FindHeader for Store<'_> {
    fn try_header(&self, id: &gix::oid) -> gix::Result<Option<gix::objs::Header>> {
        self.header_of(id)
    }
}

impl gix::objs::Exists for Store<'_> {
    fn exists(&self, id: &gix::oid) -> bool {
        self.holds(id)
    }
}

/// What writing a pack copies from (main.rs `write_counts`): entries as stored, deltas included.
impl gix_pack::Find for Store<'_> {
    fn contains(&self, id: &gix::oid) -> bool {
        self.holds(id)
    }
    fn try_find_cached<'b>(
        &self,
        id: &gix::oid,
        buffer: &'b mut Vec<u8>,
        _: &mut dyn gix_pack::cache::DecodeEntry,
    ) -> gix::Result<Option<(gix::objs::Data<'b>, Option<gix_pack::data::entry::Location>)>> {
        let at = self.location_by_oid(id, &mut Vec::new())?;
        Ok(self.find(id, buffer)?.map(|o| (o, at)))
    }
    fn location_by_oid(&self, id: &gix::oid, _: &mut Vec<u8>) -> gix::Result<Option<gix_pack::data::entry::Location>> {
        let Some((p, pack_offset)) = self.locate(id) else { return Ok(None) };
        let located = || -> Res<gix_pack::data::entry::Location> {
            Ok(gix_pack::data::entry::Location { pack_id: u32::try_from(p)?, pack_offset, entry_size: usize::try_from(self.end(p, pack_offset)? - pack_offset)? })
        };
        Ok(Some(located().map_err(|e| self.failed(id, &*e))?))
    }
    fn pack_offsets_and_oid(&self, pack_id: u32) -> gix::Result<Option<Vec<(u64, gix::ObjectId)>>> {
        Ok(self.packs.get(pack_id as usize).map(|p| p.idx.iter().map(|e| (e.pack_offset, e.oid)).collect()))
    }
    /// None when it can't be read: the writer then decodes the object, which says why.
    fn entry_by_location(&self, l: &gix_pack::data::entry::Location) -> Option<gix_pack::find::Entry> {
        let data = self.bytes(l.pack_id as usize, l.pack_offset, l.pack_offset + l.entry_size as u64).ok()?;
        (data.len() == l.entry_size).then_some(gix_pack::find::Entry { data, version: gix_pack::data::Version::V2 })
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
pub(crate) fn index_key(key: &str) -> Option<String> {
    Some(format!("{}.idx", key.strip_suffix(".pack")?))
}

/// Store the index at `idx` of the pack under `key`, beside it in R2, trying twice, 400 ms apart. Every listed
/// pack needs its index there, or each cold reader downloads and indexes the whole pack
/// (engine-reads.md I1), so a caller that stores a pack fails, and takes the pack back, when this
/// does. A key that isn't a pack's has no index, and is Ok.
pub(crate) fn store_index(cfg: &Cfg, key: &str, idx: &Path) -> Res<()> {
    let Some(k) = index_key(key) else { return Ok(()) };
    upload(cfg, &k, idx).or_else(|e| {
        // Refused (4xx: a call that may not write, a bad key) is refused again in 400 ms.
        if let Some(ureq::Error::StatusCode(400..=499)) = e.downcast_ref::<ureq::Error>() {
            return Err(e);
        }
        eprintln!("index of {key}: not stored ({e}); once more");
        // A moment first, so one passing R2 failure doesn't fail the push.
        std::thread::sleep(std::time::Duration::from_millis(400));
        upload(cfg, &k, idx)
    })
}

fn index_dir(cfg: &Cfg, repo: &str) -> PathBuf {
    cfg.data.join(repo).join("indexes")
}

/// The index of the pack under `key`, from the cache or R2. None: R2 has none.
pub(crate) fn index(cfg: &Cfg, repo: &str, key: &str) -> Res<Option<gix_pack::index::File>> {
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
    std::fs::create_dir_all(index_dir(cfg, repo)).at(&index_dir(cfg, repo))?;
    let part = path.with_extension("part");
    std::io::copy(&mut resp.into_body().into_reader(), &mut std::fs::File::create(&part).at(&part)?).at(&part)?;
    let f = gix_pack::index::File::at(&part, gix::hash::Kind::Sha1)?;
    f.verify_checksum(&mut gix::progress::Discard, &std::sync::atomic::AtomicBool::new(false)).map_err(|e| format!("index {k}: {e}"))?;
    std::fs::rename(&part, &path).at(&path)?;
    // Opened again where it's kept: a File names the path it was opened at, and readable.rs opens a
    // fresh pack's index by that name. As the .part, gone by then, every first read by id on an
    // engine with nothing cached failed.
    drop(f);
    Ok(Some(gix_pack::index::File::at(&path, gix::hash::Kind::Sha1)?))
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

/// Run `f` on each of `keys`, `at_once` at a time → the answers in order.
pub(crate) fn each<K: Sync + ?Sized, T: Send>(keys: &[&K], at_once: usize, f: impl Fn(&K) -> T + Sync) -> Vec<T> {
    let next = AtomicUsize::new(0);
    let mut out: Vec<(usize, T)> = std::thread::scope(|s| {
        let run = || {
            let mut got = Vec::new();
            while let Some((i, k)) = Some(next.fetch_add(1, Ordering::Relaxed)).and_then(|i| Some((i, keys.get(i)?))) {
                got.push((i, f(k)));
            }
            got
        };
        let all: Vec<_> = (0..at_once.min(keys.len())).map(|_| s.spawn(run)).collect();
        all.into_iter().flat_map(|h| h.join().unwrap_or_else(|p| std::panic::resume_unwind(p))).collect()
    });
    out.sort_by_key(|(i, _)| *i);
    out.into_iter().map(|(_, t)| t).collect()
}

/// The listed packs opened for a request that holds `repo`'s packs in use: those in the cache from
/// their files, the rest through their indexes. A key a rewrite replaced (reclaim.rs `forget`) is
/// never read from R2: its dropped objects must not vouch for a push.
pub(crate) fn open(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<Vec<Pack>> {
    opened(cfg, repo, keys, false)
}

/// open, but a key a rewrite replaced and this engine forgot before the request held the packs
/// (its marker gone, no in-use record: a list made before the Repo DO's swap) is left out rather
/// than failing, never read from R2. Only for a caller that accounts for it (receive): the packs
/// may be fewer than `keys`, and each says its key. A repack or a fork's copy, which leaves out
/// what a kept pack holds, or slices by position, uses `open`, which fails (rev-eng).
pub(crate) fn open_listed(cfg: &Cfg, repo: &str, keys: &[String]) -> Res<Vec<Pack>> {
    opened(cfg, repo, keys, true)
}

fn opened(cfg: &Cfg, repo: &str, keys: &[String], leave_forgotten: bool) -> Res<Vec<Pack>> {
    let t = std::time::Instant::now();
    sweep(cfg, repo);
    let away = |k: &str| !super::cached(cfg, repo, k) && !reclaim::tombstone(cfg, repo, k).exists();
    let remote: Vec<&String> = keys.iter().filter(|k| away(k)).collect();
    let mut found: HashMap<&str, gix_pack::index::File> = HashMap::new();
    let mut without = Vec::new();
    for (k, i) in remote.iter().zip(each(&remote, FETCHES, |k| index(cfg, repo, k))) {
        match i? {
            Some(i) => {
                found.insert(k, i);
            }
            None => without.push((*k).clone()),
        }
    }
    if !without.is_empty() {
        eprintln!("packs {repo}: {} have no index stored: filled whole, and their indexes stored", without.len());
        let _using = super::ensure_packs(cfg, repo, &without)?;
        let own = format!("{repo}/");
        let own: Vec<&String> = if cfg.may_store() { without.iter().filter(|k| k.starts_with(&own)).collect() } else { Vec::new() };
        each(&own, FETCHES, |k| {
            // The receive goes on without it: the pack is filled now, and the next cold one tries again.
            if let Err(e) = listed_index(cfg, repo, k).and_then(|(_, f)| store_index(cfg, k, f.path())) {
                eprintln!("packs {repo}: index of {k} not stored: {e}");
            }
        });
    }
    // A key a rewrite replaced, forgotten here before this request held the packs (so no in-use
    // record of its marker): the caller's list predates the Repo DO's swap. Left out when asked
    // (open_listed), as View::of does, never read from R2.
    let packs = keys
        .iter()
        .filter_map(|k| match found.remove(k.as_str()) {
            Some(i) => Some(Ok(Pack::new(k, i, None))),
            None => match listed_index(cfg, repo, k) {
                Ok((name, i)) => Some(Ok(Pack::new(k, i, Some(objects_dir(cfg, repo).join("pack").join(format!("pack-{name}.pack")))))),
                Err(_) if leave_forgotten && reclaim::tombstone(cfg, repo, k).exists() => {
                    eprintln!("packs {repo}: {k} was replaced and forgotten before this request: left out");
                    None
                }
                Err(e) => Some(Err(e)),
            },
        })
        .collect();
    if !remote.is_empty() {
        eprintln!("packs {repo}: {} of {} not cached, read through their indexes, ready in {:?}", remote.len() - without.len(), keys.len(), t.elapsed());
    }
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
                let cache = Cache::default();
                let s = Store::new(vec![Pack::new("r/a.pack", index_of(&pack), file)], &ranges, &cache);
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
        let cache = Cache::default();
        let s = Store::new(vec![Pack::new("r/a.pack", index_of(&pack), None)], &ranges, &cache);
        let id = ObjectId::from_hex(tip.as_bytes()).unwrap();
        assert!(s.find(&id, &mut Vec::new()).is_err());
        assert!(s.failure().is_some_and(|e| e.contains("the gateway is away")));
        std::fs::remove_dir_all(&root).ok();
    }

    /// Past its most gets a store reads nothing more, and says so.
    #[test]
    fn a_store_past_its_most_gets_fails_its_reads() {
        let root = scratch("most");
        let (_, pack, tip) = repository(&root, 3, &[]);
        let ranges = FileRanges { path: pack.clone(), reads: AtomicUsize::new(0), good: usize::MAX };
        let cache = Cache::default();
        let s = Store::new(vec![Pack::new("r/a.pack", index_of(&pack), None)], &ranges, &cache).most_gets(0);
        let id = ObjectId::from_hex(tip.as_bytes()).unwrap();
        assert!(s.find(&id, &mut Vec::new()).is_err());
        assert!(s.failure().is_some_and(|e| e.contains("past 0 gets")), "{:?}", s.failure());
        assert_eq!(ranges.reads.load(Ordering::Relaxed), 0);
        std::fs::remove_dir_all(&root).ok();
    }

    /// Receives at once read each block once between them, and a later one reads nothing again.
    #[test]
    fn receives_at_once_share_their_reads() {
        let root = scratch("share");
        let (_, pack, tip) = repository(&root, 60, &["--delta-base-offset", "--depth=40"]);
        let ranges = FileRanges { path: pack.clone(), reads: AtomicUsize::new(0), good: usize::MAX };
        let id = ObjectId::from_hex(tip.as_bytes()).unwrap();
        let cache = Cache::default();
        let read = || {
            let s = Store::new(vec![Pack::new("r/a.pack", index_of(&pack), None)], &ranges, &cache);
            let mut buf = Vec::new();
            let tree = s.find(&id, &mut buf).unwrap().unwrap().decode().unwrap().into_commit().unwrap().tree();
            s.find(&tree, &mut buf).unwrap().unwrap();
            s.cost().0
        };
        let gets: usize = std::thread::scope(|s| (0..25).map(|_| s.spawn(read)).collect::<Vec<_>>().into_iter().map(|h| h.join().unwrap()).sum());
        assert!(gets <= 4, "{gets} gets");
        assert_eq!(read(), 0);
        std::fs::remove_dir_all(&root).ok();
    }

    /// The gateway's pack routes over `stored`, recording each request as "METHOD key range".
    #[allow(clippy::type_complexity)]
    fn gateway(stored: HashMap<String, Vec<u8>>) -> (String, Arc<Mutex<Vec<String>>>, Arc<Mutex<HashMap<String, Vec<u8>>>>) {
        gateway_refusing(stored, |_| false)
    }

    /// `gateway`, answering 500 to a put of a key `refused` names. A delete of a pack takes its
    /// index too, as the egress's does.
    #[allow(clippy::type_complexity)]
    fn gateway_refusing(stored: HashMap<String, Vec<u8>>, refused: fn(&str) -> bool) -> (String, Arc<Mutex<Vec<String>>>, Arc<Mutex<HashMap<String, Vec<u8>>>>) {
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
                if req.method() == &tiny_http::Method::Put && refused(&key) {
                    req.respond(tiny_http::Response::empty(500)).ok();
                    continue;
                }
                if req.method() == &tiny_http::Method::Delete {
                    let mut st = lock(&st);
                    st.remove(&key);
                    if let Some(i) = index_key(&key) {
                        st.remove(&i);
                    }
                    req.respond(tiny_http::Response::empty(204)).ok();
                    continue;
                }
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
        try_push(cfg, src, tip, key).unwrap()
    }

    /// `push`, answering what the receive did.
    fn try_push(cfg: &Cfg, src: &Path, tip: &str, key: &str) -> Res<crate::ReceiveRes> {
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
        crate::receive(cfg, "r", r, &mut &pack[..])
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

    /// A pack already in R2 (push-via-r2.md): read from there, only its index written, nothing
    /// deleted, and asked again (a retry after a cut) the same answer, with one index.
    #[test]
    fn a_stored_pack_is_received_from_r2_and_answers_the_same_when_asked_again() {
        let root = scratch("stored");
        let (src, pack, tip) = repository(&root, 3, &[]);
        let tree = line(&src, &["rev-parse", &format!("{tip}^{{tree}}")], b"");
        let new = line(&src, &["commit-tree", &tree, "-p", &tip, "-m", "stored"], b"");
        let pushed = git(&src, &["pack-objects", "--revs", "-q", "--stdout"], format!("{new}\n^{tip}\n").as_bytes());
        let stored = HashMap::from([
            ("r/old.pack".to_owned(), std::fs::read(&pack).unwrap()),
            ("r/old.idx".to_owned(), std::fs::read(pack.with_extension("idx")).unwrap()),
            ("r/new.pack".to_owned(), pushed.clone()),
        ]);
        let (url, log, stored) = gateway(stored);
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let receive = || {
            let r = crate::ReceiveReq {
                // The body holds only what precedes the pack: here, nothing.
                body_len: Some(0),
                key: "r/new.pack".to_owned(),
                packs: vec!["r/old.pack".to_owned()],
                tips: vec![new.clone()],
                protect: vec![("refs/heads/main".to_owned(), tip.clone(), new.clone())],
                stored: true,
                ..Default::default()
            };
            crate::receive(&cfg, "r", r, &mut &b""[..]).unwrap()
        };
        let first = receive();
        assert!(first.stored && first.objects > 0);
        let idx = lock(&stored).get("r/new.idx").cloned().expect("its index, beside it");
        // The answer was lost (a cut): asked again, the same answer, and the same index.
        let again = receive();
        assert_eq!(serde_json::to_value(&again).unwrap(), serde_json::to_value(&first).unwrap());
        assert_eq!(lock(&stored).get("r/new.idx"), Some(&idx));
        assert_eq!(lock(&stored).get("r/new.pack"), Some(&pushed), "the pack as git sent it");
        let log = lock(&log).clone();
        assert!(!log.iter().any(|l| l.starts_with("PUT r/new.pack") || l.starts_with("DELETE") || l.contains("uploads")), "{log:?}");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A repack drops the packs it merged from the cache while requests that still list them fetch
    /// them again, under the same file names: none may be left a marker whose files went.
    #[test]
    fn a_fill_beside_a_repacks_drop_keeps_its_files() {
        let root = scratch("fillrace");
        let (_, pack, _) = repository(&root, 1, &[]);
        let (url, _, _) = gateway(HashMap::from([("r/p.pack".to_owned(), std::fs::read(&pack).unwrap())]));
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let keys = ["r/p.pack".to_owned()];
        let done = std::sync::atomic::AtomicBool::new(false);
        let failed = Mutex::new(Vec::new());
        let filled = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|s| {
            // Ends the drop loop however the scope ends: a fill that panicked used to leave it
            // spinning, and the scope waiting on it for ever (githost/githost#45).
            struct Stop<'a>(&'a std::sync::atomic::AtomicBool);
            impl Drop for Stop<'_> {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::Relaxed);
                }
            }
            let _stop = Stop(&done);
            let fills: Vec<_> = (0..8)
                .map(|_| {
                    s.spawn(|| {
                        for _ in 0..100 {
                            // Busy is the engine's right answer to eight fills of one key past the
                            // gate's cap (an unfair try_lock can miss for that long): tried again.
                            let _using = match crate::ensure_packs(&cfg, "r", &keys) {
                                Ok(u) => u,
                                Err(e) if e.downcast_ref::<crate::flight::Busy>().is_some() => continue,
                                Err(e) => panic!("{e}"),
                            };
                            filled.fetch_add(1, Ordering::Relaxed);
                            if let Err(e) = listed_index(&cfg, "r", &keys[0]) {
                                lock(&failed).push(e.to_string());
                            }
                        }
                    })
                })
                .collect();
            s.spawn(|| {
                while !done.load(Ordering::Relaxed) {
                    let m = crate::marker(&cfg, "r", &keys[0]);
                    if let Ok(n) = std::fs::read_to_string(&m)
                        && crate::unmark(&cfg, "r", &m, n.trim())
                    {
                        crate::retire_pack(&cfg, "r", n.trim());
                    }
                }
            });
            for f in fills {
                f.join().unwrap();
            }
        });
        let failed = failed.into_inner().unwrap();
        assert!(failed.is_empty(), "{} of 800: {:?}", failed.len(), failed.first());
        // Not every try answered busy: the race was run, not skipped.
        let filled = filled.into_inner();
        assert!(filled >= 400, "only {filled} of 800 fills weren't busy");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A whole cover built as a flight (cover.rs `flown`): its parts stored at `<prefix>/<n>` as a
    /// flight stores them, as many as it reports, and joined they are its pack, which git takes; a
    /// small one the flight would keep inline is still stored, as one part.
    #[test]
    fn a_cover_built_as_a_flight_is_its_parts_and_git_takes_them_joined() {
        for (name, blobs) in [("coverflight-big", 3usize), ("coverflight-small", 0)] {
            let root = scratch(name);
            let src = root.join("src");
            std::fs::create_dir_all(&src).unwrap();
            git(&src, &["init", "-q", "--bare"], b"");
            let mut x = 11u64;
            let mut entries = String::new();
            for b in 0..blobs {
                let noise: Vec<u8> = (0..600_000)
                    .map(|_| {
                        x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                        (x >> 33) as u8
                    })
                    .collect();
                let id = line(&src, &["hash-object", "-w", "--stdin"], &noise);
                entries.push_str(&format!("100644 blob {id}\tnoise{b}.bin\n"));
            }
            let small = line(&src, &["hash-object", "-w", "--stdin"], b"small\n");
            entries.push_str(&format!("100644 blob {small}\tsmall.txt\n"));
            let tree = line(&src, &["mktree"], entries.as_bytes());
            let tip = line(&src, &["commit-tree", &tree, "-m", "c"], b"");
            let packed = line(&src, &["pack-objects", "--revs", "-q", root.join("p").to_str().unwrap()], format!("{tip}\n").as_bytes());
            let pack = std::fs::read(root.join(format!("p-{packed}.pack"))).unwrap();
            let (url, _, stored) = gateway(HashMap::from([("r/p.pack".to_owned(), pack)]));
            let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
            let prefix = format!("r/cover-1-{name}");
            let body = serde_json::json!({
                "packs": ["r/p.pack"], "roots": [tip], "key": "r/cover-unused.pack",
                "flight": {"prefix": prefix, "size": 256 * 1024},
            });
            let got = crate::cover::cover(&cfg, "r", body.to_string().as_bytes()).unwrap();
            let parts = u32::try_from(got["parted"]["parts"].as_u64().unwrap()).unwrap();
            let total = got["parted"]["total"].as_u64().unwrap();
            assert_eq!(got["key"], prefix);
            assert_eq!(got["objects"], 3 + blobs);
            if blobs == 0 {
                assert_eq!(parts, 1, "a small cover is still stored");
            } else {
                assert!(parts >= 4, "1 MiB, then 256 KiB parts: {parts}");
            }
            let st = lock(&stored);
            let mut joined = Vec::new();
            for n in 0..parts {
                joined.extend_from_slice(st.get(&format!("{prefix}/{n}")).unwrap_or_else(|| panic!("part {n} of {parts}")));
            }
            assert!(!st.contains_key(&format!("{prefix}/{parts}")), "no more parts than reported");
            drop(st);
            assert_eq!(joined.len() as u64, total);
            // Its flight is followed on its repository, by the hash RepoDomain planned (`<prefix>\nr2`),
            // and a follow that waits for it finds it at once, saying nothing first.
            let hash = crate::flight::sha256_hex(&format!("{prefix}\nr2"));
            assert!(crate::flight::find("r", &hash).is_some(), "the cover's flight is the repository's");
            let mut said = Vec::new();
            assert!(crate::awaited_flight("r", &hash, &mut said).is_some());
            assert!(said.is_empty());
            let into = root.join("clone");
            git(&root, &["init", "-q", "--bare", into.to_str().unwrap()], b"");
            git(&into, &["index-pack", "--strict", "--stdin"], &joined);
            git(&into, &["rev-list", "--objects", &tip], b"");
            // Asked again for the same prefix: built already, never twice into the same parts.
            assert!(crate::cover::cover(&cfg, "r", body.to_string().as_bytes()).is_err());
            std::fs::remove_dir_all(&root).ok();
        }
    }

    /// A cover's flight begins before its fill: a fill that fails (a pack R2 doesn't have) is the
    /// flight's own failure, which its followers hear, never a flight that was never known.
    #[test]
    fn a_cover_flights_failed_fill_is_its_failure_to_every_follower() {
        let root = scratch("coverflight-fill");
        let (url, _, _) = gateway(HashMap::new());
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let prefix = "rf/cover-1-fill";
        let body = serde_json::json!({
            "packs": ["rf/missing.pack"], "roots": ["a".repeat(40)], "key": "rf/cover-unused.pack",
            "flight": {"prefix": prefix, "size": 256 * 1024, "objects": 10, "bytes": 1000},
        });
        assert!(crate::cover::cover(&cfg, "rf", body.to_string().as_bytes()).is_err());
        // The fill is the flight's prepare (begin_after): one attached while it ran hears `failed`
        // (flight.rs's own test); one that comes after hears it too, at once, rather than wait.
        let hash = crate::flight::sha256_hex(&format!("{prefix}\nr2"));
        assert!(crate::flight::find("rf", &hash).is_none(), "out of the map");
        let mut said = Vec::new();
        assert!(crate::awaited_flight("rf", &hash, &mut said).is_none());
        let lines = String::from_utf8(said).unwrap();
        assert!(lines.contains("\"failed\":true"), "{lines}");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A cover's follow opened before its flight is known says `{}` while it waits, and ends with
    /// nothing more once the wait is over: the follow opens it again.
    #[test]
    fn a_follow_that_waits_for_an_unknown_flight_keeps_alive_then_ends() {
        let mut said = Vec::new();
        assert!(crate::awaited_flight("r", &"f".repeat(64), &mut said).is_none());
        let lines = String::from_utf8(said).unwrap();
        assert!(lines.lines().count() >= 2 && lines.lines().all(|l| l == "{}"), "{lines}");
    }

    /// A cover whose job failed before its flight began is said failed to a follow that waits for
    /// it, at once, so its clone falls back rather than wait out its opens.
    #[test]
    fn a_follow_waiting_for_a_cover_that_failed_before_its_flight_hears_it() {
        let hash = "e".repeat(64);
        crate::flight::note_unflown("r-unflown", &hash, "busy: builds");
        let mut said = Vec::new();
        assert!(crate::awaited_flight("r-unflown", &hash, &mut said).is_none());
        let line: serde_json::Value = serde_json::from_slice(said.trim_ascii_end()).unwrap();
        assert_eq!(line, serde_json::json!({"failed": true, "reason": "busy: builds"}));
    }

    /// A repack on a cold cache fetches what it merges, and of the pack it keeps only the index,
    /// leaving out what that pack holds.
    #[test]
    fn a_cold_repack_fetches_only_what_it_merges() {
        let root = scratch("repack");
        let (src, pack, tip) = repository(&root, 30, &[]);
        let file = |p: &Path| std::fs::read(p).unwrap();
        let mut stored = HashMap::from([("r/old.pack".to_owned(), file(&pack)), ("r/old.idx".to_owned(), file(&pack.with_extension("idx")))]);
        // Two commits, each packed with the tree it shares with the kept pack.
        let tree = line(&src, &["rev-parse", &format!("{tip}^{{tree}}")], b"");
        let mut made = Vec::new();
        for n in ["a", "b"] {
            let c = line(&src, &["commit-tree", &tree, "-p", &tip, "-m", n], b"");
            stored.insert(format!("r/{n}.pack"), git(&src, &["pack-objects", "-q", "--stdout"], format!("{c}\n{tree}\n").as_bytes()));
            made.push(c);
        }
        let (url, log, stored) = gateway(stored);
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let body = br#"{"packs": ["r/old.pack", "r/a.pack", "r/b.pack"], "merge": ["r/a.pack", "r/b.pack"], "key": "r/m.pack"}"#;
        assert_eq!(crate::repack(&cfg, "r", body).unwrap()["objects"], 2);
        let log = lock(&log).clone();
        assert!(log.iter().any(|l| l == "GET r/old.idx whole") && !log.iter().any(|l| l.starts_with("GET r/old.pack")), "{log:?}");
        let at = root.join("m.idx");
        std::fs::write(&at, &lock(&stored)["r/m.idx"]).unwrap();
        let m = gix_pack::index::File::at(&at, gix::hash::Kind::Sha1).unwrap();
        made.sort();
        assert_eq!(m.iter().map(|e| e.oid.to_string()).collect::<Vec<_>>(), made);
        std::fs::remove_dir_all(&root).ok();
    }

    /// A pushed pack whose index can't be stored isn't stored either: the push fails, and the pack
    /// put is taken back, so no listed pack lacks its index.
    #[test]
    fn a_push_whose_index_isnt_stored_stores_nothing() {
        let root = scratch("unindexed-push");
        let (src, pack, tip) = repository(&root, 5, &[]);
        let file = |p: &Path| std::fs::read(p).unwrap();
        let stored = HashMap::from([("r/old.pack".to_owned(), file(&pack)), ("r/old.idx".to_owned(), file(&pack.with_extension("idx")))]);
        let (url, log, stored) = gateway_refusing(stored, |k| k == "r/new.idx");
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        assert!(try_push(&cfg, &src, &tip, "r/new.pack").is_err());
        let log = lock(&log).clone();
        assert_eq!(log.iter().filter(|l| l.starts_with("PUT r/new.idx")).count(), 2, "tried twice: {log:?}");
        assert!(log.iter().any(|l| l.starts_with("DELETE r/new.pack")), "{log:?}");
        let mut left: Vec<String> = lock(&stored).keys().cloned().collect();
        left.sort();
        assert_eq!(left, ["r/old.idx", "r/old.pack"]);
        std::fs::remove_dir_all(&root).ok();
    }

    /// The same for a pack the engine writes (a repack): stored with its index, or not at all.
    #[test]
    fn a_written_pack_whose_index_isnt_stored_stores_nothing() {
        let root = scratch("unindexed-write");
        let (src, pack, tip) = repository(&root, 30, &[]);
        let file = |p: &Path| std::fs::read(p).unwrap();
        let mut stored = HashMap::from([("r/old.pack".to_owned(), file(&pack)), ("r/old.idx".to_owned(), file(&pack.with_extension("idx")))]);
        let tree = line(&src, &["rev-parse", &format!("{tip}^{{tree}}")], b"");
        for n in ["a", "b"] {
            let c = line(&src, &["commit-tree", &tree, "-p", &tip, "-m", n], b"");
            stored.insert(format!("r/{n}.pack"), git(&src, &["pack-objects", "-q", "--stdout"], format!("{c}\n{tree}\n").as_bytes()));
        }
        let before: Vec<String> = stored.keys().cloned().collect();
        let (url, log, stored) = gateway_refusing(stored, |k| k == "r/m.idx");
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let body = br#"{"packs": ["r/old.pack", "r/a.pack", "r/b.pack"], "merge": ["r/a.pack", "r/b.pack"], "key": "r/m.pack"}"#;
        assert!(crate::repack(&cfg, "r", body).is_err());
        let log = lock(&log).clone();
        assert!(log.iter().any(|l| l.starts_with("DELETE r/m.pack")), "{log:?}");
        let mut left: Vec<String> = lock(&stored).keys().cloned().collect();
        // The merged packs had no index stored: the fill made theirs and stored them (heal on fill).
        let mut before = before;
        before.extend(["r/a.idx".to_owned(), "r/b.idx".to_owned()]);
        left.sort();
        before.sort();
        assert_eq!(left, before);
        std::fs::remove_dir_all(&root).ok();
    }

    /// A code read fills no hidden pack (repo's `lazy`) unless it names an object the visible
    /// packs lack: a read at a visible tip never pulls a rewrite's old history onto an engine.
    /// A web commit on a kept-only commit is in a visible pack, but its diff reads the hidden
    /// parent: repo marks that write `moved`, so it lists nothing lazy, and if it ever didn't, the
    /// backstop reads again with every pack and still answers.
    #[test]
    fn a_code_read_fills_hidden_packs_only_when_it_needs_them() {
        use serde_json::{Value, json};
        let root = scratch("lazy");
        let (src, vis, tip) = repository(&root, 5, &[]);
        let file = |p: &Path| std::fs::read(p).unwrap();
        // A kept-only commit on the tip, and a web commit on it: each in a pack of its own.
        let tree = |c: &str| line(&src, &["rev-parse", &format!("{c}^{{tree}}")], b"");
        let blob = line(&src, &["hash-object", "-w", "--stdin"], b"kept only\n");
        let kept_tree = line(&src, &["mktree"], format!("100644 blob {blob}\tkept.txt\n").as_bytes());
        let kept = line(&src, &["commit-tree", &kept_tree, "-p", &tip, "-m", "kept"], b"");
        let web = line(&src, &["commit-tree", &tree(&tip), "-p", &kept, "-m", "web"], b"");
        let packed = |want: &str, not: &str, name: &str| {
            let dir = root.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            let base = dir.join("p");
            let id = line(&src, &["pack-objects", "--revs", "-q", base.to_str().unwrap()], format!("{want}\n^{not}\n").as_bytes());
            let pack = dir.join(format!("p-{id}.pack"));
            (file(&pack), file(&pack.with_extension("idx")))
        };
        let (hid, hid_idx) = packed(&kept, &tip, "hidden");
        let (webp, web_idx) = packed(&web, &kept, "web");
        let stored = HashMap::from([
            ("r/vis.pack".to_owned(), file(&vis)),
            ("r/vis.idx".to_owned(), file(&vis.with_extension("idx"))),
            ("r/hid.pack".to_owned(), hid),
            ("r/hid.idx".to_owned(), hid_idx),
            ("r/web.pack".to_owned(), webp),
            ("r/web.idx".to_owned(), web_idx),
        ]);
        let (url, log, _) = gateway(stored);
        let read = |data: &str, commit: &str| {
            let cfg = Cfg { data: root.join(data), ..crate::upload_tests::cfg(&url) };
            let body = json!({"repo": "r", "packs": ["r/vis.pack", "r/hid.pack", "r/web.pack"], "lazy": ["r/hid.pack"], "oid": commit});
            // The visible packs filled already: a cold engine reads a commit by range (by_range.rs),
            // its packs' indexes all read and nothing filled, so it's a warm one that fills.
            drop(crate::View::of(&cfg, "r", &["r/vis.pack".to_owned(), "r/web.pack".to_owned()]).unwrap());
            lock(&log).clear();
            let status = match crate::code::handle(&cfg, "commit", &serde_json::to_vec(&body).unwrap(), None) {
                crate::api::Out::Json(s, v) => (s, v),
                _ => (0, Value::Null),
            };
            let hidden = lock(&log).iter().any(|l| l.contains("r/hid."));
            (status, hidden)
        };
        let ((s, v), hidden) = read("visible", &tip);
        assert_eq!(s, 200, "{v}");
        assert!(!hidden, "a read at a visible tip filled the hidden pack");
        let ((s, v), hidden) = read("named", &kept);
        assert_eq!((s, v["oid"].as_str()), (200, Some(kept.as_str())));
        assert!(hidden, "a read of a kept-only commit got the hidden pack");
        let ((s, v), hidden) = read("web", &web);
        assert_eq!((s, v["oid"].as_str()), (200, Some(web.as_str())));
        assert!(hidden, "the backstop read again with the hidden pack");
        std::fs::remove_dir_all(&root).ok();
    }

    /// Each read, narrowed to the visible packs (`lazy`: the pack of `hidden` alone), answers as it
    /// does over every pack, filling the lazy pack exactly where `fills` says.
    fn narrowed_equals_whole(root: &Path, src: &Path, vis: &Path, hidden: &[&str], more: &[&str], reads: &[(&str, serde_json::Value, bool)]) {
        use serde_json::{Value, json};
        let file = |p: &Path| std::fs::read(p).unwrap();
        // Packs of exactly these objects (no --revs).
        let packed = |ids: &[&str], name: &str| {
            let base = root.join(name);
            let id = line(src, &["pack-objects", "-q", base.to_str().unwrap()], ids.iter().map(|i| format!("{i}\n")).collect::<String>().as_bytes());
            let pack = root.join(format!("{name}-{id}.pack"));
            (file(&pack), file(&pack.with_extension("idx")))
        };
        let (hid, hid_idx) = packed(hidden, "hidden");
        let (more, more_idx) = packed(more, "more");
        let stored = HashMap::from([
            ("r/vis.pack".to_owned(), file(vis)),
            ("r/vis.idx".to_owned(), file(&vis.with_extension("idx"))),
            ("r/more.pack".to_owned(), more),
            ("r/more.idx".to_owned(), more_idx),
            ("r/hid.pack".to_owned(), hid),
            ("r/hid.idx".to_owned(), hid_idx),
        ]);
        let (url, log, _) = gateway(stored);
        let mut n = 0;
        let mut read = |action: &str, lazy: &[&str], o: &Value| {
            n += 1;
            let cfg = Cfg { data: root.join(format!("d{n}")), ..crate::upload_tests::cfg(&url) };
            let mut body = json!({"repo": "r", "packs": ["r/vis.pack", "r/more.pack", "r/hid.pack"], "lazy": lazy});
            body.as_object_mut().unwrap().extend(o.as_object().unwrap().clone());
            lock(&log).clear();
            let out = match crate::code::handle(&cfg, action, &serde_json::to_vec(&body).unwrap(), None) {
                crate::api::Out::Json(s, v) => (s, v),
                crate::api::Out::Bytes(b, _) | crate::api::Out::JsonBytes(b) => (200, json!(String::from_utf8_lossy(&b))),
                _ => (0, Value::Null),
            };
            (out, lock(&log).iter().any(|l| l.contains("r/hid.")))
        };
        for (action, o, fills) in reads {
            let ((ws, wv), _) = read(action, &[], o);
            assert_eq!(ws, 200, "{action} {o}: {wv}");
            let ((ns, nv), filled) = read(action, &["r/hid.pack"], o);
            assert_eq!((ns, &nv), (ws, &wv), "{action} {o}: narrowed answered otherwise");
            assert_eq!(filled, *fills, "{action} {o}: filled the lazy pack");
        }
    }

    /// A read narrowed to the visible packs answers exactly as one over every pack, even where the
    /// rule behind narrowing were broken: a commit in a visible pack whose parent's blob only a
    /// lazy pack holds. Each read that touches the blob misses it, and the miss is an error (never
    /// an empty blob or an unknown size), so the backstop reads again with every pack.
    #[test]
    fn a_narrowed_code_read_answers_as_a_whole_one() {
        use serde_json::json;
        let root = scratch("narrowed");
        let (src, vis, tip) = repository(&root, 5, &[]);
        let hash = |text: &[u8]| line(&src, &["hash-object", "-w", "--stdin"], text);
        let listed = git(&src, &["ls-tree", &tip], b"");
        let tree_with = |more: &str| line(&src, &["mktree"], [listed.as_slice(), more.as_bytes()].concat().as_slice());
        // P has lazy.txt at its old text; C changes it and adds a workflow that reads `paths`.
        let old = hash(b"old\nshared\n");
        let new = hash(b"new\nshared\n");
        let yml = hash(b"on:\n  push:\n    paths: [lazy.txt]\n");
        let wf = line(&src, &["mktree"], format!("100644 blob {yml}\tci.yml\n").as_bytes());
        let gh = line(&src, &["mktree"], format!("040000 tree {wf}\tworkflows\n").as_bytes());
        let p_tree = tree_with(&format!("100644 blob {old}\tlazy.txt\n"));
        let c_tree = tree_with(&format!("040000 tree {gh}\t.github\n100644 blob {new}\tlazy.txt\n"));
        let p = line(&src, &["commit-tree", &p_tree, "-p", &tip, "-m", "p"], b"");
        let c = line(&src, &["commit-tree", &c_tree, "-p", &p, "-m", "c"], b"");
        let reads = [
            ("diff", json!({"head": c}), true),
            ("diff", json!({"head": c, "base": p, "stats": true}), true),
            ("compare", json!({"base": p, "head": c}), true),
            ("rawdiff", json!({"head": c}), true),
            ("hunks", json!({"head": c, "base": p, "comments": [{"path": "lazy.txt", "line": 1, "side": "LEFT"}]}), true),
            ("tree", json!({"commit": p, "path": ""}), true),
            ("contents", json!({"commit": p, "path": ""}), true),
            ("object", json!({"oid": p_tree, "kind": "tree", "api": ""}), true),
            ("workflows", json!({"commit": c}), false),
        ];
        narrowed_equals_whole(&root, &src, &vis, &[&old], &[&p, &c, &p_tree, &c_tree, &gh, &wf, &yml, &new], &reads);
        std::fs::remove_dir_all(&root).ok();
    }

    /// The same where only the lazy pack holds a visible commit's parent commit: a walk for a
    /// merge base that misses it isn't "no common ancestor", so the read runs again whole.
    #[test]
    fn a_narrowed_merge_base_walk_answers_as_a_whole_one() {
        use serde_json::json;
        let root = scratch("narrowed-walk");
        let (src, vis, tip) = repository(&root, 5, &[]);
        let hash = |text: &[u8]| line(&src, &["hash-object", "-w", "--stdin"], text);
        let listed = git(&src, &["ls-tree", &tip], b"");
        let tree_with = |more: &str| line(&src, &["mktree"], [listed.as_slice(), more.as_bytes()].concat().as_slice());
        let one = hash(b"one\n");
        let two = hash(b"two\n");
        let p_tree = tree_with(&format!("100644 blob {one}\tw.txt\n"));
        let c_tree = tree_with(&format!("100644 blob {two}\tw.txt\n"));
        let p = line(&src, &["commit-tree", &p_tree, "-p", &tip, "-m", "p"], b"");
        let c = line(&src, &["commit-tree", &c_tree, "-p", &p, "-m", "c"], b"");
        let reads = [
            ("diff", json!({"head": c, "base": tip, "stats": true}), true),
            ("compare", json!({"base": tip, "head": c}), true),
            ("rawdiff", json!({"head": c, "base": tip}), true),
            ("hunks", json!({"head": c, "base": tip, "mergeBase": true, "comments": [{"path": "w.txt", "line": 1}]}), true),
        ];
        narrowed_equals_whole(&root, &src, &vis, &[&p], &[&c, &p_tree, &c_tree, &one, &two], &reads);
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

    /// On a cold cache an adopt reads a fork's packs and its base's by range, never whole, and stores
    /// exactly what the head has beyond what the base holds: bounded by a base's tip the fork never
    /// saw, not by a head the base doesn't hold, and not past the byte limit.
    #[test]
    fn a_cold_adopt_reads_ranges_and_stores_what_the_base_lacks() {
        let root = scratch("adopt");
        let (src, pack, tip) = repository(&root, 60, &["--delta-base-offset"]);
        let file = |p: &Path| std::fs::read(p).unwrap();
        let packed = |name: &str, revs: String| {
            let id = line(&src, &["pack-objects", "--revs", "-q", "--delta-base-offset", root.join(name).to_str().unwrap()], revs.as_bytes());
            let p = root.join(format!("{name}-{id}.pack"));
            (file(&p), file(&p.with_extension("idx")))
        };
        let mut text = git(&src, &["cat-file", "blob", &format!("{tip}:growing.txt")], b"");
        let mut commit = |parent: &str, more: &str| {
            text.extend_from_slice(more.as_bytes());
            let blob = line(&src, &["hash-object", "-w", "--stdin"], &text);
            let noise = line(&src, &["rev-parse", &format!("{tip}:noise.bin")], b"");
            let tree = line(&src, &["mktree"], format!("100644 blob {blob}\tgrowing.txt\n100644 blob {noise}\tnoise.bin\n").as_bytes());
            line(&src, &["commit-tree", &tree, "-p", parent, "-m", more], b"")
        };
        // The base moves on to `main`; the fork, from `tip`, to `one` and then `two`.
        let main = commit(&tip, "main\n");
        let one = commit(&tip, "one\n");
        let two = commit(&one, "two\n");
        let mut stored = HashMap::from([("r/old.pack".to_owned(), file(&pack)), ("r/old.idx".to_owned(), file(&pack.with_extension("idx")))]);
        for (key, revs) in [("r/main", format!("{main}\n^{tip}\n")), ("f/one", format!("{one}\n^{tip}\n")), ("f/two", format!("{two}\n^{one}\n"))] {
            let (p, i) = packed(&key.replace('/', "-"), revs);
            stored.insert(format!("{key}.pack"), p);
            stored.insert(format!("{key}.idx"), i);
        }
        let (url, log, stored) = gateway(stored);
        let mut colds = 0;
        let mut adopt = |packs: &[&str], have: &[&str], key: &str, max: Option<u64>| {
            colds += 1;
            let cfg = Cfg { data: root.join(format!("data-{colds}")), ..crate::upload_tests::cfg(&url) };
            let body = serde_json::json!({"source": "f", "from": ["f/one.pack", "f/two.pack"], "packs": packs, "head": [two], "have": have, "key": key, "maxBytes": max});
            crate::forks::adopt(&cfg, "r", body.to_string().as_bytes()).unwrap()
        };
        // What the pack under `key` holds, as git lists it.
        let holds = |key: &str| {
            let at = root.join("got.idx");
            std::fs::write(&at, &lock(&stored)[&key.replace(".pack", ".idx")]).unwrap();
            gix_pack::index::File::at(&at, gix::hash::Kind::Sha1).unwrap().iter().map(|e| e.oid.to_string()).collect::<Vec<_>>()
        };
        let beyond = |not: &str| {
            let out = line(&src, &["rev-list", "--objects", "--no-object-names", &two, &format!("^{not}")], b"");
            let mut ids: Vec<String> = out.lines().map(str::to_owned).collect();
            ids.sort();
            ids
        };
        let base = ["r/old.pack", "r/main.pack"];
        let v = adopt(&base, &[&main], "r/a.pack", None);
        assert_eq!((v["objects"].as_u64(), v["tooLarge"].as_bool()), (Some(6), Some(false)), "{v}");
        assert_eq!(holds("r/a.pack"), beyond(&main));
        let gets = lock(&log).clone();
        assert!(!gets.iter().any(|l| l.starts_with("GET") && l.contains(".pack whole")), "{gets:?}");
        // `one` is only the fork's: leaving it out would leave the base a pack with objects missing.
        adopt(&base, &[&main, &one], "r/b.pack", None);
        assert_eq!(holds("r/b.pack"), beyond(&main));
        // Held, it bounds the next adopt.
        let (p, i) = { let s = lock(&stored); (s["f/one.pack"].clone(), s["f/one.idx"].clone()) };
        lock(&stored).extend([("r/one.pack".to_owned(), p), ("r/one.idx".to_owned(), i)]);
        adopt(&["r/old.pack", "r/main.pack", "r/one.pack"], &[&main, &one], "r/c.pack", None);
        assert_eq!(holds("r/c.pack"), beyond(&one));
        // Past the limit, nothing is stored; at it, the pack is.
        let size = v["bytes"].as_u64().unwrap();
        let v = adopt(&base, &[&main], "r/d.pack", Some(size - 1));
        assert_eq!((v["objects"].as_u64(), v["tooLarge"].as_bool()), (Some(0), Some(true)), "{v}");
        assert!(!lock(&stored).keys().any(|k| k.starts_with("r/d.")));
        assert_eq!(adopt(&base, &[&main], "r/e.pack", Some(size))["objects"], 6);
        // A head neither's packs hold (here the fork's, its last pack not listed) is said so.
        let cfg = Cfg { data: root.join("data-gone"), ..crate::upload_tests::cfg(&url) };
        let body = serde_json::json!({"source": "f", "from": ["f/one.pack"], "packs": base, "head": [two], "have": [main], "key": "r/g.pack"});
        let v = crate::forks::adopt(&cfg, "r", body.to_string().as_bytes()).unwrap();
        assert_eq!((v["objects"].as_u64(), v["headMissing"].as_bool()), (Some(0), Some(true)), "{v}");
        assert!(!lock(&stored).keys().any(|k| k.starts_with("r/g.")));
        std::fs::remove_dir_all(&root).ok();
    }

    /// A pack copied entry by entry from ranges keeps its deltas, offset and reference alike, the
    /// last entry's end included, and is what git reads.
    #[test]
    fn a_pack_copied_from_ranges_keeps_its_deltas() {
        for (name, delta) in [("copy-ofs", &["--delta-base-offset", "--depth=40"][..]), ("copy-ref", &["--depth=40"][..])] {
            let root = scratch(name);
            let (_, pack, _) = repository(&root, 60, delta);
            let ranges = FileRanges { path: pack.clone(), reads: AtomicUsize::new(0), good: usize::MAX };
            let cache = Cache::default();
            let s = Store::new(vec![Pack::new("r/a.pack", index_of(&pack), None)], &ranges, &cache);
            let ids: Vec<ObjectId> = index_of(&pack).iter().map(|e| e.oid).collect();
            let counts = ids.iter().map(|id| gix_pack::data::output::Count { id: *id, entry_pack_location: gix_pack::data::output::count::PackLocation::NotLookedUp }).collect();
            let mut written = crate::Written::default();
            let copy = root.join("copy.pack");
            crate::write_counts(&s, counts, &mut std::fs::File::create(&copy).unwrap(), &mut written, None).unwrap();
            assert!(written.deltas > 0 && written.whole == 0, "{written:?}");
            git(&root, &["index-pack", "--strict", copy.to_str().unwrap()], b"");
            assert_eq!(index_of(&copy).iter().map(|e| e.oid).collect::<Vec<_>>(), ids);
            std::fs::remove_dir_all(&root).ok();
        }
    }
}
