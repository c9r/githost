//! Code search index: trigram segments of a repository's default branch.
//!
//! The index of one repository is a list of at most [`MAX_SEGMENTS`] segments, oldest first,
//! each one R2 object `search/<repo>/<name>.seg`. A segment holds documents (path, blob id,
//! content when the blob is indexable text) and deleted paths. A path in a later segment
//! shadows it in every earlier one; a deleted path hides it. On push the engine diffs the
//! indexed tree against the new tip and writes one segment of the changes; then it merges the
//! smallest suffix of segments that restores the geometric (2×) rule, like
//! `git repack --geometric=2`, dropping shadowed and deleted documents.
//!
//! Endpoints (design: program repo, projects/search/notebooks/design.md, "Engine interface"):
//! - `POST /repos/<repo>/search/index`  [`IndexReq`] → [`IndexRes`]
//! - `POST /repos/<repo>/search/query`  see [`crate::search_query`]
//!
//! Segment format, version 2 (version 1 differs only in u32 dictionary offsets), little-endian:
//! ```text
//! header (64 bytes): magic "GHSEG\0\0\0", u32 version, u32 docs, u32 deleted, u32 trigrams,
//!                    u64 docs_off, u64 content_off, u64 dict_off, u64 post_off, u64 end
//! docs:     per doc: u32 path_len, path, [20] blob id, u8 flags (1 = text), u64 content offset
//!           (relative to content_off), u32 content length; then per deleted path: u32 len, path
//! content:  the text documents' bytes, concatenated
//! dict:     per trigram, ascending: u32 trigram (3 ASCII-lowercased bytes, big-endian in the
//!           low 24 bits), u64 offset of its postings relative to post_off
//! postings: per trigram, ascending doc ids as delta varints (first delta from 0)
//! ```
//! Positions aren't stored: candidates are verified against content. Segments are written
//! and merged in bounded memory ([`SegmentWriter`], [`merge_to`]) and read through mmap.

use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use gix::ObjectId;
use gix::objs::{FindExt, FindHeader};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Cfg, Res, ensure_packs, odb};

pub const MAX_SEGMENTS: usize = 8;
/// Blobs larger than this are listed by path only.
pub const MAX_TEXT: u64 = 1 << 20;
/// Bytes checked for a NUL (binary).
const SNIFF: usize = 8 << 10;
/// Average line length above which a file counts as minified (path only).
const MAX_AVG_LINE: usize = 4096;
const MAGIC: &[u8; 8] = b"GHSEG\0\0\0";
/// Version 2: dictionary entries carry u64 postings offsets (v1: u32). Both are read.
const VERSION: u32 = 2;
const HEADER: usize = 64;
/// (trigram, doc) pairs held in memory while building; past this they're sorted and spilled
/// to a run file (32 MiB of pairs), and the runs are merged when the segment is finished.
pub const RUN_PAIRS: usize = 4 << 20;
const IO_BUF: usize = 256 << 10;

/// A document to write into a segment (tests).
#[cfg(test)]
pub struct DocIn {
    pub path: String,
    pub oid: ObjectId,
    /// Content, when the blob is indexable text.
    pub text: Option<Vec<u8>>,
}

/// One document of a parsed segment.
pub struct DocMeta {
    pub path: String,
    pub oid: ObjectId,
    pub text: bool,
    start: usize,
    len: usize,
}

/// A segment's bytes: mapped from its file (the engine) or owned (tests).
enum Bytes {
    Map(memmap2::Mmap),
    #[cfg(test)]
    Mem(Vec<u8>),
}

impl std::ops::Deref for Bytes {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Bytes::Map(m) => m,
            #[cfg(test)]
            Bytes::Mem(v) => v,
        }
    }
}

/// A parsed segment. Content, dictionary and postings stay in the file (mmapped, paged in on
/// demand); only the docs table is decoded into memory.
pub struct Segment {
    data: Bytes,
    pub docs: Vec<DocMeta>,
    pub deleted: Vec<String>,
    ntri: usize,
    /// Bytes per dictionary entry: 8 (v1) or 12 (v2).
    entry: usize,
    dict_off: usize,
    post_off: usize,
    end: usize,
}

fn u32_at(d: &[u8], at: usize) -> Res<u32> {
    Ok(u32::from_le_bytes(d.get(at..at + 4).ok_or("segment truncated")?.try_into()?))
}
fn u64_at(d: &[u8], at: usize) -> Res<usize> {
    Ok(u64::from_le_bytes(d.get(at..at + 8).ok_or("segment truncated")?.try_into()?) as usize)
}

/// ASCII-lowercase trigram at the start of `w` (at least 3 bytes).
#[inline]
pub fn trigram(w: &[u8]) -> u32 {
    (w[0].to_ascii_lowercase() as u32) << 16 | (w[1].to_ascii_lowercase() as u32) << 8 | w[2].to_ascii_lowercase() as u32
}

fn put_varint(out: &mut impl Write, mut v: u32) -> std::io::Result<usize> {
    let mut b = [0u8; 5];
    let mut n = 0;
    while v >= 0x80 {
        b[n] = v as u8 | 0x80;
        v >>= 7;
        n += 1;
    }
    b[n] = v as u8;
    out.write_all(&b[..=n])?;
    Ok(n + 1)
}

/// Streams the dictionary and postings: (trigram, doc) in ascending order.
struct PostingsOut {
    dict: BufWriter<File>,
    post: BufWriter<File>,
    post_len: u64,
    ntri: u32,
    cur: Option<u32>,
    prev: u32,
}

impl PostingsOut {
    fn push(&mut self, tri: u32, doc: u32) -> std::io::Result<()> {
        if self.cur != Some(tri) {
            self.cur = Some(tri);
            self.prev = 0;
            self.ntri += 1;
            self.dict.write_all(&tri.to_le_bytes())?;
            self.dict.write_all(&self.post_len.to_le_bytes())?;
        }
        self.post_len += put_varint(&mut self.post, doc - self.prev)? as u64;
        self.prev = doc;
        Ok(())
    }
}

/// Writes a segment in bounded memory: docs and content go to scratch files as they're added,
/// (trigram, doc) pairs are sorted in runs of at most [`RUN_PAIRS`] and spilled, and
/// [`finish`](Self::finish) merges the runs into the postings and assembles the file.
pub struct SegmentWriter {
    dir: PathBuf,
    meta: BufWriter<File>,
    content: BufWriter<File>,
    content_len: u64,
    docs: u32,
    deleted: Vec<String>,
    pairs: Vec<u64>,
    runs: Vec<PathBuf>,
    tris: Vec<u32>,
    run_pairs: usize,
}

impl Drop for SegmentWriter {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

impl SegmentWriter {
    /// A writer whose scratch files live in a new directory under `scratch`.
    pub fn new(scratch: &Path) -> Res<SegmentWriter> {
        Self::with_runs(scratch, RUN_PAIRS)
    }

    pub fn with_runs(scratch: &Path, run_pairs: usize) -> Res<SegmentWriter> {
        let dir = scratch.join(format!("segw-{}", super::unique_id()));
        std::fs::create_dir_all(&dir)?;
        let f = |n: &str| -> Res<BufWriter<File>> { Ok(BufWriter::with_capacity(IO_BUF, File::create(dir.join(n))?)) };
        Ok(SegmentWriter {
            meta: f("meta")?,
            content: f("content")?,
            dir,
            content_len: 0,
            docs: 0,
            deleted: Vec::new(),
            pairs: Vec::new(),
            runs: Vec::new(),
            tris: Vec::new(),
            run_pairs: run_pairs.max(1),
        })
    }

