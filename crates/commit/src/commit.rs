//! A server-side commit: file edits (a path with new content, or a delete) on a parent commit,
//! as git objects (program projects/platform/notebooks/conversations.md, "W as a product").
//!
//! Input: the entries of every directory on the edited paths, as the Repo DO's tree mirror holds
//! them, or a large directory's cached tree bytes (`raw`), the edits, the parent and the
//! signatures. Output: the commit and root tree, the mirror's changes (upserts and removals), each
//! edited path's new blob, and one undeltified pack v2 of every new object. Nothing is read from
//! anywhere else, so no work here grows with history.
//!
//! What is refused, so that the DO never writes a tree git would reject or that would surprise a
//! reader: a path that isn't normalized (empty, `.` or `..` segments, a leading or trailing `/`),
//! a `.git` segment in any case, a NUL, a path given twice, a mode other than 100644 or 100755, a
//! file where a directory is (or the reverse), a delete of a path that isn't a file, and a
//! directory on a path whose entries weren't given.

use std::collections::{BTreeMap, BTreeSet};

use gix_hash::ObjectId;
use gix_object::WriteTo;
use serde::{Deserialize, Serialize};

use crate::{HASH, Obj, Row, Sig, encode_tree, err, hex, pack, parent_of, sig, splice_tree};

const TREE: u32 = 0o40000;
const FILE: u32 = 0o100644;
const EXEC: u32 = 0o100755;
/// Marks a removal in a raw directory's changes (see `splice_tree`).
const GONE: u32 = 0;

#[derive(Deserialize)]
pub struct Edit {
    pub path: String,
    /// `[offset, len]` of the new content in the bytes after the JSON; absent to delete.
    #[serde(default)]
    pub content: Option<(usize, usize)>,
    /// Instead of `content`: a blob already stored (hex). The tree names it and nothing is written for
    /// it. Its one caller is commits-ops.ts, for an upload staged as its own pack: the id is the one
    /// RepoService hashed as the bytes streamed, found only among the committer's own live uploads, and
    /// that pack is recorded with the commit. Never pass an id a client sent.
    #[serde(default)]
    pub blob: Option<String>,
    /// 0o100644 or 0o100755. Absent: the existing file's mode, else 0o100644.
    #[serde(default)]
    pub mode: Option<u32>,
    /// The file's blob the caller last read: absent, no check; null, the file must not exist; an
    /// oid, the file must still be that blob. A mismatch is a conflict, reported with the blob
    /// that is there now, and nothing is built.
    #[serde(default, deserialize_with = "present")]
    pub base: Option<Option<String>>,
}

fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

/// `(path, blob there now or None)` for each edit whose base didn't match.
pub type Conflicts = Vec<(String, Option<String>)>;

/// Why a commit wasn't built: a conflict with what's there now, or a refusal.
#[derive(Debug)]
pub enum Refused {
    Conflicts(Conflicts),
    Bad(String),
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refused::Bad(e) => f.write_str(e),
            Refused::Conflicts(c) => write!(f, "conflict: {}", c.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>().join(", ")),
        }
    }
}

impl From<String> for Refused {
    fn from(e: String) -> Self {
        Refused::Bad(e)
    }
}

impl From<&str> for Refused {
    fn from(e: &str) -> Self {
        Refused::Bad(e.to_owned())
    }
}

#[derive(Deserialize)]
pub struct Input {
    pub parent: Option<String>,
    /// Entries of each directory on the edited paths ("" is the root), except those in `raw`.
    #[serde(default)]
    pub dirs: BTreeMap<String, Vec<Row>>,
    /// `[dir, offset, len]`: a directory given as its tree's cached bytes after the JSON.
    #[serde(default)]
    pub raw: Vec<(String, usize, usize)>,
    pub edits: Vec<Edit>,
    pub author: Sig,
    pub committer: Sig,
    pub message: String,
}

#[derive(Serialize, Debug, Default)]
pub struct Output {
    pub commit: String,
    pub tree: String,
    /// `(dir, name, mode, oid)`: mirror rows to insert or replace.
    pub upserts: Vec<(String, String, u32, String)>,
    /// `(dir, name)`: mirror rows to delete. A removed directory's own rows are gone too (it was
    /// emptied by this commit's deletes, which are listed).
    pub removes: Vec<(String, String)>,
    /// `(path, blob oid)` for each written file.
    pub blobs: Vec<(String, String)>,
    /// `(path, before, after)` for each edit, in the edits' order: the path's blob in the parent and
    /// in this commit, the zero id where there's no file. So a watch can tell a change set back from
    /// a change, as it does a push's (the engine's overlap `oids`).
    pub changed: Vec<(String, String, String)>,
    pub objects: usize,
    pub largest_tree: usize,
    pub pack_bytes: usize,
    /// The pack's index, after the pack in the answer (`lib.rs` pack).
    pub index_bytes: usize,
}

pub struct Built {
    pub out: Output,
    pub pack: Vec<u8>,
    /// The pack's version 2 index, stored beside it.
    pub index: Vec<u8>,
    /// New bytes of each raw directory's tree.
    pub trees_out: Vec<(String, Vec<u8>)>,
}

