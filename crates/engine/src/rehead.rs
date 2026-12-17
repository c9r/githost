//! A whole cover re-headed from the stored packs (program cover-flight.md, "Design: a whole cover
//! re-headed"): the visible packs back to back under one header, with no object counted, walked,
//! inflated or delta-searched. A full clone's first byte then waits for the packs' indexes, not for
//! a count of every object, which is what grows with the repository.
//!
//! The count is the distinct ids across the packs' indexes, from a k-way merge over them (each idx is
//! sorted by id). The first pack in stream order holding an id keeps it; a later copy is dropped,
//! since `git index-pack --strict` refuses an id twice. Then each pack's entries go out in offset
//! order, read from R2 by range, each copied as it is except:
//! - an OFS_DELTA's distance is rewritten to its base's new place (git's own offset encoding, so its
//!   length may change); a base dropped as a duplicate is pointed at its kept copy, which is earlier;
//! - a REF_DELTA is copied as it is: stored packs aren't thin, so its base is in the stream.
//!
//! No delta cycle can come of it: an object's kept copy is in the first pack holding it, and its base
//! is in that same pack, so the base's kept copy is there or earlier. A chain never moves later.
//!
//! What it rests on: every pack passed is self-contained, and holds only what an unrestricted reader
//! may be sent. RepoDomain passes a cover `reheaded` only when its packs are clean (cover-ops.ts).

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::io::Write;

use gix::ObjectId;

use crate::Res;
use crate::ranged::{self, Ranges};

/// One read from R2: a pack's bytes `start..start + CHUNK` at most.
const CHUNK: u64 = 4 << 20;

/// Reads in flight, and chunks read ahead of the writer: AT_ONCE × CHUNK each way.
pub(crate) const AT_ONCE: usize = 16;

/// The most a re-head holds read ahead: the window being fetched and the queue to the writer.
pub(crate) const READ_AHEAD: u64 = 2 * AT_ONCE as u64 * CHUNK;

/// An entry checked whole before it goes out; a larger one is streamed and checked at its end,
/// failing the pack before its trailer, so no client takes it (git refuses a pack without one).
const CHECKED_WHOLE: u64 = 1 << 20;

/// A pack to re-head: its key in R2, its length, and its index.
pub(crate) struct Source<'a> {
    pub(crate) key: &'a str,
    pub(crate) len: u64,
    pub(crate) idx: &'a gix_pack::index::File,
}

/// One bit per index entry (by its position in the idx, which is sorted by id).
struct Bits(Vec<u64>);

impl Bits {
    fn new(n: u32) -> Self {
        Self(vec![0; (n as usize).div_ceil(64)])
    }

    fn set(&mut self, i: u32) {
        self.0[i as usize / 64] |= 1 << (i % 64);
    }

    fn get(&self, i: u32) -> bool {
        self.0[i as usize / 64] & (1 << (i % 64)) != 0
    }
}

/// The merge of the packs' indexes: the distinct count, and per pack which entries are dropped (a copy
/// an earlier pack keeps) and which are kept with a later copy dropped (whose new place a later
/// delta may need).
pub(crate) struct Merged {
    pub(crate) count: u32,
    /// Ids kept with a later copy dropped: the entries [`placed`] holds.
    pub(crate) shared: u64,
    dropped: Vec<Bits>,
    is_shared: Vec<Bits>,
}

/// What [`write`]'s map of shared ids' new places holds at most, made at its full capacity once:
/// hashbrown's buckets for `shared` (a power of two at 7/8 load), an entry and a control byte each.
pub(crate) fn placed_bytes(shared: u64) -> u64 {
    let buckets = (shared.saturating_mul(8) / 7 + 1).next_power_of_two();
    buckets.saturating_mul(std::mem::size_of::<(ObjectId, u64)>() as u64 + 1)
}

/// The most a re-head of `sum` bytes of packs writes: an OFS distance re-encoded grows by at most
/// 9 bytes (1 to 10), and one header and trailer replace each pack's.
pub(crate) fn bytes_bound(sum: u64, merged: &Merged) -> u64 {
    sum.saturating_add(9 * u64::from(merged.count))
}