    /// Append a document (its id is the count so far) without indexing its trigrams.
    fn add_raw(&mut self, path: &str, oid: &gix::oid, text: Option<&[u8]>) -> Res<u32> {
        let id = self.docs;
        self.docs += 1;
        let m = &mut self.meta;
        m.write_all(&(path.len() as u32).to_le_bytes())?;
        m.write_all(path.as_bytes())?;
        m.write_all(oid.as_bytes())?;
        m.write_all(&[text.is_some() as u8])?;
        m.write_all(&self.content_len.to_le_bytes())?;
        let len = text.map_or(0, <[u8]>::len);
        m.write_all(&(len as u32).to_le_bytes())?;
        if let Some(t) = text {
            self.content.write_all(t)?;
            self.content_len += len as u64;
        }
        Ok(id)
    }

    /// Append a document and index its trigrams.
    pub fn add(&mut self, path: &str, oid: &gix::oid, text: Option<&[u8]>) -> Res<u32> {
        let id = self.add_raw(path, oid, text)?;
        if let Some(t) = text {
            self.tris.clear();
            self.tris.extend(t.windows(3).map(trigram));
            self.tris.sort_unstable();
            self.tris.dedup();
            self.pairs.extend(self.tris.iter().map(|&t| (t as u64) << 32 | id as u64));
            if self.pairs.len() >= self.run_pairs {
                self.spill()?;
            }
        }
        Ok(id)
    }

    pub fn delete(&mut self, path: &str) {
        self.deleted.push(path.to_owned());
    }

    fn spill(&mut self) -> Res<()> {
        self.pairs.sort_unstable();
        let path = self.dir.join(format!("run-{}", self.runs.len()));
        let mut w = BufWriter::with_capacity(IO_BUF, File::create(&path)?);
        for p in &self.pairs {
            w.write_all(&p.to_le_bytes())?;
        }
        w.flush()?;
        self.pairs.clear();
        self.runs.push(path);
        Ok(())
    }

    fn postings_out(&self) -> Res<PostingsOut> {
        let f = |n: &str| -> Res<BufWriter<File>> { Ok(BufWriter::with_capacity(IO_BUF, File::create(self.dir.join(n))?)) };
        Ok(PostingsOut { dict: f("dict")?, post: f("post")?, post_len: 0, ntri: 0, cur: None, prev: 0 })
    }

    /// Finish with the postings of the trigrams indexed by [`add`](Self::add); write the
    /// segment to `out`, returning its size.
    pub fn finish(mut self, out: &Path) -> Res<u64> {
        let mut po = self.postings_out()?;
        if self.runs.is_empty() {
            self.pairs.sort_unstable();
            for &p in &self.pairs {
                po.push((p >> 32) as u32, p as u32)?;
            }
        } else {
            if !self.pairs.is_empty() {
                self.spill()?;
            }
            self.pairs = Vec::new();
            // k-way merge of the sorted runs.
            let mut readers: Vec<BufReader<File>> =
                self.runs.iter().map(|p| Ok(BufReader::with_capacity(64 << 10, File::open(p)?))).collect::<Res<_>>()?;
            let next = |r: &mut BufReader<File>| -> Res<Option<u64>> {
                let mut b = [0u8; 8];
                match r.read_exact(&mut b) {
                    Ok(()) => Ok(Some(u64::from_le_bytes(b))),
                    Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(None),
                    Err(e) => Err(e.into()),
                }
            };
            let mut heap = BinaryHeap::new();
            for (i, r) in readers.iter_mut().enumerate() {
                if let Some(v) = next(r)? {
                    heap.push(std::cmp::Reverse((v, i)));
                }
            }
            while let Some(std::cmp::Reverse((v, i))) = heap.pop() {
                po.push((v >> 32) as u32, v as u32)?;
                if let Some(n) = next(&mut readers[i])? {
                    heap.push(std::cmp::Reverse((n, i)));
                }
            }
        }
        self.assemble(po, out)
    }

    /// Concatenate header, docs table, content, dictionary and postings into `out`.
    fn assemble(mut self, mut po: PostingsOut, out: &Path) -> Res<u64> {
        let deleted = std::mem::take(&mut self.deleted);
        for p in &deleted {
            self.meta.write_all(&(p.len() as u32).to_le_bytes())?;
            self.meta.write_all(p.as_bytes())?;
        }
        self.meta.flush()?;
        self.content.flush()?;
        po.dict.flush()?;
        po.post.flush()?;
        let len = |n: &str| -> Res<u64> { Ok(std::fs::metadata(self.dir.join(n))?.len()) };
        let docs_off = HEADER as u64;
        let content_off = docs_off + len("meta")?;
        let dict_off = content_off + self.content_len;
        let post_off = dict_off + len("dict")?;
        let end = post_off + po.post_len;
        let tmp = out.with_extension(format!("part-{}", super::unique_id()));
        let mut w = BufWriter::with_capacity(IO_BUF, File::create(&tmp)?);
        w.write_all(MAGIC)?;
        for v in [VERSION, self.docs, deleted.len() as u32, po.ntri] {
            w.write_all(&v.to_le_bytes())?;
        }
        for v in [docs_off, content_off, dict_off, post_off, end] {
            w.write_all(&v.to_le_bytes())?;
        }
        for n in ["meta", "content", "dict", "post"] {
            std::io::copy(&mut File::open(self.dir.join(n))?, &mut w)?;
        }
        w.flush()?;
        drop(w);
        std::fs::rename(&tmp, out)?;
        Ok(end)
    }
}

/// Serialize a segment in memory (tests). Documents keep their order.
#[cfg(test)]
pub fn write_segment(docs: &[DocIn], deleted: &[String]) -> Vec<u8> {
    let scratch = std::env::temp_dir();
    let mut w = SegmentWriter::new(&scratch).expect("segment writer");
    for d in docs {
        w.add(&d.path, &d.oid, d.text.as_deref()).expect("add");
    }
    for p in deleted {
        w.delete(p);
    }
    let out = scratch.join(format!("seg-{}.seg", super::unique_id()));
    w.finish(&out).expect("finish");
    let data = std::fs::read(&out).expect("read segment");
    std::fs::remove_file(&out).ok();
    data
}

impl Segment {
    /// Map the segment file at `path`.
    pub fn open(path: &Path) -> Res<Segment> {
        let f = File::open(path)?;
        // SAFETY: segment files are written once (renamed into place) and never modified.
        let m = unsafe { memmap2::Mmap::map(&f)? };
        Self::from_bytes(Bytes::Map(m))
    }

    #[cfg(test)]
    pub fn parse(data: Vec<u8>) -> Res<Segment> {
        Self::from_bytes(Bytes::Mem(data))
    }

    fn from_bytes(data: Bytes) -> Res<Segment> {
        if data.len() < HEADER || &data[..8] != MAGIC {
            return Err("not a search segment".into());
        }
        let entry = match u32_at(&data, 8)? {
            1 => 8,
            2 => 12,
            _ => return Err("unsupported search segment version".into()),
        };
        let (ndocs, ndel, ntri) = (u32_at(&data, 12)? as usize, u32_at(&data, 16)? as usize, u32_at(&data, 20)? as usize);
        let (docs_off, content_off, dict_off, post_off, end) =
            (u64_at(&data, 24)?, u64_at(&data, 32)?, u64_at(&data, 40)?, u64_at(&data, 48)?, u64_at(&data, 56)?);
        if end != data.len() || !(docs_off <= content_off && content_off <= dict_off && dict_off <= post_off && post_off <= end) {
            return Err("corrupt search segment".into());
        }
        if dict_off + ntri * entry != post_off {
            return Err("corrupt search segment dictionary".into());
        }
        let mut at = docs_off;
        let path = |at: &mut usize| -> Res<String> {
            let n = u32_at(&data, *at)? as usize;
            let s = data.get(*at + 4..*at + 4 + n).ok_or("segment truncated")?;
            *at += 4 + n;
            Ok(String::from_utf8_lossy(s).into_owned())
        };
        let mut docs = Vec::with_capacity(ndocs);
        for _ in 0..ndocs {
            let p = path(&mut at)?;
            let oid = ObjectId::try_from(data.get(at..at + 20).ok_or("segment truncated")?)?;
            let text = data[at + 20] & 1 == 1;
            let start = u64_at(&data, at + 21)?;
            let len = u32_at(&data, at + 29)? as usize;
            at += 33;
            if content_off + start + len > dict_off {
                return Err("corrupt search segment content".into());
            }
            docs.push(DocMeta { path: p, oid, text, start: content_off + start, len });
        }
        let mut deleted = Vec::with_capacity(ndel);
        for _ in 0..ndel {
            deleted.push(path(&mut at)?);
        }
        Ok(Segment { data, docs, deleted, ntri, entry, dict_off, post_off, end })
    }