/// The most bytes a file's or a folder's name has on the file systems people check out to (ext4, APFS).
pub const MAX_NAME_BYTES: usize = 255;

/// Whether `name`, one entry of a tree, is one a clone can check out: git's own rules for a pushed tree
/// (fsck's, through gix-validate: no `.` or `..`, no `/`, and no `.git` in any of the spellings a Mac or
/// Windows file system reads as one, nor a `.gitmodules` that's a symlink), and at most MAX_NAME_BYTES.
/// What Windows alone can't hold (`aux`, a `:`) git takes, and GitHub, and so does this. The engine's
/// receive checks every pushed tree's names with it, and commits made here every path's.
pub fn check_name(name: &[u8], symlink: bool) -> Result<(), String> {
    judge_name(name, symlink).map_err(|(_, why)| why)
}

/// Which of check_name's rules a name breaks, for counts that name no name (a check of what's stored).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameFault {
    /// `.git` in any spelling a file system reads as one.
    DotGit,
    /// A `.gitmodules` that's a symlink.
    LinkedGitmodules,
    /// Past MAX_NAME_BYTES.
    TooLong,
    /// Empty, `.`, `..`, or a `/` inside it.
    Other,
}

/// The rule `name` breaks, if any: check_name's, by kind.
pub fn name_fault(name: &[u8], symlink: bool) -> Option<NameFault> {
    judge_name(name, symlink).err().map(|(kind, _)| kind)
}

fn judge_name(name: &[u8], symlink: bool) -> Result<(), (NameFault, String)> {
    use gix_validate::path::component;
    if name.len() > MAX_NAME_BYTES {
        let why = format!("a file's or folder's name is at most {MAX_NAME_BYTES} bytes, or a clone can't check it out");
        return Err((NameFault::TooLong, why));
    }
    let options = component::Options { protect_windows: false, protect_hfs: true, protect_ntfs: true };
    component(name.into(), symlink.then_some(component::Mode::Symlink), options).map(|_| ()).map_err(|e| {
        let kind = match e {
            component::Error::DotGitDir => NameFault::DotGit,
            component::Error::SymlinkedGitModules => NameFault::LinkedGitmodules,
            _ => NameFault::Other,
        };
        (kind, e.to_string())
    })
}

/// Checks one path and returns it unchanged, or says why it's refused.
pub fn check_path(p: &str) -> Result<(), String> {
    if p.is_empty() || p.len() > 4096 || p.starts_with('/') || p.ends_with('/') || p.contains('\0') {
        return Err(format!("bad path {p:?}"));
    }
    for seg in p.split('/') {
        // Every file made here is a regular one (100644 or 100755), never a symlink.
        check_name(seg.as_bytes(), false).map_err(|why| format!("bad path {p:?}: {why}"))?;
    }
    Ok(())
}

type Dir = BTreeMap<String, (u32, ObjectId)>;

