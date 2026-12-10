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
//! Segment format, version 1, little-endian:
//! ```text
//! header (64 bytes): magic "GHSEG\0\0\0", u32 version, u32 docs, u32 deleted, u32 trigrams,
//!                    u64 docs_off, u64 content_off, u64 dict_off, u64 post_off, u64 end
//! docs:     per doc: u32 path_len, path, [20] blob id, u8 flags (1 = text), u64 content offset
//!           (relative to content_off), u32 content length; then per deleted path: u32 len, path
//! content:  the text documents' bytes, concatenated
//! dict:     per trigram, ascending: u32 trigram (3 ASCII-lowercased bytes, big-endian in the
//!           low 24 bits), u32 offset of its postings relative to post_off
//! postings: per trigram, ascending doc ids as delta varints (first delta from 0)
//! ```
//! Positions aren't stored: candidates are verified against content.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use gix::ObjectId;
use gix::objs::{FindExt, FindHeader};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Cfg, PART, Res, ensure_packs, odb};

pub const MAX_SEGMENTS: usize = 8;
/// Blobs larger than this are listed by path only.
pub const MAX_TEXT: u64 = 1 << 20;
/// Bytes checked for a NUL (binary).
const SNIFF: usize = 8 << 10;
/// Average line length above which a file counts as minified (path only).
const MAX_AVG_LINE: usize = 4096;
const MAGIC: &[u8; 8] = b"GHSEG\0\0\0";
const VERSION: u32 = 1;
const HEADER: usize = 64;

/// A document to write into a segment.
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