    pub fn bytes(&self) -> usize {
        self.data.len()
    }

    pub fn content(&self, doc: usize) -> &[u8] {
        let d = &self.docs[doc];
        &self.data[d.start..d.start + d.len]
    }

    /// Dictionary entry `i`: its trigram and the byte range of its postings.
    fn entry_at(&self, i: usize) -> (u32, std::ops::Range<usize>) {
        let e = self.dict_off + i * self.entry;
        let d = &self.data;
        let tri = u32::from_le_bytes(d[e..e + 4].try_into().unwrap());
        let off = |e: usize| -> usize {
            if self.entry == 8 {
                u32::from_le_bytes(d[e + 4..e + 8].try_into().unwrap()) as usize
            } else {
                u64::from_le_bytes(d[e + 4..e + 12].try_into().unwrap()) as usize
            }
        };
        let start = self.post_off + off(e);
        let end = if i + 1 < self.ntri { self.post_off + off(e + self.entry) } else { self.end };
        (tri, start..end)
    }

    fn decode(&self, range: std::ops::Range<usize>) -> impl Iterator<Item = u32> + '_ {
        let mut p = &self.data[range];
        let mut prev = 0u32;
        std::iter::from_fn(move || {
            if p.is_empty() {
                return None;
            }
            let (mut v, mut shift) = (0u32, 0);
            while let Some((&b, rest)) = p.split_first() {
                p = rest;
                v |= ((b & 0x7f) as u32) << shift;
                shift += 7;
                if b & 0x80 == 0 {
                    break;
                }
            }
            prev += v;
            Some(prev)
        })
    }

    /// The doc ids containing trigram `t` (ASCII-lowercased), ascending.
    pub fn postings(&self, t: u32) -> impl Iterator<Item = u32> + '_ {
        let (mut lo, mut hi) = (0usize, self.ntri);
        let mut found = None;
        while lo < hi {
            let mid = (lo + hi) / 2;
            let (k, r) = self.entry_at(mid);
            match k.cmp(&t) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => {
                    found = Some(r);
                    break;
                }
            }
        }
        self.decode(found.unwrap_or(0..0))
    }

    /// Every (trigram, postings range), ascending by trigram.
    fn dictionary(&self) -> impl Iterator<Item = (u32, std::ops::Range<usize>)> + '_ {
        (0..self.ntri).map(|i| self.entry_at(i))
    }
}

/// For each segment (oldest first), which docs are live: not shadowed or deleted by a later one.
pub fn liveness(segs: &[Arc<Segment>]) -> Vec<Vec<bool>> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut out = vec![Vec::new(); segs.len()];
    for (i, s) in segs.iter().enumerate().rev() {
        out[i] = s.docs.iter().map(|d| !seen.contains(d.path.as_str())).collect();
        seen.extend(s.docs.iter().map(|d| d.path.as_str()));
        seen.extend(s.deleted.iter().map(String::as_str));
    }
    out
}

/// Whether blob content is indexed as text: not binary (a NUL in the first 8 KiB), not
/// minified (average line over 4096 bytes). Size is checked before reading.
pub fn is_text(data: &[u8]) -> bool {
    if memchr::memchr(0, &data[..data.len().min(SNIFF)]).is_some() {
        return false;
    }
    let lines = memchr::memchr_iter(b'\n', data).count() + 1;
    data.len() / lines <= MAX_AVG_LINE
}

#[derive(Clone, Copy, PartialEq)]
enum EKind {
    Tree,
    Blob,
}

fn tree_entries(db: &gix::odb::Handle, id: ObjectId, buf: &mut Vec<u8>) -> Res<Vec<(String, EKind, ObjectId)>> {
    let t = db.find_tree(&id, buf)?;
    Ok(t.entries
        .iter()
        .filter_map(|e| {
            // Submodules and symlinks aren't searched.
            let k = if e.mode.is_tree() {
                EKind::Tree
            } else if e.mode.is_blob() {
                EKind::Blob
            } else {
                return None;
            };
            Some((String::from_utf8_lossy(e.filename).into_owned(), k, e.oid.to_owned()))
        })
        .collect())
}

/// Blobs added or changed from tree `a` to tree `b` (`None`: empty), and paths deleted. Equal
/// subtrees are skipped, so the cost follows the change, not the repository.
pub fn diff_trees(
    db: &gix::odb::Handle,
    a: Option<ObjectId>,
    b: Option<ObjectId>,
    prefix: &str,
    added: &mut Vec<(String, ObjectId)>,
    deleted: &mut Vec<String>,
) -> Res<()> {
    if a == b {
        return Ok(());
    }
    let mut buf = Vec::new();
    let ea = match a {
        Some(a) => tree_entries(db, a, &mut buf)?,
        None => Vec::new(),
    };
    let eb = match b {
        Some(b) => tree_entries(db, b, &mut buf)?,
        None => Vec::new(),
    };
    let am: HashMap<&str, (EKind, ObjectId)> = ea.iter().map(|(n, k, o)| (n.as_str(), (*k, *o))).collect();
    let bm: HashMap<&str, (EKind, ObjectId)> = eb.iter().map(|(n, k, o)| (n.as_str(), (*k, *o))).collect();
    let join = |n: &str| if prefix.is_empty() { n.to_owned() } else { format!("{prefix}/{n}") };
    for (name, kb, ob) in &eb {
        let p = join(name);
        let old = am.get(name.as_str()).copied();
        if old == Some((*kb, *ob)) {
            continue;
        }
        match (old, kb) {
            (Some((EKind::Tree, oa)), EKind::Tree) => diff_trees(db, Some(oa), Some(*ob), &p, added, deleted)?,
            (old, EKind::Tree) => {
                if old.is_some() {
                    deleted.push(p.clone());
                }
                diff_trees(db, None, Some(*ob), &p, added, deleted)?
            }
            (old, EKind::Blob) => {
                if let Some((EKind::Tree, oa)) = old {
                    diff_trees(db, Some(oa), None, &p, added, deleted)?;
                }
                added.push((p, *ob));
            }
        }
    }
    for (name, ka, oa) in &ea {
        if bm.contains_key(name.as_str()) {
            continue;
        }
        let p = join(name);
        match ka {
            EKind::Tree => diff_trees(db, Some(*oa), None, &p, added, deleted)?,
            EKind::Blob => deleted.push(p),
        }
    }
    Ok(())
}

fn commit_tree(db: &gix::odb::Handle, id: ObjectId, buf: &mut Vec<u8>) -> Res<ObjectId> {
    let mut id = id;
    loop {
        let o = db.find(&id, buf)?;
        match o.kind {
            gix::objs::Kind::Tag => id = o.decode()?.into_tag().ok_or("bad tag")?.target(),
            gix::objs::Kind::Commit => return Ok(o.decode()?.into_commit().ok_or("bad commit")?.tree()),
            gix::objs::Kind::Tree => return Ok(id),
            gix::objs::Kind::Blob => return Err(format!("{id} is a blob").into()),
        }
    }
}