/// Build the objects of one commit. `bytes` is what `Edit::content` and `Input::raw` point into.
pub fn build(input: &Input, bytes: &[u8]) -> Result<Built, Refused> {
    if input.edits.is_empty() {
        return Err("no edits".into());
    }
    let mut raw: BTreeMap<&str, &[u8]> = BTreeMap::new();
    for (d, o, l) in &input.raw {
        raw.insert(d.as_str(), bytes.get(*o..o + l).ok_or("raw out of range")?);
    }
    let slice = |r: (usize, usize)| bytes.get(r.0..r.0 + r.1).ok_or_else(|| "content out of range".to_string());

    // Each touched directory's entries. A raw directory's map holds only its changes.
    let mut dirs: BTreeMap<String, Dir> = BTreeMap::new();
    let mut objects: Vec<Obj> = Vec::new();
    let mut out = Output::default();
    let mut seen = BTreeSet::new();
    let mut ids: BTreeSet<ObjectId> = BTreeSet::new();
    let mut conflicts: Conflicts = Vec::new();

    for e in &input.edits {
        check_path(&e.path)?;
        if !seen.insert(e.path.as_str()) {
            return Err(format!("{:?} is edited twice", e.path).into());
        }
        let (dir, name) = parent_of(&e.path).expect("non-empty");
        // Load every directory from the root down, checking that each is a directory (or new).
        let mut prefix = String::new();
        load(&mut dirs, input, &raw, "", input.parent.is_some())?;
        for seg in dir.split('/').filter(|_| !dir.is_empty()) {
            let parent = prefix.clone();
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(seg);
            let exists = match entry(&dirs, &raw, &parent, seg) {
                Some((m, _)) if m == TREE => true,
                Some(_) => return Err(format!("{:?} is a file, not a directory", prefix).into()),
                None => false,
            };
            if e.content.is_none() && e.blob.is_none() && !exists {
                return Err(format!("no file {:?} to delete", e.path).into());
            }
            load(&mut dirs, input, &raw, &prefix, exists)?;
        }
        let existing = entry(&dirs, &raw, dir, name);
        if matches!(existing, Some((TREE, _))) {
            return Err(format!("{:?} is a directory", e.path).into());
        }
        if let Some(base) = &e.base {
            let now = existing.map(|(_, o)| o.to_string());
            if now.as_deref() != base.as_deref() {
                conflicts.push((e.path.clone(), now));
                continue;
            }
        }
        let zero = ObjectId::null(HASH);
        let before = existing.map_or(zero, |(_, o)| o);
        let d = dirs.get_mut(dir).expect("loaded");
        let mode = match e.mode {
            Some(m @ (FILE | EXEC)) => m,
            Some(m) => return Err(format!("mode {m:o} isn't 100644 or 100755").into()),
            None => existing.map(|(m, _)| m).filter(|m| *m == EXEC).unwrap_or(FILE),
        };
        let after = match (e.content, &e.blob) {
            (Some(_), Some(_)) => return Err(format!("{:?} has both content and a blob", e.path).into()),
            (Some(r), None) => {
                let data = slice(r)?.to_vec();
                let id = gix_object::compute_hash(HASH, gix_object::Kind::Blob, &data).map_err(err)?;
                if existing.map(|(_, o)| o) != Some(id) && ids.insert(id) {
                    objects.push(Obj { kind: gix_object::Kind::Blob, data, id });
                }
                d.insert(name.to_owned(), (mode, id));
                out.blobs.push((e.path.clone(), id.to_string()));
                id
            }
            (None, Some(hex)) => {
                let id = ObjectId::from_hex(hex.as_bytes()).map_err(|_| format!("{hex:?} isn't a blob's id"))?;
                d.insert(name.to_owned(), (mode, id));
                out.blobs.push((e.path.clone(), id.to_string()));
                id
            }
            (None, None) => {
                if existing.is_none() {
                    return Err(format!("no file {:?} to delete", e.path).into());
                }
                if raw.contains_key(dir) {
                    d.insert(name.to_owned(), (GONE, ObjectId::null(HASH)));
                } else {
                    d.remove(name);
                }
                zero
            }
        };
        out.changed.push((e.path.clone(), before.to_string(), after.to_string()));
    }

    if !conflicts.is_empty() {
        return Err(Refused::Conflicts(conflicts));
    }

    // Deepest first, so each tree is written before the one that names it.
    let mut order: Vec<String> = dirs.keys().cloned().collect();
    order.sort_by_key(|d| std::cmp::Reverse(if d.is_empty() { 0 } else { d.matches('/').count() + 1 }));
    let mut root = None;
    let mut trees_out = Vec::new();
    for d in &order {
        let is_raw = raw.contains_key(d.as_str());
        // An emptied directory (never the root) disappears from its parent.
        if !d.is_empty() && !is_raw && dirs[d].is_empty() {
            let (p, name) = parent_of(d).expect("not the root");
            if entry(&dirs, &raw, p, name).is_some() {
                mark_removed(&mut dirs, &raw, p, name);
            }
            continue;
        }
        let data = match raw.get(d.as_str()) {
            Some(old) => splice_tree(old, &dirs[d])?,
            None => encode_tree(dirs[d].iter().map(|(n, (m, o))| (n.as_str(), *m, *o)))?,
        };
        out.largest_tree = out.largest_tree.max(data.len());
        let id = gix_object::compute_hash(HASH, gix_object::Kind::Tree, &data).map_err(err)?;
        if is_raw {
            trees_out.push((d.clone(), data.clone()));
        }
        if ids.insert(id) {
            objects.push(Obj { kind: gix_object::Kind::Tree, data, id });
        }
        match parent_of(d) {
            Some((p, name)) => {
                dirs.get_mut(p).expect("ancestors are loaded").insert(name.to_owned(), (TREE, id));
            }
            None => root = Some(id),
        }
    }
    let tree = root.expect("the root is always loaded");

    // The mirror's changes: every entry of a non-raw directory is diffed against the input rows;
    // a raw directory lists exactly its changes.
    for d in &order {
        let now = &dirs[d];
        if raw.contains_key(d.as_str()) {
            for (n, (m, o)) in now {
                if *m == GONE {
                    out.removes.push((d.clone(), n.clone()));
                } else {
                    out.upserts.push((d.clone(), n.clone(), *m, o.to_string()));
                }
            }
            continue;
        }
        let before: BTreeMap<&str, (u32, &str)> = input.dirs.get(d).map(|v| v.iter().map(|(n, m, o)| (n.as_str(), (*m, o.as_str()))).collect()).unwrap_or_default();
        let gone = !d.is_empty() && now.is_empty();
        for (n, (m, o)) in now {
            let o = o.to_string();
            if before.get(n.as_str()) != Some(&(*m, o.as_str())) {
                out.upserts.push((d.clone(), n.clone(), *m, o));
            }
        }
        for n in before.keys() {
            if gone || !now.contains_key(*n) {
                out.removes.push((d.clone(), (*n).to_owned()));
            }
        }
    }
    // A removed subdirectory's entry in its parent was taken out of the parent's map above and is
    // caught by the diff; nothing else to list.

    let commit = gix_object::Commit {
        tree,
        parents: input.parent.as_deref().map(hex).transpose()?.into_iter().collect(),
        author: sig(&input.author),
        committer: sig(&input.committer),
        encoding: None,
        message: input.message.as_str().into(),
        extra_headers: vec![],
    };
    let mut data = Vec::with_capacity(256);
    commit.write_to(&mut data).map_err(err)?;
    let commit_id = gix_object::compute_hash(HASH, gix_object::Kind::Commit, &data).map_err(err)?;
    objects.push(Obj { kind: gix_object::Kind::Commit, data, id: commit_id });

    let (pack, index) = pack(&objects)?;
    out.commit = commit_id.to_string();
    out.tree = tree.to_string();
    out.objects = objects.len();
    out.pack_bytes = pack.len();
    out.index_bytes = index.len();
    Ok(Built { out, pack, index, trees_out })
}