/// The k-way merge over the sorted indexes: a heap of one cursor a pack, never a set of every id. Run
/// before the build is admitted, so its weight counts what [`placed_bytes`] will hold.
pub(crate) fn merge(packs: &[Source<'_>]) -> Res<Merged> {
    let mut dropped: Vec<Bits> = packs.iter().map(|p| Bits::new(p.idx.num_objects())).collect();
    let mut shared: Vec<Bits> = packs.iter().map(|p| Bits::new(p.idx.num_objects())).collect();
    let mut heap: BinaryHeap<Reverse<(ObjectId, u32, u32)>> = BinaryHeap::with_capacity(packs.len());
    for (p, s) in packs.iter().enumerate() {
        if s.idx.num_objects() > 0 {
            heap.push(Reverse((s.idx.oid_at_index(0).to_owned(), u32::try_from(p)?, 0)));
        }
    }
    let (mut count, mut total, mut shared_n) = (0u64, 0u64, 0u64);
    let mut kept: Option<(ObjectId, u32, u32)> = None;
    while let Some(Reverse((id, p, i))) = heap.pop() {
        total += 1;
        let s = &packs[p as usize];
        if i + 1 < s.idx.num_objects() {
            let next = s.idx.oid_at_index(i + 1).to_owned();
            if next <= id {
                return Err(format!("the index of {} isn't sorted, or names {id} twice", s.key).into());
            }
            heap.push(Reverse((next, p, i + 1)));
        }
        match kept {
            // The heap gives equal ids lowest pack first: the first copy in stream order is kept.
            Some((k, kp, ki)) if k == id => {
                dropped[p as usize].set(i);
                if !shared[kp as usize].get(ki) {
                    shared[kp as usize].set(ki);
                    shared_n += 1;
                }
            }
            _ => {
                count += 1;
                kept = Some((id, p, i));
            }
        }
    }
    let count = u32::try_from(count).map_err(|_| "more objects than a pack header holds")?;
    eprintln!("rehead: {count} objects of {total} entries in {} packs, {shared_n} shared", packs.len());
    Ok(Merged { count, shared: shared_n, dropped, is_shared: shared })
}

/// git's offset encoding of an OFS_DELTA's distance (unpack_entry): big-endian groups of 7 bits,
/// each continued group one less than it reads.
fn ofs_encode(mut d: u64) -> ([u8; 10], usize) {
    let mut buf = [0u8; 10];
    let mut at = 9;
    buf[at] = (d & 0x7f) as u8;
    d >>= 7;
    while d != 0 {
        d -= 1;
        at -= 1;
        buf[at] = 0x80 | (d & 0x7f) as u8;
        d >>= 7;
    }
    (buf, at)
}

/// An OFS_DELTA's distance from its bytes: → (distance, bytes read).
fn ofs_decode(b: &[u8]) -> Res<(u64, usize)> {
    let mut c = *b.first().ok_or("an OFS_DELTA without its offset")?;
    let mut d = u64::from(c & 0x7f);
    let mut n = 1;
    while c & 0x80 != 0 {
        c = *b.get(n).ok_or("an OFS_DELTA's offset runs out")?;
        n += 1;
        if n > 10 {
            return Err("an OFS_DELTA's offset is too long".into());
        }
        d = ((d + 1) << 7) | u64::from(c & 0x7f);
    }
    Ok((d, n))
}

/// The packs' bytes in stream order, read ahead by a fetcher thread AT_ONCE at a time.
struct Chunks {
    rx: std::sync::mpsc::Receiver<Res<Vec<u8>>>,
    cur: Vec<u8>,
    at: usize,
}

impl Chunks {
    /// The next `n` bytes, passed to `f` as they come.
    fn take(&mut self, mut n: u64, mut f: impl FnMut(&[u8]) -> Res<()>) -> Res<()> {
        while n > 0 {
            if self.at == self.cur.len() {
                self.cur = self.rx.recv().map_err(|_| "the packs ended early")??;
                self.at = 0;
            }
            let k = usize::try_from(n).unwrap_or(usize::MAX).min(self.cur.len() - self.at);
            f(&self.cur[self.at..self.at + k])?;
            self.at += k;
            n -= k as u64;
        }
        Ok(())
    }

    fn vec(&mut self, n: u64) -> Res<Vec<u8>> {
        let mut v = Vec::with_capacity(usize::try_from(n)?);
        self.take(n, |b| {
            v.extend_from_slice(b);
            Ok(())
        })?;
        Ok(v)
    }
}

/// What has been written, and the SHA-1 over it: the trailer.
struct Hashed<'a> {
    inner: &'a mut dyn Write,
    sha: gix::hash::Hasher,
    at: u64,
}