/// Paths added or changed (with their blob ids) and deleted from commit `base` (`None`:
/// nothing) to `target`, each sorted. Only tree objects are read.
#[allow(clippy::type_complexity)]
pub fn changes(db: &gix::odb::Handle, base: Option<ObjectId>, target: ObjectId) -> Res<(Vec<(String, ObjectId)>, Vec<String>)> {
    let mut buf = Vec::new();
    let a = base.map(|b| commit_tree(db, b, &mut buf)).transpose()?;
    let b = commit_tree(db, target, &mut buf)?;
    let mut added = Vec::new();
    let mut deleted = Vec::new();
    diff_trees(db, a, Some(b), "", &mut added, &mut deleted)?;
    added.sort();
    deleted.sort();
    deleted.dedup();
    Ok((added, deleted))
}

/// What a build wrote.
#[derive(Debug, Default)]
pub struct Built {
    pub docs: usize,
    pub skipped: usize,
    pub deleted: usize,
    pub bytes: u64,
}

/// Write the segment of the change from `base` to `target` to `out`, one blob at a time:
/// memory holds one blob (≤ 1 MiB), the path list and at most [`RUN_PAIRS`] pairs.
pub fn build(db: &gix::odb::Handle, base: Option<ObjectId>, target: ObjectId, scratch: &Path, out: &Path) -> Res<Built> {
    let (added, deleted) = changes(db, base, target)?;
    let mut w = SegmentWriter::new(scratch)?;
    let mut buf = Vec::new();
    let mut b = Built { docs: added.len(), deleted: deleted.len(), ..Default::default() };
    for (path, oid) in &added {
        let size = db.try_header(oid)?.ok_or_else(|| format!("missing blob {oid}"))?.size;
        let mut text = None;
        if size <= MAX_TEXT {
            let data = db.find_blob(oid, &mut buf)?.data;
            if is_text(data) {
                text = Some(data);
            }
        }
        if text.is_none() {
            b.skipped += 1;
        }
        w.add(path, oid, text)?;
    }
    for p in &deleted {
        w.delete(p);
    }
    b.bytes = w.finish(out)?;
    Ok(b)
}

/// Merge segments (oldest first) into one at `out`: the newest version of each path, docs a
/// deletion hides dropped. Deleted paths are kept only when `keep_deleted` (older segments
/// remain below the merged one). Postings are merged, not rebuilt: each input's doc ids are
/// remapped (inputs keep their order, so the remapped lists stay ascending) and content is
/// copied through, so memory holds the doc tables and one dictionary cursor per input.
pub fn merge_to(segs: &[Arc<Segment>], keep_deleted: bool, scratch: &Path, out: &Path) -> Res<u64> {
    // Survivors, newest first.
    let mut seen: HashSet<&str> = HashSet::new();
    let mut keep: Vec<Vec<bool>> = vec![Vec::new(); segs.len()];
    let mut deleted: Vec<&str> = Vec::new();
    for (si, s) in segs.iter().enumerate().rev() {
        keep[si] = s.docs.iter().map(|d| seen.insert(d.path.as_str())).collect();
        for p in &s.deleted {
            if seen.insert(p.as_str()) && keep_deleted {
                deleted.push(p);
            }
        }
    }
    let mut w = SegmentWriter::new(scratch)?;
    let mut remap: Vec<Vec<u32>> = Vec::with_capacity(segs.len());
    for (si, s) in segs.iter().enumerate() {
        let mut m = vec![u32::MAX; s.docs.len()];
        for (di, d) in s.docs.iter().enumerate() {
            if keep[si][di] {
                m[di] = w.add_raw(&d.path, &d.oid, d.text.then(|| s.content(di)))?;
            }
        }
        remap.push(m);
    }
    deleted.sort_unstable();
    for p in deleted {
        w.delete(p);
    }
    let mut po = w.postings_out()?;
    let mut dicts: Vec<_> = segs.iter().map(|s| s.dictionary().peekable()).collect();
    let mut heap = BinaryHeap::new();
    for (si, d) in dicts.iter_mut().enumerate() {
        if let Some((t, _)) = d.peek() {
            heap.push(std::cmp::Reverse((*t, si)));
        }
    }
    let mut group: Vec<usize> = Vec::new();
    while let Some(std::cmp::Reverse((t, si))) = heap.pop() {
        group.clear();
        group.push(si);
        while let Some(std::cmp::Reverse((t2, s2))) = heap.peek().copied() {
            if t2 != t {
                break;
            }
            heap.pop();
            group.push(s2);
        }
        group.sort_unstable();
        for &si in &group {
            let (_, range) = dicts[si].next().expect("peeked");
            for d in segs[si].decode(range) {
                let id = remap[si][d as usize];
                if id != u32::MAX {
                    po.push(t, id)?;
                }
            }
            if let Some((t, _)) = dicts[si].peek() {
                heap.push(std::cmp::Reverse((*t, si)));
            }
        }
    }
    w.assemble(po, out)
}

/// Merge into memory (tests).
#[cfg(test)]
pub fn merge(segs: &[Arc<Segment>], keep_deleted: bool) -> Vec<u8> {
    let scratch = std::env::temp_dir();
    let out = scratch.join(format!("merge-{}.seg", super::unique_id()));
    merge_to(segs, keep_deleted, &scratch, &out).expect("merge");
    let data = std::fs::read(&out).expect("read merged");
    std::fs::remove_file(&out).ok();
    data
}

/// How many of the newest segments to merge into one (1: none) so that at most
/// [`MAX_SEGMENTS`] remain and the last kept segment is at least twice the merged suffix.
pub fn merge_count(bytes: &[u64]) -> usize {
    let n = bytes.len();
    let mut sum = 0u64;
    for k in 1..=n {
        sum += bytes[n - k];
        if n - k < MAX_SEGMENTS && (k == n || bytes[n - k - 1] >= 2 * sum) {
            return k;
        }
    }
    n
}

// ---------------------------------------------------------------------------------------------
// Storage: the disk cache, the in-memory cache, R2 through the gateway.

/// `search/<repo>/<name>.seg` → `<name>`, if the key is well formed and belongs to `repo`.
pub fn key_name<'a>(key: &'a str, repo: &str) -> Option<&'a str> {
    let n = key.strip_prefix("search/")?.strip_prefix(repo)?.strip_prefix('/')?.strip_suffix(".seg")?;
    (!n.is_empty() && n.len() <= 100 && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')).then_some(n)
}

fn cache_path(cfg: &Cfg, repo: &str, name: &str) -> PathBuf {
    cfg.data.join(repo).join("search").join(format!("{name}.seg"))
}

/// Mapped segments, by key. Their pages live in the page cache, not the heap; this only bounds
/// how many stay mapped.
struct MemCache {
    map: HashMap<String, Arc<Segment>>,
}
const MAX_MAPPED: usize = 256;

fn mem() -> &'static Mutex<MemCache> {
    static M: OnceLock<Mutex<MemCache>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(MemCache { map: HashMap::new() }))
}

fn remember(key: &str, s: Arc<Segment>) {
    let mut m = mem().lock().unwrap_or_else(|e| e.into_inner());
    if m.map.len() >= MAX_MAPPED {
        m.map.clear();
    }
    m.map.insert(key.to_owned(), s);
}

/// Forget every segment of `repo` that `live` doesn't name: its disk cache file and its mapping
/// (an open `Arc` keeps its pages valid until dropped). An index run calls this with the
/// segments it answers, so what it merged away or rebuilt over, and what a lost swap left
/// behind, no longer fills the disk and the map until `MAX_MAPPED`. A swap the repository
/// loses leaves its live segments out of this set; a search downloads them again (one GET each).
fn keep_only(cfg: &Cfg, repo: &str, live: &[SegRef]) {
    let names: std::collections::HashSet<&str> = live.iter().filter_map(|s| key_name(&s.key, repo)).collect();
    mem().lock().unwrap_or_else(|e| e.into_inner()).map.retain(|k, _| key_name(k, repo).is_none_or(|n| names.contains(n)));
    let dir = cfg.data.join(repo).join("search");
    let Ok(entries) = std::fs::read_dir(&dir) else { return };
    for e in entries.flatten() {
        let path = e.path();
        // Downloads in flight are `<name>.tmp-<id>`, not `.seg`: left alone.
        let name = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".seg"));
        if name.is_some_and(|n| !names.contains(n)) {
            std::fs::remove_file(&path).ok();
        }
    }
}