/// Load directory `d` into `dirs` if it isn't there: its rows, or nothing if it's raw or new.
fn load(dirs: &mut BTreeMap<String, Dir>, input: &Input, raw: &BTreeMap<&str, &[u8]>, d: &str, exists: bool) -> Result<(), String> {
    if dirs.contains_key(d) {
        return Ok(());
    }
    let mut m = Dir::new();
    if exists && !raw.contains_key(d) {
        let rows = input.dirs.get(d).ok_or_else(|| format!("entries of {d:?} weren't given"))?;
        for (name, mode, oid) in rows {
            m.insert(name.clone(), (*mode, hex(oid)?));
        }
    }
    dirs.insert(d.to_owned(), m);
    Ok(())
}

/// The current entry `name` in loaded directory `d`, looking through a raw directory's changes
/// to its cached bytes.
fn entry(dirs: &BTreeMap<String, Dir>, raw: &BTreeMap<&str, &[u8]>, d: &str, name: &str) -> Option<(u32, ObjectId)> {
    let m = dirs.get(d)?;
    if let Some(&(mode, id)) = m.get(name) {
        return (mode != GONE).then_some((mode, id));
    }
    raw.get(d).and_then(|bytes| find_in_tree(bytes, name))
}

fn mark_removed(dirs: &mut BTreeMap<String, Dir>, raw: &BTreeMap<&str, &[u8]>, d: &str, name: &str) {
    let m = dirs.get_mut(d).expect("loaded");
    if raw.contains_key(d) {
        m.insert(name.to_owned(), (GONE, ObjectId::null(HASH)));
    } else {
        m.remove(name);
    }
}

/// One entry of a tree's bytes, by a linear scan (raw directories are the large ones, and a
/// commit looks up at most a few names in each).
fn find_in_tree(bytes: &[u8], name: &str) -> Option<(u32, ObjectId)> {
    let mut at = 0;
    while at < bytes.len() {
        let sp = bytes[at..].iter().position(|&b| b == b' ')? + at;
        let nul = bytes[sp..].iter().position(|&b| b == 0)? + sp;
        let end = nul + 21;
        if &bytes[sp + 1..nul] == name.as_bytes() {
            let mode = u32::from_str_radix(std::str::from_utf8(&bytes[at..sp]).ok()?, 8).ok()?;
            return Some((mode, ObjectId::from_bytes_or_panic(bytes.get(nul + 1..end)?)));
        }
        at = end;
    }
    None
}

/// The whole call: in = u32 LE JSON length, the JSON (`Input`), then the bytes it points into.
/// Out = u32 LE JSON length, the JSON (`Output` plus `trees_out: [[dir, offset, len]]` into the
/// bytes after the pack), the pack, then the new raw tree bytes. An error is `{"error": …}`.
pub fn run(buf: &[u8]) -> Vec<u8> {
    let r = (|| -> Result<Vec<u8>, Refused> {
        let jl = u32::from_le_bytes(buf.get(..4).ok_or("short")?.try_into().expect("4 bytes")) as usize;
        let input: Input = serde_json::from_slice(buf.get(4..4 + jl).ok_or("short")?).map_err(err)?;
        let b = build(&input, &buf[4 + jl..])?;
        let mut tail = Vec::new();
        let mut index = Vec::new();
        for (d, t) in &b.trees_out {
            index.push((d.clone(), tail.len(), t.len()));
            tail.extend_from_slice(t);
        }
        let mut j = serde_json::to_value(&b.out).map_err(err)?;
        j["trees_out"] = serde_json::to_value(&index).map_err(err)?;
        let json = serde_json::to_vec(&j).map_err(err)?;
        let mut v = Vec::with_capacity(4 + json.len() + b.pack.len() + b.index.len() + tail.len());
        v.extend_from_slice(&(json.len() as u32).to_le_bytes());
        v.extend_from_slice(&json);
        v.extend_from_slice(&b.pack);
        v.extend_from_slice(&b.index);
        v.extend_from_slice(&tail);
        Ok(v)
    })();
    r.unwrap_or_else(|e| {
        let j = match e {
            Refused::Bad(e) => serde_json::json!({ "error": e }),
            Refused::Conflicts(c) => serde_json::json!({ "error": "conflict", "conflicts": c }),
        };
        let json = serde_json::to_vec(&j).expect("serializable");
        let mut v = (json.len() as u32).to_le_bytes().to_vec();
        v.extend_from_slice(&json);
        v
    })
}