impl Hashed<'_> {
    fn put(&mut self, b: &[u8]) -> Res<()> {
        self.inner.write_all(b)?;
        self.sha.update(b);
        self.at += b.len() as u64;
        Ok(())
    }
}

/// The largest index table one pack's pass holds: its offsets, positions and new places.
pub(crate) fn table_bytes(objects: u32) -> u64 {
    u64::from(objects) * 24
}

/// Write the re-headed pack of `packs` (in stream order: oldest first) to `out`, reading them through
/// `ranges`. → the pack's trailer and its object count.
/// `merged` is [`merge`]'s of the same `packs`.
pub(crate) fn write(packs: &[Source<'_>], merged: &Merged, ranges: &dyn Ranges, out: &mut dyn Write) -> Res<(ObjectId, u32)> {
    write_in(packs, merged, ranges, out, CHUNK)
}

/// [`write`], reading `chunk` bytes at a time.
fn write_in(packs: &[Source<'_>], merged: &Merged, ranges: &dyn Ranges, out: &mut dyn Write, chunk: u64) -> Res<(ObjectId, u32)> {
    let mut w = Hashed { inner: out, sha: gix::hash::hasher(gix::hash::Kind::Sha1), at: 0 };
    let mut head = b"PACK".to_vec();
    head.extend_from_slice(&2u32.to_be_bytes());
    head.extend_from_slice(&merged.count.to_be_bytes());
    w.put(&head)?;
    w.inner.flush()?;

    let reads: Vec<(usize, u64, u64)> = packs
        .iter()
        .enumerate()
        .flat_map(|(p, s)| (0..s.len.div_ceil(chunk)).map(move |c| (p, c * chunk, ((c + 1) * chunk).min(s.len))))
        .collect();
    let (tx, rx) = std::sync::mpsc::sync_channel::<Res<Vec<u8>>>(AT_ONCE);
    std::thread::scope(|scope| -> Res<()> {
        scope.spawn(move || {
            for window in reads.chunks(AT_ONCE) {
                let refs: Vec<&(usize, u64, u64)> = window.iter().collect();
                let got = ranged::each(&refs, AT_ONCE, |&(p, start, end)| -> Res<Vec<u8>> {
                    let s = &packs[p];
                    let (bytes, len) = ranges.read(s.key, start, end)?;
                    if len != s.len || bytes.len() as u64 != end - start {
                        return Err(format!("{} is {len} bytes, not {} as listed", s.key, s.len).into());
                    }
                    Ok(bytes)
                });
                for g in got {
                    let failed = g.is_err();
                    // The writer gone (it failed) or a read failed: nothing more to read.
                    if tx.send(g).is_err() || failed {
                        return;
                    }
                }
            }
        });
        let mut chunks = Chunks { rx, cur: Vec::new(), at: 0 };
        // At its full size once, as weighed (placed_bytes): never grown, so never two tables at once.
        let mut placed: HashMap<ObjectId, u64> = HashMap::with_capacity(usize::try_from(merged.shared)?);
        for (p, s) in packs.iter().enumerate() {
            copy_pack(s, &merged.dropped[p], &merged.is_shared[p], &mut placed, &mut chunks, &mut w)?;
        }
        Ok(())
    })?;
    let sum = w.sha.try_finalize()?;
    w.inner.write_all(sum.as_slice())?;
    w.inner.flush()?;
    Ok((sum, merged.count))
}

/// One pack's entries, in offset order, each kept one written as the module says.
fn copy_pack(s: &Source<'_>, dropped: &Bits, shared: &Bits, placed: &mut HashMap<ObjectId, u64>, chunks: &mut Chunks, w: &mut Hashed<'_>) -> Res<()> {
    let n = s.idx.num_objects();
    let key = s.key;
    let head = chunks.vec(12)?;
    if &head[..4] != b"PACK" || u32::from_be_bytes([head[8], head[9], head[10], head[11]]) != n {
        return Err(format!("{key} isn't the pack its index lists").into());
    }
    let mut order: Vec<(u64, u32)> = (0..n).map(|i| (s.idx.pack_offset_at_index(i), i)).collect();
    order.sort_unstable();
    let mut new_at: Vec<u64> = vec![u64::MAX; order.len()];
    let mut at = 12u64;
    for k in 0..order.len() {
        let (start, i) = order[k];
        let end = order.get(k + 1).map_or(s.len.saturating_sub(20), |e| e.0);
        if start != at || end <= start {
            return Err(format!("{key}: an entry at {start}, where {at} was expected").into());
        }
        at = end;
        let len = end - start;
        let crc = s.idx.crc32_at_index(i).ok_or_else(|| format!("{key}'s index has no CRCs (v1)"))?;
        if dropped.get(i) {
            chunks.take(len, |_| Ok(()))?;
            continue;
        }
        // The type and size, then a delta's base: at most 10 + 20 bytes, all within the entry.
        let lead = chunks.vec(len.min(32))?;
        let typ = (lead[0] >> 4) & 7;
        let size_len = lead.iter().position(|b| b & 0x80 == 0).ok_or("an entry's size runs out")? + 1;
        let mut hasher = crc32fast::Hasher::new();
        hasher.update(&lead);
        let here = w.at;
        let mut first: Vec<u8> = lead[..size_len].to_vec();
        let mut body_from = size_len;
        if typ == 6 {
            let (d, dn) = ofs_decode(&lead[size_len..])?;
            let base_at = start.checked_sub(d).ok_or("an OFS_DELTA before its pack")?;
            let b = order[..k].binary_search_by_key(&base_at, |e| e.0).map_err(|_| format!("{key}: an OFS_DELTA at {start} names no entry"))?;
            let base_new = if new_at[b] != u64::MAX {
                new_at[b]
            } else {
                let id = s.idx.oid_at_index(order[b].1);
                *placed.get(id).ok_or_else(|| format!("{key}: {id}'s kept copy wasn't written first"))?
            };
            let (buf, from) = ofs_encode(here - base_new);
            first.extend_from_slice(&buf[from..]);
            body_from = size_len + dn;
        }
        first.extend_from_slice(&lead[body_from..]);
        let rest = len - lead.len() as u64;
        if len <= CHECKED_WHOLE {
            let tail = chunks.vec(rest)?;
            hasher.update(&tail);
            if hasher.finalize() != crc {
                return Err(format!("{key}: the entry at {start} doesn't match its CRC").into());
            }
            w.put(&first)?;
            w.put(&tail)?;
        } else {
            w.put(&first)?;
            chunks.take(rest, |b| {
                hasher.update(b);
                w.put(b)
            })?;
            if hasher.finalize() != crc {
                return Err(format!("{key}: the entry at {start} doesn't match its CRC").into());
            }
        }
        new_at[k] = here;
        if shared.get(i) {
            placed.insert(s.idx.oid_at_index(i).to_owned(), here);
        }
    }
    let trailer = chunks.vec(20)?;
    if trailer != s.idx.pack_checksum().as_bytes() {
        return Err(format!("{key}'s trailer isn't its index's").into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Ranges, Source, merge, ofs_decode, ofs_encode, write_in};
    use crate::Res;
    use crate::reclaim::tests::git;
    use std::collections::HashMap;
    use std::io::Write;
    use std::path::{Path, PathBuf};

    #[test]
    fn offsets_take_gits_encoding_at_each_length() {
        for (d, bytes) in [(127u64, 1usize), (128, 2), (16511, 2), (16512, 3), (0, 1), (2_113_663, 3), (2_113_664, 4)] {
            let (buf, from) = ofs_encode(d);
            assert_eq!(buf.len() - from, bytes, "{d}");
            assert_eq!(ofs_decode(&buf[from..]).unwrap(), (d, bytes), "{d}");
        }
        assert_eq!(ofs_encode(128).0[8..], [0x80, 0x00]);
        assert_eq!(ofs_encode(16512).0[7..], [0x80, 0x80, 0x00]);
    }

    /// The re-head of `sources`, merged then written, `chunk` bytes a read.
    fn write_c(sources: &[Source<'_>], files: &Files, out: &mut Vec<u8>, chunk: u64) -> Res<(gix::ObjectId, u32)> {
        let merged = merge(sources)?;
        write_in(sources, &merged, files, out, chunk)
    }

    fn write(sources: &[Source<'_>], files: &Files, out: &mut Vec<u8>) -> Res<(gix::ObjectId, u32)> {
        write_c(sources, files, out, super::CHUNK)
    }

    /// Packs on disk, read by range as R2 would serve them.
    struct Files(HashMap<String, Vec<u8>>);

    impl Ranges for Files {
        fn read(&self, key: &str, start: u64, end: u64) -> Res<(Vec<u8>, u64)> {
            let b = self.0.get(key).ok_or("no such pack")?;
            let end = end.min(b.len() as u64);
            Ok((b[start as usize..end as usize].to_vec(), b.len() as u64))
        }
    }

    fn pack_of(repo: &Path, objects: &str, extra: &[&str]) -> (Vec<u8>, PathBuf) {
        let base = repo.join(format!("p{}", extra.join("")));
        let mut args = vec!["pack-objects", "-q"];
        args.extend_from_slice(extra);
        let base_s = base.to_str().unwrap().to_owned();
        args.push(&base_s);
        let sum = git(repo, &args, objects);
        let pack = PathBuf::from(format!("{base_s}-{sum}.pack"));
        let idx = pack.with_extension("idx");
        (std::fs::read(&pack).unwrap(), idx)
    }

    fn strict(dir: &Path, pack: &[u8]) -> Result<(), String> {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-q", "--bare", "."], "");
        let mut c = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["index-pack", "--strict", "--stdin"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        c.stdin.take().unwrap().write_all(pack).unwrap();
        let out = c.wait_with_output().unwrap();
        if out.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&out.stderr).into_owned()) }
    }

    /// Two packs sharing objects, one deltified each way (the newer blob on the older in one pack,
    /// the older on the newer in the other), with OFS deltas: re-headed, git takes them strictly, and
    /// they hold every object once.
    #[test]
    fn two_packs_sharing_objects_deltified_both_ways_are_one_strict_pack() {
        let dir = std::env::temp_dir().join(format!("rehead-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let src = dir.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare", "."], "");
        let text: String = (0..4000).map(|i| format!("line {i} of a file long enough to deltify\n")).collect();
        let a = git(&src, &["hash-object", "-w", "--stdin"], &text);
        let b = git(&src, &["hash-object", "-w", "--stdin"], &format!("{text}one more\n"));
        // Past CHECKED_WHOLE compressed: hex of an LCG, which zlib halves at best.
        let mut x = 1u64;
        let big: String = (0..300_000)
            .map(|_| {
                x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                format!("{:08x}", x >> 32)
            })
            .collect();
        let c = git(&src, &["hash-object", "-w", "--stdin"], &big);
        let own = git(&src, &["hash-object", "-w", "--stdin"], "only in the second\n");
        // Only in the second, close to b and smaller, so git deltifies it on b, a duplicate there:
        // its base is dropped, and its delta points at the first pack's b.
        let d = git(&src, &["hash-object", "-w", "--stdin"], &format!("{text}one\n"));
        // pack-objects deltifies the later-named on the earlier with --window: name them each way.
        let (p1, i1) = pack_of(&src, &format!("{a}\n{b}\n{c}\n"), &["--delta-base-offset"]);
        let (p2, i2) = pack_of(&src, &format!("{b}\n{a}\n{own}\n{d}\n"), &["--delta-base-offset", "--window=10"]);
        let idx1 = gix_pack::index::File::at(&i1, gix::hash::Kind::Sha1).unwrap();
        let idx2 = gix_pack::index::File::at(&i2, gix::hash::Kind::Sha1).unwrap();
        let files = Files(HashMap::from([("r/1.pack".to_owned(), p1.clone()), ("r/2.pack".to_owned(), p2.clone())]));
        let sources = [
            Source { key: "r/1.pack", len: p1.len() as u64, idx: &idx1 },
            Source { key: "r/2.pack", len: p2.len() as u64, idx: &idx2 },
        ];
        let mut out = Vec::new();
        let (_, count) = write(&sources, &files, &mut out).unwrap();
        assert_eq!(count, 5, "a, b, the big blob, and the second's own two");
        strict(&dir.join("into"), &out).unwrap();
        // The other way round too: the second pack first.
        let mut out = Vec::new();
        let (_, count) = write(&[sources[1].clone_ref(), sources[0].clone_ref()], &files, &mut out).unwrap();
        assert_eq!(count, 5);
        strict(&dir.join("into2"), &out).unwrap();
        // Read a few bytes at a time, so entries, headers and offsets straddle the reads.
        let mut small = Vec::new();
        write_c(&sources, &files, &mut small, 61).unwrap();
        let mut whole = Vec::new();
        write(&sources, &files, &mut whole).unwrap();
        assert_eq!(small, whole);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Every offset past 0x20 in the large-offset table (`--index-version=2,0x20`), as a pack over
    /// 2 GiB keeps them, and the second pack's delta a REF_DELTA (no `--delta-base-offset`, as an
    /// import's) on a base the first pack keeps: copied as it is, and git takes it strictly.
    #[test]
    fn large_offsets_and_a_ref_delta_on_a_dropped_base() {
        let dir = std::env::temp_dir().join(format!("rehead-ref-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let src = dir.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare", "."], "");
        let text: String = (0..4000).map(|i| format!("line {i} of a file long enough to deltify\n")).collect();
        let a = git(&src, &["hash-object", "-w", "--stdin"], &text);
        let b = git(&src, &["hash-object", "-w", "--stdin"], &format!("{text}one more\n"));
        let d = git(&src, &["hash-object", "-w", "--stdin"], &format!("{text}one\n"));
        let (p1, i1) = pack_of(&src, &format!("{a}\n{b}\n"), &["--delta-base-offset", "--index-version=2,0x20"]);
        let (p2, i2) = pack_of(&src, &format!("{b}\n{d}\n"), &["--index-version=2,0x20"]);
        let idx1 = gix_pack::index::File::at(&i1, gix::hash::Kind::Sha1).unwrap();
        let idx2 = gix_pack::index::File::at(&i2, gix::hash::Kind::Sha1).unwrap();
        // The large-offset table is what's read: its file holds 8 bytes an offset past 0x20.
        let plain = 8 + 1024 + idx1.num_objects() as u64 * (20 + 4 + 4) + 40;
        assert!(std::fs::metadata(&i1).unwrap().len() > plain, "offsets in the 64-bit table");
        let verify = git(&src, &["verify-pack", "-v", i2.to_str().unwrap()], "");
        assert!(verify.lines().any(|l| l.starts_with(&d) && l.contains(&b)), "d a delta on b:\n{verify}");
        let files = Files(HashMap::from([("r/1.pack".to_owned(), p1.clone()), ("r/2.pack".to_owned(), p2.clone())]));
        let sources = [
            Source { key: "r/1.pack", len: p1.len() as u64, idx: &idx1 },
            Source { key: "r/2.pack", len: p2.len() as u64, idx: &idx2 },
        ];
        let mut out = Vec::new();
        let (_, count) = write(&sources, &files, &mut out).unwrap();
        assert_eq!(count, 3);
        strict(&dir.join("into"), &out).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_corrupt_entry_fails_before_the_trailer() {
        let dir = std::env::temp_dir().join(format!("rehead-crc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q", "--bare", "."], "");
        let a = git(&dir, &["hash-object", "-w", "--stdin"], "some content to break\n");
        let (mut p, i) = pack_of(&dir, &format!("{a}\n"), &[]);
        let idx = gix_pack::index::File::at(&i, gix::hash::Kind::Sha1).unwrap();
        let n = p.len();
        p[n - 22] ^= 0xff;
        let files = Files(HashMap::from([("r/1.pack".to_owned(), p.clone())]));
        let mut out = Vec::new();
        let e = write(&[Source { key: "r/1.pack", len: n as u64, idx: &idx }], &files, &mut out).unwrap_err();
        assert!(e.to_string().contains("CRC"), "{e}");
        assert_eq!(out.len(), 12, "only the header went out");
        let _ = std::fs::remove_dir_all(&dir);
    }

    impl Source<'_> {
        fn clone_ref(&self) -> Self {
            Source { key: self.key, len: self.len, idx: self.idx }
        }
    }
}