/// The segment stored under `key`: mapped already, on disk, or downloaded (one internal GET,
/// streamed to disk).
pub fn load(cfg: &Cfg, repo: &str, key: &str) -> Res<Arc<Segment>> {
    let name = key_name(key, repo).ok_or_else(|| format!("invalid segment key {key}"))?;
    if let Some(s) = mem().lock().unwrap_or_else(|e| e.into_inner()).map.get(key) {
        return Ok(s.clone());
    }
    let path = cache_path(cfg, repo, name);
    if !path.exists() {
        let resp = super::internal_get(cfg, &format!("{}/internal/{key}", cfg.gateway), key).call()?;
        std::fs::create_dir_all(path.parent().ok_or("bad path")?)?;
        let tmp = path.with_extension(format!("tmp-{}", super::unique_id()));
        let res = (|| -> Res<()> {
            let mut f = BufWriter::with_capacity(IO_BUF, File::create(&tmp)?);
            std::io::copy(&mut resp.into_body().into_with_config().limit(u64::MAX).reader(), &mut f)?;
            f.flush()?;
            Ok(())
        })();
        if let Err(e) = res {
            std::fs::remove_file(&tmp).ok();
            return Err(e);
        }
        std::fs::rename(&tmp, &path)?;
    }
    let s = Arc::new(Segment::open(&path)?);
    remember(key, s.clone());
    Ok(s)
}

/// Store a new segment from the file at `file`: moved into the disk cache, uploaded to R2
/// (through `/internal/<key>`, single put or multipart, one ≤ 64 MiB part in memory at a
/// time), mapped.
fn save(cfg: &Cfg, repo: &str, key: &str, file: &Path) -> Res<Arc<Segment>> {
    let name = key_name(key, repo).ok_or_else(|| format!("invalid segment key {key}"))?;
    let path = cache_path(cfg, repo, name);
    std::fs::create_dir_all(path.parent().ok_or("bad path")?)?;
    std::fs::rename(file, &path)?;
    if let Err(e) = super::upload_to(cfg, &format!("{}/internal/{key}", cfg.gateway), key, &path) {
        std::fs::remove_file(&path).ok();
        return Err(e);
    }
    let s = Arc::new(Segment::open(&path)?);
    remember(key, s.clone());
    Ok(s)
}

// ---------------------------------------------------------------------------------------------
// HTTP

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SegRef {
    pub key: String,
    pub docs: u64,
    pub bytes: u64,
}

#[derive(Deserialize)]
pub struct IndexReq {
    #[serde(default)]
    pub packs: Vec<String>,
    pub base: Option<String>,
    pub target: String,
    #[serde(default)]
    pub segments: Vec<SegRef>,
    pub prefix: String,
}

#[derive(Serialize, Debug)]
pub struct IndexRes {
    pub indexed: String,
    pub segments: Vec<SegRef>,
    pub drop: Vec<String>,
    pub stats: Value,
}

/// A repository's index build in flight, from before it fills its packs until it answers.
/// githost.ai, 2026-12-15: about 30 builds of one repository's index queued behind each other (the
/// process runs one build at a time), each holding a thread, its packs' `Using` and a gateway
/// call for some 640 s, until the container's connection dropped and all failed together.
pub(crate) struct IndexFlight(String);

impl IndexFlight {
    fn flights() -> &'static Mutex<std::collections::HashSet<String>> {
        static F: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
        F.get_or_init(Mutex::default)
    }

    /// The repository's flight, or None while another holds it.
    pub(crate) fn take(repo: &str) -> Option<IndexFlight> {
        Self::flights().lock().unwrap_or_else(|e| e.into_inner()).insert(repo.to_owned()).then(|| IndexFlight(repo.to_owned()))
    }
}

impl Drop for IndexFlight {
    fn drop(&mut self) {
        Self::flights().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

pub fn handle(cfg: &Cfg, repo: &str, op: &str, body: &[u8]) -> (u16, Value) {
    let r = match op {
        "index" => {
            // One build per repository at a time: another one asked meanwhile is answered at
            // once, not queued (the gateway retries it later, from the manifest this one leaves).
            let Some(_flight) = IndexFlight::take(repo) else {
                return (409, json!({"error": "indexing", "message": "an index build for this repository is already running"}));
            };
            serde_json::from_slice(body).map_err(Into::into).and_then(|r| index_in_background(cfg, repo, r)).map(|r| json!(r))
        }
        "query" => match serde_json::from_slice(body) {
            Err(e) => return (422, json!({"error": e.to_string()})),
            Ok(r) => match crate::search_query::query(cfg, r) {
                Err(crate::search_query::QueryError::Invalid(e)) => return (422, json!({"error": e})),
                Err(crate::search_query::QueryError::Failed(e)) => Err(e),
                Ok(v) => Ok(v),
            },
        },
        "commits" => match serde_json::from_slice(body) {
            Err(e) => return (422, json!({"error": e.to_string()})),
            Ok(r) => commits(cfg, r),
        },
        _ => return (404, json!({"error": "not found"})),
    };
    match r {
        Ok(v) => (200, v),
        Err(e) => {
            eprintln!("search {op} {repo}: {e}");
            (500, json!({"error": e.to_string()}))
        }
    }
}

/// Commit search's display data: a page's commits, read from several repositories in one call.
#[derive(serde::Deserialize)]
pub struct CommitsReq {
    pub repos: Vec<CommitsRepo>,
}

#[derive(serde::Deserialize)]
pub struct CommitsRepo {
    pub repo: String,
    #[serde(default)]
    pub packs: Vec<String>,
    pub oids: Vec<String>,
}

/// Repositories and commits one `commits` call reads (the gateway asks for ≤5 and one page).
const COMMITS_REPOS: usize = 5;
const COMMITS_OIDS: usize = 100;

/// `POST /repos/<any>/search/commits` `{repos: [{repo, packs, oids}]}` →
/// `{repos: {<repo>: [commit | null]}}`, each commit as the `commits` code action shapes it
/// (`api::commit_json`), null for one that isn't there.
fn commits(cfg: &Cfg, r: CommitsReq) -> Res<Value> {
    if r.repos.len() > COMMITS_REPOS || r.repos.iter().map(|x| x.oids.len()).sum::<usize>() > COMMITS_OIDS {
        return Err(format!("at most {COMMITS_REPOS} repositories and {COMMITS_OIDS} commits").into());
    }
    let mut out = serde_json::Map::new();
    for x in &r.repos {
        if !crate::code::valid_repo(&x.repo) {
            return Err(format!("bad repository {}", x.repo).into());
        }
        let view = crate::View::of(cfg, &x.repo, &x.packs)?;
        let g = crate::api::open(view.dir())?;
        let list = crate::api::commits(&g, &json!({"oids": x.oids}))?;
        out.insert(x.repo.clone(), list);
    }
    Ok(json!({"repos": out}))
}

// ---------------------------------------------------------------------------------------------
// Indexing never slows git operations: one build at a time per engine, on its own thread at
// background priority (CPU and, on macOS, I/O), with pack downloads done beforehand on the
// request thread so the low-priority thread never holds the pack-fill lock.

static GIT_STARTED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static GIT_ACTIVE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// A git operation (receive, fetch, repack, API read) in flight, for overlap accounting.
pub struct GitOp;
impl GitOp {
    pub fn start() -> GitOp {
        GIT_STARTED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        GIT_ACTIVE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        GitOp
    }
}
impl Drop for GitOp {
    fn drop(&mut self) {
        GIT_ACTIVE.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}

/// The calling thread gives way to every other from here on.
pub(crate) fn lower_thread_priority() {
    // SAFETY: plain syscalls on the calling thread.
    #[cfg(target_os = "linux")]
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, libc::gettid() as libc::id_t, 19);
    }
    #[cfg(target_os = "macos")]
    unsafe {
        libc::setpriority(libc::PRIO_DARWIN_THREAD, 0, libc::PRIO_DARWIN_BG);
    }
}

fn thread_cpu() -> Duration {
    let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: writes into `ts`.
    unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) };
    Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32)
}