#[cfg(test)]
mod tests {
    //! Differential: every commit built here must give the tree git's own index gives for the same
    //! edits, a pack `index-pack --strict` takes, and mirror changes that turn the old mirror into
    //! `git ls-tree` of the new commit.
    use super::*;
    use std::path::{Path, PathBuf};

    fn sig() -> Sig {
        Sig { name: "a".into(), email: "a@x".into(), time: 1_700_000_000, offset: 0 }
    }

    fn git(dir: &Path, env: &[(&str, &Path)], args: &[&str], stdin: &[u8]) -> String {
        use std::io::Write;
        let mut c = std::process::Command::new("git");
        c.arg("-C").arg(dir).args(args);
        for (k, v) in env {
            c.env(k, v);
        }
        let mut c = c.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().unwrap();
        c.stdin.take().unwrap().write_all(stdin).unwrap();
        let o = c.wait_with_output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8(o.stdout).unwrap()
    }

    struct Repo {
        dir: PathBuf,
    }

    impl Repo {
        fn new(tag: &str) -> Repo {
            let dir = std::env::temp_dir().join(format!("cwc-{tag}-{}", std::process::id()));
            std::fs::remove_dir_all(&dir).ok();
            std::fs::create_dir_all(&dir).unwrap();
            git(&dir, &[], &["init", "-q", "--bare", "."], b"");
            Repo { dir }
        }
        fn git(&self, args: &[&str], stdin: &[u8]) -> String {
            git(&self.dir, &[], args, stdin)
        }
        /// Rows of `dir` at `rev` (empty if it doesn't exist).
        fn rows(&self, rev: &str, dir: &str) -> Vec<Row> {
            let o = std::process::Command::new("git").arg("-C").arg(&self.dir).args(["ls-tree", &format!("{rev}:{dir}")]).output().unwrap();
            String::from_utf8(o.stdout)
                .unwrap()
                .lines()
                .map(|l| {
                    let (meta, name) = l.split_once('\t').unwrap();
                    let mut m = meta.split(' ');
                    let mode = u32::from_str_radix(m.next().unwrap(), 8).unwrap();
                    m.next();
                    (name.to_owned(), mode, m.next().unwrap().to_owned())
                })
                .collect()
        }
        /// Every directory at `rev`, with its rows: the whole mirror.
        fn mirror(&self, rev: &str) -> BTreeMap<String, Vec<Row>> {
            let mut m = BTreeMap::new();
            m.insert(String::new(), self.rows(rev, ""));
            for d in self.git(&["ls-tree", "-r", "-d", "--name-only", rev], b"").lines() {
                m.insert(d.to_owned(), self.rows(rev, d));
            }
            m
        }
        fn store(&self, b: &Built) {
            let p = self.dir.join("in.pack");
            std::fs::write(&p, &b.pack).unwrap();
            let o = std::process::Command::new("git").arg("-C").arg(&self.dir).args(["index-pack", "--strict", "--stdin"]).stdin(std::fs::File::open(&p).unwrap()).output().unwrap();
            assert!(o.status.success(), "index-pack: {}", String::from_utf8_lossy(&o.stderr));
            // The index stored beside the pack is byte for byte the one git makes of it.
            let name = String::from_utf8(o.stdout).unwrap();
            let name = name.trim().trim_start_matches("pack\t");
            let git_idx = std::fs::read(self.dir.join("objects/pack").join(format!("pack-{name}.idx"))).unwrap();
            assert_eq!(b.index, git_idx, "the index differs from git index-pack's");
        }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }

    /// (path, Some((content, mode)) | None for delete)
    type Change<'a> = (&'a str, Option<(&'a str, Option<u32>)>);

    fn input(parent: Option<&str>, dirs: BTreeMap<String, Vec<Row>>, changes: &[Change]) -> (Input, Vec<u8>) {
        let mut bytes = Vec::new();
        let edits = changes
            .iter()
            .map(|(p, c)| Edit {
                path: (*p).into(),
                content: c.map(|(t, _)| {
                    let at = bytes.len();
                    bytes.extend_from_slice(t.as_bytes());
                    (at, t.len())
                }),
                mode: c.and_then(|(_, m)| m),
                base: None,
                blob: None,
            })
            .collect();
        (Input { parent: parent.map(Into::into), dirs, raw: vec![], edits, author: sig(), committer: sig(), message: "edit\n".into() }, bytes)
    }

    /// The directories on the edited paths, from the full mirror (what the DO reads).
    fn on_paths(mirror: &BTreeMap<String, Vec<Row>>, changes: &[Change]) -> BTreeMap<String, Vec<Row>> {
        let mut out = BTreeMap::new();
        for (p, _) in changes {
            let mut d = parent_of(p).unwrap().0;
            loop {
                if let Some(r) = mirror.get(d) {
                    out.insert(d.to_owned(), r.clone());
                }
                match parent_of(d) {
                    Some((up, _)) => d = up,
                    None => break,
                }
            }
        }
        out
    }

    /// git's tree for the same edits on `parent`, through a temporary index.
    fn git_tree(r: &Repo, parent: &str, changes: &[Change]) -> String {
        let idx = r.dir.join("tmp-index");
        std::fs::remove_file(&idx).ok();
        let wt = r.dir.join("wt");
        std::fs::create_dir_all(&wt).unwrap();
        let env = [("GIT_INDEX_FILE", idx.as_path()), ("GIT_WORK_TREE", wt.as_path())];
        git(&r.dir, &env, &["read-tree", parent], b"");
        for (p, c) in changes {
            match c {
                Some((t, m)) => {
                    let oid = r.git(&["hash-object", "-w", "--stdin"], t.as_bytes());
                    let mode = m.map(|m| format!("{m:o}")).unwrap_or_else(|| {
                        let cur = r.git(&["ls-tree", parent, "--", p], b"");
                        if cur.starts_with("100755") { "100755".into() } else { "100644".into() }
                    });
                    git(&r.dir, &env, &["update-index", "--add", "--cacheinfo", &format!("{mode},{},{p}", oid.trim())], b"");
                }
                None => {
                    git(&r.dir, &env, &["update-index", "--force-remove", "--", p], b"");
                }
            }
        }
        git(&r.dir, &env, &["write-tree"], b"").trim().to_owned()
    }

    fn apply(mirror: &mut BTreeMap<String, Vec<Row>>, out: &Output) {
        for (d, n) in &out.removes {
            if let Some(v) = mirror.get_mut(d) {
                v.retain(|r| &r.0 != n);
            }
        }
        for (d, n, m, o) in &out.upserts {
            let v = mirror.entry(d.clone()).or_default();
            v.retain(|r| &r.0 != n);
            v.push((n.clone(), *m, o.clone()));
        }
        mirror.retain(|d, v| d.is_empty() || !v.is_empty());
        for v in mirror.values_mut() {
            v.sort();
        }
    }

    fn sorted(mut m: BTreeMap<String, Vec<Row>>) -> BTreeMap<String, Vec<Row>> {
        for v in m.values_mut() {
            v.sort();
        }
        m
    }

    /// One commit through `build`, checked three ways; returns the new commit.
    fn step(r: &Repo, parent: &str, changes: &[Change]) -> String {
        let mut mirror = r.mirror(parent);
        let (i, bytes) = input(Some(parent), on_paths(&mirror, changes), changes);
        let b = build(&i, &bytes).unwrap();
        r.store(&b);
        assert_eq!(b.out.tree, git_tree(r, parent, changes), "tree differs from git's for {changes:?}");
        apply(&mut mirror, &b.out);
        assert_eq!(sorted(mirror), sorted(r.mirror(&b.out.commit)), "mirror after {changes:?}");
        b.out.commit
    }

    #[test]
    fn edits_match_git() {
        let r = Repo::new("edits");
        let seed: Vec<Change> = vec![
            ("README.md", Some(("hi\n", None))),
            ("run.sh", Some(("#!/bin/sh\n", Some(EXEC)))),
            ("dir/b.txt", Some(("b\n", None))),
            ("dir/sub/c.txt", Some(("c\n", None))),
            ("a/x", Some(("ax\n", None))),
            ("a.b", Some(("ab\n", None))),
            ("a-", Some(("a-\n", None))),
        ];
        let (i, bytes) = input(None, BTreeMap::new(), &seed);
        let b = build(&i, &bytes).unwrap();
        r.store(&b);
        let mut tip = b.out.commit;
        assert_eq!(r.git(&["cat-file", "-p", &format!("{tip}:run.sh")], b""), "#!/bin/sh\n");
        // Modify; keep exec mode; add nested new dirs; delete emptying a directory (cascade).
        tip = step(&r, &tip, &[("README.md", Some(("hello\n", None))), ("run.sh", Some(("#!/bin/sh\necho\n", None))), ("new/deep/er/f.md", Some(("f\n", None)))]);
        tip = step(&r, &tip, &[("dir/sub/c.txt", None)]);
        tip = step(&r, &tip, &[("dir/b.txt", None), ("new/deep/er/g.md", Some(("g\n", None)))]);
        // A mode change only, a tree-vs-blob name ordering case, and same content twice.
        tip = step(&r, &tip, &[("README.md", Some(("hello\n", Some(EXEC)))), ("a/y", Some(("same\n", None))), ("a.c", Some(("same\n", None)))]);
        // Delete everything under new/ and a/.
        tip = step(&r, &tip, &[("new/deep/er/f.md", None), ("new/deep/er/g.md", None), ("a/x", None), ("a/y", None)]);
        let o = std::process::Command::new("git").arg("-C").arg(&r.dir).args(["fsck", "--strict", "--no-dangling", &tip]).output().unwrap();
        assert!(o.status.success(), "fsck: {}", String::from_utf8_lossy(&o.stderr));
    }

    #[test]
    fn raw_directory_splice_with_deletes() {
        let r = Repo::new("raw");
        let names: Vec<String> = (0..200).map(|i| format!("issues/i{i:04}.md")).collect();
        let seed: Vec<Change> = names.iter().map(|p| (p.as_str(), Some(("x\n", None)))).collect();
        let (i, bytes) = input(None, BTreeMap::new(), &seed);
        let b = build(&i, &bytes).unwrap();
        r.store(&b);
        let tip = b.out.commit;
        let changes: Vec<Change> = vec![("issues/i0005.md", None), ("issues/i0100.md", Some(("y\n", None))), ("issues/zz.md", Some(("z\n", None)))];
        // issues/ given as its tree's bytes, the way the DO caches large directories.
        let tree_oid = r.git(&["rev-parse", &format!("{tip}:issues")], b"");
        let raw = std::process::Command::new("git").arg("-C").arg(&r.dir).args(["cat-file", "tree", tree_oid.trim()]).output().unwrap().stdout;
        let mut mirror = r.mirror(&tip);
        let mut dirs = on_paths(&mirror, &changes);
        dirs.remove("issues");
        let (mut i, mut bytes) = input(Some(&tip), dirs, &changes);
        i.raw = vec![("issues".into(), bytes.len(), raw.len())];
        bytes.extend_from_slice(&raw);
        let b = build(&i, &bytes).unwrap();
        r.store(&b);
        assert_eq!(b.out.tree, git_tree(&r, &tip, &changes));
        assert_eq!(b.trees_out.len(), 1);
        let new_issues = std::process::Command::new("git").arg("-C").arg(&r.dir).args(["cat-file", "tree", &format!("{}:issues", b.out.commit)]).output().unwrap().stdout;
        assert_eq!(b.trees_out[0].1, new_issues);
        apply(&mut mirror, &b.out);
        assert_eq!(sorted(mirror), sorted(r.mirror(&b.out.commit)));
    }

    #[test]
    fn refuses_what_git_or_a_reader_would_not_want() {
        let r = Repo::new("refuse");
        let (i, bytes) = input(None, BTreeMap::new(), &[("a/b", Some(("x", None))), ("f", Some(("x", None)))]);
        let b = build(&i, &bytes).unwrap();
        r.store(&b);
        let tip = b.out.commit;
        let mirror = r.mirror(&tip);
        // As the engine's receive refuses them in a pushed tree (check_name): git's own spellings of .git, and
        // a name past 255 bytes.
        let long = format!("{}.md", "x".repeat(253));
        let bad: Vec<(Vec<Change>, &str)> = vec![
            (vec![(".git/config", Some(("x", None)))], "bad path"),
            (vec![("a/.GIT/x", Some(("x", None)))], "bad path"),
            (vec![("git~1/config", Some(("x", None)))], ".git name"),
            (vec![("a/.git./x", Some(("x", None)))], ".git name"),
            (vec![(long.as_str(), Some(("x", None)))], "255 bytes"),
            (vec![("a//b", Some(("x", None)))], "bad path"),
            (vec![("a/../b", Some(("x", None)))], "bad path"),
            (vec![("/a", Some(("x", None)))], "bad path"),
            (vec![("a/b", Some(("x", None))), ("a/b", None)], "twice"),
            (vec![("f/g", Some(("x", None)))], "is a file"),
            (vec![("a", Some(("x", None)))], "is a directory"),
            (vec![("a", None)], "is a directory"),
            (vec![("nope", None)], "no file"),
            (vec![("no/such", None)], "no file"),
            (vec![("f", Some(("x", Some(0o120000))))], "mode"),
        ];
        for (changes, want) in bad {
            let (i, bytes) = input(Some(&tip), on_paths(&mirror, &changes), &changes);
            match build(&i, &bytes) {
                Ok(_) => panic!("{changes:?} was accepted"),
                Err(e) => assert!(e.to_string().contains(want), "{changes:?}: {e}"),
            }
        }
        // A directory on the path whose entries weren't given is refused, never treated as new.
        let (i, bytes) = input(Some(&tip), BTreeMap::new(), &[("a/c", Some(("x", None)))]);
        assert!(build(&i, &bytes).err().unwrap().to_string().contains("weren't given"));
    }

    #[test]
    fn bases_conflict_per_file() {
        let r = Repo::new("bases");
        let (i, bytes) = input(None, BTreeMap::new(), &[("a.md", Some(("a\n", None))), ("b.md", Some(("b\n", None)))]);
        let b = build(&i, &bytes).unwrap();
        r.store(&b);
        let tip = b.out.commit;
        let a_oid = r.git(&["rev-parse", &format!("{tip}:a.md")], b"").trim().to_owned();
        let mirror = r.mirror(&tip);
        let changes: Vec<Change> = vec![("a.md", Some(("a2\n", None))), ("b.md", Some(("b2\n", None))), ("c.md", Some(("c\n", None)))];
        // a.md: the right base; b.md: a stale one; c.md: must not exist, and doesn't.
        let (mut i, bytes) = input(Some(&tip), on_paths(&mirror, &changes), &changes);
        i.edits[0].base = Some(Some(a_oid.clone()));
        i.edits[1].base = Some(Some(a_oid.clone()));
        i.edits[2].base = Some(None);
        match build(&i, &bytes) {
            Err(Refused::Conflicts(c)) => {
                assert_eq!(c.len(), 1);
                assert_eq!(c[0].0, "b.md");
                assert_ne!(c[0].1.as_deref(), Some(a_oid.as_str()));
            }
            other => panic!("{:?}", other.map(|b| b.out)),
        }
        // A new file whose base says it must not exist, but it does.
        i.edits[1].base = None;
        i.edits[2].base = None;
        i.edits[0].base = Some(None);
        assert!(matches!(build(&i, &bytes), Err(Refused::Conflicts(c)) if c[0].0 == "a.md"));
        // All bases right: built.
        i.edits[0].base = Some(Some(a_oid));
        assert!(build(&i, &bytes).is_ok());
    }

    #[test]
    fn says_each_edits_blob_before_and_after() {
        let r = Repo::new("changed");
        let (i, bytes) = input(None, BTreeMap::new(), &[("a.md", Some(("a\n", None))), ("b.md", Some(("b\n", None)))]);
        let b = build(&i, &bytes).unwrap();
        r.store(&b);
        let tip = b.out.commit;
        let blob = |rev: &str, p: &str| r.git(&["rev-parse", &format!("{rev}:{p}")], b"").trim().to_owned();
        let zero = ObjectId::null(HASH).to_string();
        let (a1, b1) = (blob(&tip, "a.md"), blob(&tip, "b.md"));
        // A new file had none before; an edit, a delete, and an edit back to what was there.
        let mirror = r.mirror(&tip);
        let changes: Vec<Change> = vec![("a.md", Some(("a2\n", None))), ("b.md", None), ("c.md", Some(("c\n", None)))];
        let (i, bytes) = input(Some(&tip), on_paths(&mirror, &changes), &changes);
        let next = build(&i, &bytes).unwrap();
        r.store(&next);
        let a2 = blob(&next.out.commit, "a.md");
        let c = blob(&next.out.commit, "c.md");
        assert_eq!(
            next.out.changed,
            [("a.md".into(), a1.clone(), a2.clone()), ("b.md".into(), b1, zero.clone()), ("c.md".into(), zero, c)]
        );
        let mirror = r.mirror(&next.out.commit);
        let back: Vec<Change> = vec![("a.md", Some(("a\n", None)))];
        let (i, bytes) = input(Some(&next.out.commit), on_paths(&mirror, &back), &back);
        assert_eq!(build(&i, &bytes).unwrap().out.changed, [("a.md".into(), a2, a1)]);
    }

    /// An edit may name a blob already stored (an upload staged as its own pack): the commit's tree
    /// names it, its pack holds no copy, and git finds the commit whole once both packs are there.
    #[test]
    fn names_a_stored_blob() {
        let r = Repo::new("stored");
        let (i, bytes) = input(None, BTreeMap::new(), &[("README.md", Some(("hi\n", None)))]);
        let b = build(&i, &bytes).unwrap();
        r.store(&b);
        let tip = b.out.commit;
        let big = "a large upload\n".repeat(1000);
        let oid = r.git(&["hash-object", "-w", "--stdin"], big.as_bytes()).trim().to_owned();
        let mirror = r.mirror(&tip);
        let changes: Vec<Change> = vec![("assets/big.bin", Some(("", None)))];
        let (mut i, bytes) = input(Some(&tip), on_paths(&mirror, &changes), &changes);
        i.edits[0].content = None;
        i.edits[0].blob = Some(oid.clone());
        let next = build(&i, &bytes).unwrap();
        r.store(&next);
        assert_eq!(r.git(&["rev-parse", &format!("{}:assets/big.bin", next.out.commit)], b"").trim(), oid);
        assert_eq!(next.out.blobs, [("assets/big.bin".into(), oid.clone())]);
        let listed = r.git(&["show-index"], &next.index);
        assert!(!listed.contains(&oid), "the commit's pack holds no copy of the stored blob");
        let o = std::process::Command::new("git").arg("-C").arg(&r.dir).args(["fsck", "--strict", "--no-dangling", &next.out.commit]).output().unwrap();
        assert!(o.status.success(), "fsck: {}", String::from_utf8_lossy(&o.stderr));
        // Both content and a blob, or a blob that isn't an id, is refused.
        i.edits[0].content = Some((0, 0));
        assert!(build(&i, &bytes).is_err());
        i.edits[0].content = None;
        i.edits[0].blob = Some("not-an-id".into());
        assert!(build(&i, &bytes).is_err());
    }
}