/// A parsed segment, held in memory.
pub struct Segment {
    data: Vec<u8>,
    pub docs: Vec<DocMeta>,
    pub deleted: Vec<String>,
    ntri: usize,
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

fn put_varint(out: &mut Vec<u8>, mut v: u32) {
    while v >= 0x80 {
        out.push(v as u8 | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

/// Serialize a segment. Documents keep their order (their ids are their positions).
pub fn write_segment(docs: &[DocIn], deleted: &[String]) -> Vec<u8> {
    // (trigram << 32 | doc) for every distinct trigram of every text doc, sorted: the postings.
    let mut pairs: Vec<u64> = Vec::new();
    let mut tris: Vec<u32> = Vec::new();
    for (id, d) in docs.iter().enumerate() {
        let Some(t) = &d.text else { continue };
        tris.clear();
        tris.extend(t.windows(3).map(trigram));
        tris.sort_unstable();
        tris.dedup();
        pairs.extend(tris.iter().map(|&t| (t as u64) << 32 | id as u64));
    }
    pairs.sort_unstable();

    let mut meta = Vec::new();
    let mut content_len = 0usize;
    for d in docs {
        meta.extend_from_slice(&(d.path.len() as u32).to_le_bytes());
        meta.extend_from_slice(d.path.as_bytes());
        meta.extend_from_slice(d.oid.as_bytes());
        meta.push(d.text.is_some() as u8);
        let len = d.text.as_ref().map_or(0, Vec::len);
        meta.extend_from_slice(&(content_len as u64).to_le_bytes());
        meta.extend_from_slice(&(len as u32).to_le_bytes());
        content_len += len;
    }
    for p in deleted {
        meta.extend_from_slice(&(p.len() as u32).to_le_bytes());
        meta.extend_from_slice(p.as_bytes());
    }
    let mut dict = Vec::new();
    let mut post = Vec::new();
    let mut i = 0;
    let mut ntri = 0u32;
    while i < pairs.len() {
        let t = (pairs[i] >> 32) as u32;
        dict.extend_from_slice(&t.to_le_bytes());
        dict.extend_from_slice(&(post.len() as u32).to_le_bytes());
        ntri += 1;
        let mut prev = 0u32;
        while i < pairs.len() && (pairs[i] >> 32) as u32 == t {
            let doc = pairs[i] as u32;
            put_varint(&mut post, doc - prev);
            prev = doc;
            i += 1;
        }
    }
    let docs_off = HEADER;
    let content_off = docs_off + meta.len();
    let dict_off = content_off + content_len;
    let post_off = dict_off + dict.len();
    let end = post_off + post.len();
    let mut out = Vec::with_capacity(end);
    out.extend_from_slice(MAGIC);
    for v in [VERSION, docs.len() as u32, deleted.len() as u32, ntri] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for v in [docs_off, content_off, dict_off, post_off, end] {
        out.extend_from_slice(&(v as u64).to_le_bytes());
    }
    out.extend_from_slice(&meta);
    for d in docs {
        if let Some(t) = &d.text {
            out.extend_from_slice(t);
        }
    }
    out.extend_from_slice(&dict);
    out.extend_from_slice(&post);
    out
}

impl Segment {
    pub fn parse(data: Vec<u8>) -> Res<Segment> {
        if data.len() < HEADER || &data[..8] != MAGIC {
            return Err("not a search segment".into());
        }
        if u32_at(&data, 8)? != VERSION {
            return Err("unsupported search segment version".into());
        }
        let (ndocs, ndel, ntri) = (u32_at(&data, 12)? as usize, u32_at(&data, 16)? as usize, u32_at(&data, 20)? as usize);
        let (docs_off, content_off, dict_off, post_off, end) =
            (u64_at(&data, 24)?, u64_at(&data, 32)?, u64_at(&data, 40)?, u64_at(&data, 48)?, u64_at(&data, 56)?);
        if end != data.len() || !(docs_off <= content_off && content_off <= dict_off && dict_off <= post_off && post_off <= end) {
            return Err("corrupt search segment".into());
        }
        if dict_off + ntri * 8 != post_off {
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
        Ok(Segment { data, docs, deleted, ntri, dict_off, post_off, end })
    }

    pub fn bytes(&self) -> usize {
        self.data.len()
    }

    pub fn content(&self, doc: usize) -> &[u8] {
        let d = &self.docs[doc];
        &self.data[d.start..d.start + d.len]
    }

    /// The doc ids containing trigram `t` (ASCII-lowercased), ascending.
    pub fn postings(&self, t: u32) -> impl Iterator<Item = u32> + '_ {
        let dict = &self.data[self.dict_off..self.post_off];
        let (mut lo, mut hi) = (0usize, self.ntri);
        let mut found = None;
        while lo < hi {
            let mid = (lo + hi) / 2;
            let k = u32::from_le_bytes(dict[mid * 8..mid * 8 + 4].try_into().unwrap());
            match k.cmp(&t) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => {
                    found = Some(mid);
                    break;
                }
            }
        }
        let range = found.map(|i| {
            let off = |i: usize| u32::from_le_bytes(dict[i * 8 + 4..i * 8 + 8].try_into().unwrap()) as usize;
            let start = self.post_off + off(i);
            let end = if i + 1 < self.ntri { self.post_off + off(i + 1) } else { self.end };
            start..end
        });
        let mut p = &self.data[range.unwrap_or(0..0)];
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

/// Documents and deleted paths of the change from commit `base` (`None`: nothing) to `target`.
/// Returns (docs, deleted, skipped: docs listed by path only).
pub fn changes(db: &gix::odb::Handle, base: Option<ObjectId>, target: ObjectId) -> Res<(Vec<DocIn>, Vec<String>, usize)> {
    let mut buf = Vec::new();
    let a = base.map(|b| commit_tree(db, b, &mut buf)).transpose()?;
    let b = commit_tree(db, target, &mut buf)?;
    let mut added = Vec::new();
    let mut deleted = Vec::new();
    diff_trees(db, a, Some(b), "", &mut added, &mut deleted)?;
    added.sort();
    deleted.sort();
    deleted.dedup();
    let mut skipped = 0;
    let mut docs = Vec::with_capacity(added.len());
    for (path, oid) in added {
        let size = db.try_header(&oid)?.ok_or_else(|| format!("missing blob {oid}"))?.size;
        let mut text = None;
        if size <= MAX_TEXT {
            let data = db.find_blob(&oid, &mut buf)?.data;
            if is_text(data) {
                text = Some(data.to_vec());
            }
        }
        if text.is_none() {
            skipped += 1;
        }
        docs.push(DocIn { path, oid, text });
    }
    Ok((docs, deleted, skipped))
}

/// Merge segments (oldest first) into one: the newest version of each path, docs that a
/// deletion hides dropped. Deleted paths are kept only when `keep_deleted` (older segments
/// remain below the merged one).
pub fn merge(segs: &[Arc<Segment>], keep_deleted: bool) -> Vec<u8> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut docs: Vec<DocIn> = Vec::new();
    let mut deleted: Vec<String> = Vec::new();
    for s in segs.iter().rev() {
        for (i, d) in s.docs.iter().enumerate() {
            if seen.insert(d.path.as_str()) {
                docs.push(DocIn { path: d.path.clone(), oid: d.oid, text: d.text.then(|| s.content(i).to_vec()) });
            }
        }
        for p in &s.deleted {
            if seen.insert(p.as_str()) && keep_deleted {
                deleted.push(p.clone());
            }
        }
    }
    docs.sort_by(|a, b| a.path.cmp(&b.path));
    deleted.sort();
    write_segment(&docs, &deleted)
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

/// Parsed segments held in memory, by key, up to a byte budget.
struct MemCache {
    map: HashMap<String, Arc<Segment>>,
    bytes: usize,
}
const MEM_BUDGET: usize = 1 << 30;

fn mem() -> &'static Mutex<MemCache> {
    static M: OnceLock<Mutex<MemCache>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(MemCache { map: HashMap::new(), bytes: 0 }))
}

fn remember(key: &str, s: Arc<Segment>) {
    let mut m = mem().lock().unwrap_or_else(|e| e.into_inner());
    if m.bytes + s.bytes() > MEM_BUDGET {
        m.map.clear();
        m.bytes = 0;
    }
    m.bytes += s.bytes();
    if let Some(old) = m.map.insert(key.to_owned(), s) {
        m.bytes -= old.bytes();
    }
}

/// The segment stored under `key`: from memory, from disk, or downloaded (one internal GET).
pub fn load(cfg: &Cfg, repo: &str, key: &str) -> Res<Arc<Segment>> {
    let name = key_name(key, repo).ok_or_else(|| format!("invalid segment key {key}"))?;
    if let Some(s) = mem().lock().unwrap_or_else(|e| e.into_inner()).map.get(key) {
        return Ok(s.clone());
    }
    let path = cache_path(cfg, repo, name);
    let data = match std::fs::read(&path) {
        Ok(d) => d,
        Err(_) => {
            let resp = ureq::get(format!("{}/internal/{key}", cfg.gateway)).header("x-githost-secret", &cfg.secret).call()?;
            let mut d = Vec::new();
            resp.into_body().into_with_config().limit(u64::MAX).reader().read_to_end(&mut d)?;
            store_local(&path, &d)?;
            d
        }
    };
    let s = Arc::new(Segment::parse(data)?);
    remember(key, s.clone());
    Ok(s)
}

fn store_local(path: &std::path::Path, data: &[u8]) -> Res<()> {
    std::fs::create_dir_all(path.parent().ok_or("bad path")?)?;
    let tmp = path.with_extension(format!("tmp-{}", super::unique_id()));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// Store a new segment: on disk, in R2 (through `/internal/<key>`), in memory.
fn save(cfg: &Cfg, repo: &str, key: &str, data: Vec<u8>) -> Res<Arc<Segment>> {
    let name = key_name(key, repo).ok_or_else(|| format!("invalid segment key {key}"))?;
    let path = cache_path(cfg, repo, name);
    store_local(&path, &data)?;
    if data.len() <= PART {
        ureq::put(format!("{}/internal/{key}", cfg.gateway)).header("x-githost-secret", &cfg.secret).send(&data[..])?;
    } else {
        super::upload_to(cfg, &format!("{}/internal/{key}", cfg.gateway), key, &path)?;
    }
    let s = Arc::new(Segment::parse(data)?);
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

pub fn handle(cfg: &Cfg, repo: &str, op: &str, body: &[u8]) -> (u16, Value) {
    let r = match op {
        "index" => serde_json::from_slice(body).map_err(Into::into).and_then(|r| index_in_background(cfg, repo, r)).map(|r| json!(r)),
        "query" => match serde_json::from_slice(body) {
            Err(e) => return (422, json!({"error": e.to_string()})),
            Ok(r) => match crate::search_query::query(cfg, r) {
                Err(crate::search_query::QueryError::Invalid(e)) => return (422, json!({"error": e})),
                Err(crate::search_query::QueryError::Failed(e)) => Err(e),
                Ok(v) => Ok(v),
            },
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

fn lower_thread_priority() {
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
    ensure_packs(cfg, repo, &r.packs)?;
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
        let overlap = active > 0 || GIT_STARTED.load(Relaxed) > started || GIT_ACTIVE.load(Relaxed) > 0;
        let cpu = thread_cpu() - cpu0;
        res.stats["wait_ms"] = json!(wait.as_millis() as u64);
        res.stats["cpu_ms"] = json!(cpu.as_millis() as u64);
        res.stats["git_overlap"] = json!(overlap);
        eprintln!(
            "search index {repo}: wall {:?}, cpu {:?}, waited {:?}, overlapped git: {overlap}",
            t1.elapsed(),
            cpu,
            wait
        );
        Ok(res)
    })?;
    h.join().map_err(|_| "index thread panicked")?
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
    ensure_packs(cfg, repo, &r.packs)?;
    let db = odb(cfg, repo)?;
    let (docs, deleted, skipped) = changes(&db, base, target)?;
    let ndocs = docs.len();
    let t_read = t0.elapsed();
    if docs.is_empty() && deleted.is_empty() && !old.is_empty() {
        return Ok(IndexRes {
            indexed: r.target,
            segments: old,
            drop,
            stats: json!({"docs": 0, "skipped": 0, "bytes": 0, "ms": t0.elapsed().as_millis() as u64}),
        });
    }
    let fresh = write_segment(&docs, &deleted);
    std::mem::drop(docs);
    let mut sizes: Vec<u64> = old.iter().map(|s| s.bytes).collect();
    sizes.push(fresh.len() as u64);
    let k = merge_count(&sizes);
    let (data, merged) = if k == 1 {
        (fresh, 0)
    } else {
        let keep = old.len() + 1 - k;
        let mut segs = Vec::with_capacity(k);
        for s in &old[keep..] {
            segs.push(load(cfg, repo, &s.key)?);
        }
        segs.push(Arc::new(Segment::parse(fresh)?));
        let data = merge(&segs, keep > 0);
        drop.extend(old.drain(keep..).map(|s| s.key));
        (data, k)
    };
    let bytes = data.len() as u64;
    let seg = save(cfg, repo, &key, data)?;
    old.push(SegRef { key, docs: seg.docs.len() as u64, bytes });
    let ms = t0.elapsed().as_millis() as u64;
    eprintln!(
        "search index {repo}: {ndocs} docs ({skipped} path-only), {} deleted, read {:?}, segment {bytes} bytes (merged {merged}), {ms} ms",
        deleted.len(),
        t_read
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
        let paths: Vec<&str> = m.docs.iter().map(|d| d.path.as_str()).collect();
        assert_eq!(paths, vec!["a", "c"]);
        assert_eq!(m.content(0), b"uno");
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

    fn build(db: &gix::odb::Handle, base: Option<ObjectId>, target: ObjectId) -> (Arc<Segment>, usize) {
        let (docs, deleted, skipped) = changes(db, base, target).unwrap();
        (Arc::new(Segment::parse(write_segment(&docs, &deleted)).unwrap()), skipped)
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
        let (s1, skipped) = build(&db, None, c1);
        assert_eq!(skipped, 2);
        assert_eq!(live_paths(&[s1.clone()]), vec!["README.md", "big.txt", "bin/blob.dat", "dir2file/a.txt", "src/main.rs", "src/util/mod.rs"]);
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
        let (s2, _) = build(&db, Some(c1), c2);
        let mut changed: Vec<&str> = s2.docs.iter().map(|d| d.path.as_str()).collect();
        changed.sort();
        assert_eq!(changed, vec!["NEW.md", "dir2file", "src/main.rs"]);
        assert_eq!(s2.deleted, vec!["dir2file/a.txt".to_string(), "src/util/mod.rs".to_string()]);
        let segs = vec![s1.clone(), s2.clone()];
        assert_eq!(live_paths(&segs), vec!["NEW.md", "README.md", "big.txt", "bin/blob.dat", "dir2file", "src/main.rs"]);

        // The merged index equals a full build of c2.
        let merged = Segment::parse(merge(&segs, false)).unwrap();
        let (full, _) = build(&db, None, c2);
        let docs = |s: &Segment| s.docs.iter().enumerate().map(|(i, d)| (d.path.clone(), d.oid, s.content(i).to_vec())).collect::<Vec<_>>();
        assert_eq!(docs(&merged), docs(&full));
        assert!(merged.deleted.is_empty());

        // Nothing changed: no docs, no deletions.
        let (docs, deleted, _) = changes(&db, Some(c2), c2).unwrap();
        assert!(docs.is_empty() && deleted.is_empty());
    }

    #[test]
    fn keys() {
        assert_eq!(key_name("search/r/abc-1.seg", "r"), Some("abc-1"));
        assert_eq!(key_name("search/r/../x.seg", "r"), None);
        assert_eq!(key_name("search/rr/a.seg", "r"), None);
        assert_eq!(key_name("packs/r/a.seg", "r"), None);
    }
}