/// `GITHOST_SEARCH_INDEX=off` refuses index runs (for measuring git with indexing off).
fn indexing_enabled() -> bool {
    std::env::var("GITHOST_SEARCH_INDEX").map_or(true, |v| v != "off")
}

/// Run [`index`] single-flight on a background-priority thread; adds to `stats`: `wait_ms`
/// (queued behind another run), `cpu_ms` (the build thread's CPU), `git_overlap` (whether a git
/// operation was in flight at any point of the run).
pub fn index_in_background(cfg: &Cfg, repo: &str, r: IndexReq) -> Res<IndexRes> {
    use std::sync::atomic::Ordering::Relaxed;
    if !indexing_enabled() {
        return Err("search indexing is off (GITHOST_SEARCH_INDEX=off)".into());
    }
    static ONE: Mutex<()> = Mutex::new(());
    // Downloads at normal priority, holding the fill lock only while packs download.
    let _using = ensure_packs(cfg, repo, &r.packs)?;
    let (cfg, repo) = (cfg.clone(), repo.to_owned());
    let t0 = Instant::now();
    let h = std::thread::Builder::new().name("search-index".into()).spawn(move || -> Res<IndexRes> {
        lower_thread_priority();
        let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
        let wait = t0.elapsed();
        let (started, active) = (GIT_STARTED.load(Relaxed), GIT_ACTIVE.load(Relaxed));
        let cpu0 = thread_cpu();
        let t1 = Instant::now();
        let mut res = index(&cfg, &repo, r)?;
        keep_only(&cfg, &repo, &res.segments);
        let overlap = active > 0 || GIT_STARTED.load(Relaxed) > started || GIT_ACTIVE.load(Relaxed) > 0;
        let cpu = thread_cpu() - cpu0;
        res.stats["wait_ms"] = json!(wait.as_millis() as u64);
        res.stats["cpu_ms"] = json!(cpu.as_millis() as u64);
        res.stats["git_overlap"] = json!(overlap);
        timing!(
            "search index {repo}: wall {:?}, cpu {:?}, waited {:?}, overlapped git: {overlap}",
            t1.elapsed(),
            cpu,
            wait
        );
        Ok(res)
    })?;
    h.join().map_err(|_| "index thread panicked")?
}

/// Whether `base` is `target` or one of its ancestors; false when either is missing.
fn is_ancestor(db: &gix::odb::Handle, base: ObjectId, target: ObjectId) -> bool {
    let mut graph = gix::revwalk::Graph::new(db, None);
    gix::revision::plumbing::merge_base(base, &[target], &mut graph).ok().flatten().is_some_and(|m| *m.first() == base)
}

/// Index `target`: one new segment of the change since `base` (everything, without a base or
/// segments), merged with the smallest suffix that restores the geometric rule.
pub fn index(cfg: &Cfg, repo: &str, r: IndexReq) -> Res<IndexRes> {
    let t0 = std::time::Instant::now();
    let key = format!("{}.seg", r.prefix);
    key_name(&key, repo).ok_or("invalid prefix")?;
    let target = ObjectId::from_hex(r.target.as_bytes())?;
    let mut base = r.base.as_deref().map(|b| ObjectId::from_hex(b.as_bytes())).transpose()?;
    let mut old = r.segments.clone();
    let mut drop = Vec::new();
    if base.is_none() || old.is_empty() {
        base = None;
        drop.extend(old.drain(..).map(|s| s.key));
    }
    if base == Some(target) {
        return Ok(IndexRes { indexed: r.target, segments: old, drop, stats: json!({"docs": 0, "skipped": 0, "bytes": 0, "ms": 0}) });
    }
    let _using = ensure_packs(cfg, repo, &r.packs)?;
    let db = odb(cfg, repo)?;
    // A non-fast-forward (the base isn't the target's ancestor, or is gone from the packs) may
    // have taken text off the branch that older segments still hold, and a geometric merge may
    // never reach the large old one: rebuild, so nothing pushed away stays in storage.
    if let Some(b) = base.filter(|&b| !is_ancestor(&db, b, target)) {
        eprintln!("search index {repo}: {b} is not an ancestor of {target}: rebuilding");
        base = None;
        drop.extend(old.drain(..).map(|s| s.key));
    }
    let scratch = cfg.data.join("tmp");
    std::fs::create_dir_all(&scratch)?;
    let fresh = scratch.join(format!("index-{}.seg", super::unique_id()));
    let _rm_fresh = super::RemoveOnDrop(fresh.clone());
    let b = build(&db, base, target, &scratch, &fresh)?;
    let t_build = t0.elapsed();
    if b.docs == 0 && b.deleted == 0 && !old.is_empty() {
        return Ok(IndexRes {
            indexed: r.target,
            segments: old,
            drop,
            stats: json!({"docs": 0, "skipped": 0, "bytes": 0, "ms": t0.elapsed().as_millis() as u64}),
        });
    }
    let mut sizes: Vec<u64> = old.iter().map(|s| s.bytes).collect();
    sizes.push(b.bytes);
    let k = merge_count(&sizes);
    let merged_path = scratch.join(format!("merge-{}.seg", super::unique_id()));
    let _rm_merged = super::RemoveOnDrop(merged_path.clone());
    let (file, merged) = if k == 1 {
        (&fresh, 0)
    } else {
        let keep = old.len() + 1 - k;
        let mut segs = Vec::with_capacity(k);
        for s in &old[keep..] {
            segs.push(load(cfg, repo, &s.key)?);
        }
        segs.push(Arc::new(Segment::open(&fresh)?));
        merge_to(&segs, keep > 0, &scratch, &merged_path)?;
        drop.extend(old.drain(keep..).map(|s| s.key));
        (&merged_path, k)
    };
    let seg = save(cfg, repo, &key, file)?;
    let bytes = seg.bytes() as u64;
    old.push(SegRef { key, docs: seg.docs.len() as u64, bytes });
    let ms = t0.elapsed().as_millis() as u64;
    let (ndocs, skipped) = (b.docs, b.skipped);
    timing!(
        "search index {repo}: {ndocs} docs ({skipped} path-only), {} deleted, built {:?}, segment {bytes} bytes (merged {merged}), {ms} ms",
        b.deleted, t_build
    );
    Ok(IndexRes { indexed: r.target, segments: old, drop, stats: json!({"docs": ndocs, "skipped": skipped, "bytes": bytes, "ms": ms}) })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub fn doc(path: &str, text: &str) -> DocIn {
        DocIn { path: path.into(), oid: ObjectId::null(gix::hash::Kind::Sha1), text: Some(text.as_bytes().to_vec()) }
    }

    #[test]
    fn segment_roundtrip_and_postings() {
        let docs = vec![doc("a.rs", "fn main() {}\n"), DocIn { path: "b.bin".into(), oid: ObjectId::null(gix::hash::Kind::Sha1), text: None }, doc("c.txt", "Main street")];
        let data = write_segment(&docs, &["gone.txt".into()]);
        let s = Segment::parse(data).unwrap();
        assert_eq!(s.docs.len(), 3);
        assert_eq!(s.deleted, vec!["gone.txt".to_string()]);
        assert_eq!(s.content(0), b"fn main() {}\n");
        assert!(!s.docs[1].text);
        assert_eq!(s.content(2), b"Main street");
        assert_eq!(s.postings(trigram(b"mai")).collect::<Vec<_>>(), vec![0, 2]);
        assert_eq!(s.postings(trigram(b"MAI")).collect::<Vec<_>>(), vec![0, 2]);
        assert_eq!(s.postings(trigram(b"str")).collect::<Vec<_>>(), vec![2]);
        assert_eq!(s.postings(trigram(b"zzz")).count(), 0);
    }

    #[test]
    fn postings_large_ids() {
        let docs: Vec<DocIn> = (0..1000).map(|i| doc(&format!("f{i}"), if i % 333 == 0 { "needle" } else { "hay" })).collect();
        let s = Segment::parse(write_segment(&docs, &[])).unwrap();
        assert_eq!(s.postings(trigram(b"eed")).collect::<Vec<_>>(), vec![0, 333, 666, 999]);
    }

    #[test]
    fn spilled_runs_equal_in_memory_build() {
        let docs: Vec<DocIn> = (0..300).map(|i| doc(&format!("d/{i:03}"), &format!("alpha{i} beta {} gamma{}", i * 7, i % 13))).collect();
        let scratch = std::env::temp_dir();
        let write = |run_pairs: usize| -> Vec<u8> {
            let mut w = SegmentWriter::with_runs(&scratch, run_pairs).unwrap();
            for d in &docs {
                w.add(&d.path, &d.oid, d.text.as_deref()).unwrap();
            }
            w.delete("gone");
            let out = scratch.join(format!("spill-{}.seg", crate::unique_id()));
            w.finish(&out).unwrap();
            let data = std::fs::read(&out).unwrap();
            std::fs::remove_file(&out).ok();
            data
        };
        let one = write(usize::MAX);
        let spilled = write(97); // dozens of runs
        assert_eq!(one, spilled);
        let s = Segment::parse(spilled).unwrap();
        assert_eq!(s.postings(trigram(b"amm")).count(), 300);
    }

    #[test]
    fn opens_mapped_and_reads_v1() {
        let data = write_segment(&[doc("a", "needle")], &[]);
        let p = std::env::temp_dir().join(format!("m-{}.seg", crate::unique_id()));
        std::fs::write(&p, &data).unwrap();
        let s = Segment::open(&p).unwrap();
        assert_eq!(s.postings(trigram(b"eed")).collect::<Vec<_>>(), vec![0]);
        std::fs::remove_file(&p).ok();
        // A v1 segment (u32 dictionary offsets), as the first build wrote them.
        let mut v1 = data[..HEADER].to_vec();
        v1[8..12].copy_from_slice(&1u32.to_le_bytes());
        let (dict_off, post_off) = (u64_at(&data, 40).unwrap(), u64_at(&data, 48).unwrap());
        let ntri = (post_off - dict_off) / 12;
        v1.extend_from_slice(&data[HEADER..dict_off]);
        for i in 0..ntri {
            let e = dict_off + i * 12;
            v1.extend_from_slice(&data[e..e + 4]);
            v1.extend_from_slice(&(u64_at(&data, e + 4).unwrap() as u32).to_le_bytes());
        }
        let shrink = (ntri * 4) as u64;
        v1.extend_from_slice(&data[post_off..]);
        for at in [48, 56] {
            let v = u64_at(&data, at).unwrap() as u64 - shrink;
            v1[at..at + 8].copy_from_slice(&v.to_le_bytes());
        }
        let s = Segment::parse(v1).unwrap();
        assert_eq!(s.postings(trigram(b"eed")).collect::<Vec<_>>(), vec![0]);
    }

    #[test]
    fn text_detection() {
        assert!(is_text(b"hello\nworld\n"));
        assert!(!is_text(b"hel\0lo"));
        assert!(!is_text(&vec![b'a'; 10_000]));
        let mut long = vec![b'a'; 4000];
        long.push(b'\n');
        long.extend(vec![b'b'; 4000]);
        assert!(is_text(&long));
    }

    #[test]
    fn shadowing_and_merge() {
        let s1 = Arc::new(Segment::parse(write_segment(&[doc("a", "one"), doc("b", "two"), doc("c", "three")], &[])).unwrap());
        let s2 = Arc::new(Segment::parse(write_segment(&[doc("a", "uno")], &["b".into()])).unwrap());
        let live = liveness(&[s1.clone(), s2.clone()]);
        assert_eq!(live, vec![vec![false, false, true], vec![true]]);
        // Merge the whole list: deletions vanish, a's newest content wins.
        let m = Segment::parse(merge(&[s1.clone(), s2.clone()], false)).unwrap();
        // Survivors keep their segments' order (oldest first), so remapped postings stay sorted.
        let paths: Vec<&str> = m.docs.iter().map(|d| d.path.as_str()).collect();
        assert_eq!(paths, vec!["c", "a"]);
        assert_eq!(m.content(1), b"uno");
        assert_eq!(m.postings(trigram(b"uno")).collect::<Vec<_>>(), vec![1]);
        assert_eq!(m.postings(trigram(b"thr")).collect::<Vec<_>>(), vec![0]);
        assert_eq!(m.postings(trigram(b"two")).count(), 0);
        assert!(m.deleted.is_empty());
        // Merge only a suffix: deletions are kept for the segments below.
        let s3 = Arc::new(Segment::parse(write_segment(&[doc("c", "drei")], &[])).unwrap());
        let m = Segment::parse(merge(&[s2.clone(), s3], true)).unwrap();
        assert_eq!(m.deleted, vec!["b".to_string()]);
        assert_eq!(m.docs.len(), 2);
    }

    #[test]
    fn geometric_merge_count() {
        assert_eq!(merge_count(&[100]), 1);
        assert_eq!(merge_count(&[100, 10]), 1);
        assert_eq!(merge_count(&[100, 60]), 2);
        assert_eq!(merge_count(&[1000, 100, 40, 30]), 3);
        assert_eq!(merge_count(&[1000, 100, 60, 25]), 1);
        assert_eq!(merge_count(&[1000, 300, 40, 20]), 1);
        // More than 8: merge until 8 remain.
        assert_eq!(merge_count(&[1 << 20, 1 << 18, 1 << 16, 1 << 14, 1 << 12, 1 << 10, 1 << 8, 1 << 6, 1 << 4]), 2);
    }

    /// A git repository built with the git CLI, opened as an object database.
    pub struct TestRepo {
        pub dir: PathBuf,
    }

    impl TestRepo {
        pub fn new(name: &str) -> TestRepo {
            let dir = std::env::temp_dir().join(format!("githost-search-{name}-{}", crate::unique_id()));
            std::fs::create_dir_all(&dir).unwrap();
            let t = TestRepo { dir };
            t.git(&["init", "-q", "-b", "main"]);
            t
        }
        pub fn git(&self, args: &[&str]) -> String {
            let o = std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
                .args(args)
                .current_dir(&self.dir)
                .output()
                .unwrap();
            assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
            String::from_utf8(o.stdout).unwrap().trim().to_owned()
        }
        pub fn write(&self, path: &str, data: &[u8]) {
            let p = self.dir.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, data).unwrap();
        }
        pub fn commit(&self) -> ObjectId {
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "--allow-empty", "-m", "c"]);
            ObjectId::from_hex(self.git(&["rev-parse", "HEAD"]).as_bytes()).unwrap()
        }
        pub fn odb(&self) -> gix::odb::Handle {
            gix::odb::at(self.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap()
        }
    }
    impl Drop for TestRepo {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }

    fn build_seg(db: &gix::odb::Handle, base: Option<ObjectId>, target: ObjectId) -> (Arc<Segment>, usize) {
        let scratch = std::env::temp_dir();
        let out = scratch.join(format!("t-{}.seg", crate::unique_id()));
        let b = build(db, base, target, &scratch, &out).unwrap();
        let s = Segment::parse(std::fs::read(&out).unwrap()).unwrap();
        std::fs::remove_file(&out).ok();
        assert_eq!(b.bytes as usize, s.bytes());
        (Arc::new(s), b.skipped)
    }

    /// Every trigram's postings as the set of paths it names.
    fn index_map(s: &Segment) -> std::collections::BTreeMap<u32, std::collections::BTreeSet<String>> {
        s.dictionary().map(|(t, r)| (t, s.decode(r).map(|d| s.docs[d as usize].path.clone()).collect())).collect()
    }

    fn live_paths(segs: &[Arc<Segment>]) -> Vec<String> {
        let live = liveness(segs);
        let mut out: Vec<String> = segs
            .iter()
            .enumerate()
            .flat_map(|(i, s)| s.docs.iter().enumerate().filter(|(j, _)| live[i][*j]).map(|(_, d)| d.path.clone()).collect::<Vec<_>>())
            .collect();
        out.sort();
        out
    }

    #[test]
    fn full_and_incremental_builds_from_git() {
        let r = TestRepo::new("build");
        r.write("src/main.rs", b"fn main() { needle(); }\n");
        r.write("src/util/mod.rs", b"pub fn needle() {}\n");
        r.write("README.md", b"# readme\n");
        r.write("bin/blob.dat", b"\0\x01binary");
        r.write("big.txt", &vec![b'x'; (MAX_TEXT + 1) as usize]);
        r.write("dir2file/a.txt", b"a\n");
        let c1 = r.commit();
        let db = r.odb();
        let (s1, skipped) = build_seg(&db, None, c1);
        assert_eq!(skipped, 2);
        assert_eq!(live_paths(std::slice::from_ref(&s1)), vec!["README.md", "big.txt", "bin/blob.dat", "dir2file/a.txt", "src/main.rs", "src/util/mod.rs"]);
        let i = s1.docs.iter().position(|d| d.path == "bin/blob.dat").unwrap();
        assert!(!s1.docs[i].text);

        // Change one file, delete a directory, add one, and turn a directory into a file.
        r.write("src/main.rs", b"fn main() { other(); }\n");
        std::fs::remove_dir_all(r.dir.join("src/util")).unwrap();
        r.write("NEW.md", b"new needle\n");
        std::fs::remove_dir_all(r.dir.join("dir2file")).unwrap();
        r.write("dir2file", b"now a file\n");
        let c2 = r.commit();
        let db = r.odb();
        let (s2, _) = build_seg(&db, Some(c1), c2);
        let mut changed: Vec<&str> = s2.docs.iter().map(|d| d.path.as_str()).collect();
        changed.sort();
        assert_eq!(changed, vec!["NEW.md", "dir2file", "src/main.rs"]);
        assert_eq!(s2.deleted, vec!["dir2file/a.txt".to_string(), "src/util/mod.rs".to_string()]);
        let segs = vec![s1.clone(), s2.clone()];
        assert_eq!(live_paths(&segs), vec!["NEW.md", "README.md", "big.txt", "bin/blob.dat", "dir2file", "src/main.rs"]);

        // The merged index equals a full build of c2.
        let merged = Segment::parse(merge(&segs, false)).unwrap();
        let (full, _) = build_seg(&db, None, c2);
        let docs = |s: &Segment| {
            let mut v = s.docs.iter().enumerate().map(|(i, d)| (d.path.clone(), d.oid, s.content(i).to_vec())).collect::<Vec<_>>();
            v.sort();
            v
        };
        assert_eq!(docs(&merged), docs(&full));
        assert!(merged.deleted.is_empty());
        // Merged postings (remapped, not rebuilt) name the same files as a fresh build's.
        assert_eq!(index_map(&merged), index_map(&full));

        // Nothing changed: no docs, no deletions.
        let (docs, deleted) = changes(&db, Some(c2), c2).unwrap();
        assert!(docs.is_empty() && deleted.is_empty());
    }

    #[test]
    fn ancestry_decides_a_rebuild() {
        let t = TestRepo::new("ancestry");
        t.write("a.txt", b"a");
        let c1 = t.commit();
        t.write("secret.txt", b"hunter2");
        let c2 = t.commit();
        t.git(&["reset", "-q", "--hard", &c1.to_string()]);
        t.write("b.txt", b"b");
        let c3 = t.commit();
        let db = t.odb();
        assert!(is_ancestor(&db, c1, c2) && is_ancestor(&db, c1, c3), "fast-forwards");
        assert!(!is_ancestor(&db, c2, c3), "a force-push away from c2");
        assert!(!is_ancestor(&db, c3, c1), "a rewind");
        let gone = ObjectId::from_hex(b"0123456789012345678901234567890123456789").unwrap();
        assert!(!is_ancestor(&db, gone, c3), "a base gone from the packs");
    }

    #[test]
    fn keys() {
        assert_eq!(key_name("search/r/abc-1.seg", "r"), Some("abc-1"));
        assert_eq!(key_name("search/r/../x.seg", "r"), None);
        assert_eq!(key_name("search/rr/a.seg", "r"), None);
        assert_eq!(key_name("packs/r/a.seg", "r"), None);
    }

    /// After an index run, only the segments it answers stay cached for the repository: the
    /// ones it dropped leave the disk and the map; downloads in flight and other repositories'
    /// segments stay.
    #[test]
    fn an_index_run_forgets_the_segments_it_dropped() {
        let dir = std::env::temp_dir().join(format!("githost-search-keep-{}", crate::unique_id()));
        let cfg = Cfg { data: dir.clone(), ..crate::upload_tests::cfg("") };
        let (repo, other) = ("r-keep", "r-keep-other");
        let seg = |key: &str| SegRef { key: key.into(), docs: 0, bytes: 0 };
        let empty = || Arc::new(Segment::parse(write_segment(&[], &[])).unwrap());
        for (r, name) in [(repo, "old.seg"), (repo, "live.seg"), (repo, "live.tmp-1"), (other, "x.seg")] {
            let p = cfg.data.join(r).join("search");
            std::fs::create_dir_all(&p).unwrap();
            std::fs::write(p.join(name), b"").unwrap();
        }
        for key in ["search/r-keep/old.seg", "search/r-keep/live.seg", "search/r-keep-other/x.seg"] {
            remember(key, empty());
        }
        let held = mem().lock().unwrap().map.get("search/r-keep/old.seg").cloned().unwrap();
        keep_only(&cfg, repo, &[seg("search/r-keep/live.seg")]);
        let on_disk = |r: &str, n: &str| cfg.data.join(r).join("search").join(n).exists();
        assert!(!on_disk(repo, "old.seg"), "the dropped segment's file is gone");
        assert!(on_disk(repo, "live.seg") && on_disk(repo, "live.tmp-1") && on_disk(other, "x.seg"));
        let m = mem().lock().unwrap();
        assert!(!m.map.contains_key("search/r-keep/old.seg"), "and its mapping");
        assert!(m.map.contains_key("search/r-keep/live.seg") && m.map.contains_key("search/r-keep-other/x.seg"));
        drop(m);
        assert_eq!(held.docs.len(), 0, "a search holding the dropped segment still reads it");
        std::fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod flight_tests {
    use super::*;

    /// One index build per repository: a second asked while the first runs is refused at once;
    /// another repository's isn't held up; once the first ends, the next is taken.
    #[test]
    fn index_builds_are_single_flight_per_repository() {
        let first = IndexFlight::take("r-flight").expect("the first build");
        assert!(IndexFlight::take("r-flight").is_none(), "a second build of the same repository waits for nothing");
        let other = IndexFlight::take("r-other").expect("another repository");
        let busy = handle(&crate::upload_tests::cfg(""), "r-flight", "index", b"{}");
        assert_eq!(busy.0, 409, "answered at once, busy: {:?}", busy.1);
        drop(first);
        assert!(IndexFlight::take("r-flight").is_some(), "taken again once the first ends");
        drop(other);
    }
}
