//! Git for the runner, in Rust: fetch commits over smart HTTP (protocol v0, stateless) from the
//! gateway's internal door, index the pack with gix-pack, read workflow files, diff trees for
//! `paths` filters, and check a commit out into a job's workspace with a usable `.git`.
//!
//! Why not gix's own clone: its HTTP transport pulls in curl or reqwest; the runner already
//! speaks HTTP with ureq (as the engine does), and a stateless v0 fetch of known commits is a
//! handful of pkt-lines. Objects are then plain gix: pack indexing, the object database, trees.

use gix::ObjectId;
use gix::objs::FindExt;
use std::collections::BTreeMap;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// A local object store holding the commits a dispatch fetched.
/// A dispatch's objects. `meta` is what it fetched to decide which workflows run: the commit
/// (and, for `paths` filters, the trees to diff), no blobs. `full` is the commit's whole tree,
/// fetched once, when the first job checks out at depth 1.
pub struct Snapshot {
    pub meta: Store,
    pub objects: std::sync::Arc<Objects>,
}

/// Where jobs check out from: a repository, and the credential that reads it.
pub struct Objects {
    full: std::sync::Mutex<Option<std::sync::Arc<Store>>>,
    base: String,
    secret: String,
    dir: PathBuf,
}

impl Snapshot {
    pub fn new(meta: Store, base: String, secret: String, dir: PathBuf) -> Snapshot {
        Snapshot { meta, objects: std::sync::Arc::new(Objects::new(base, secret, dir)) }
    }
}

impl Objects {
    pub fn new(base: String, secret: String, dir: PathBuf) -> Objects {
        Objects { full: std::sync::Mutex::new(None), base, secret, dir }
    }

    /// The commit with `depth` of its history (0: all of it), for one job, into `dir`.
    pub fn at_depth(&self, sha: &ObjectId, depth: u32, dir: &Path) -> Res<Store> {
        fetch(&self.base, &self.secret, &[*sha], depth, dir)
    }

    /// The commit's whole tree, one deep: fetched by the first job that asks, shared after.
    pub fn full(&self, sha: &ObjectId) -> Res<std::sync::Arc<Store>> {
        let mut g = self.full.lock().unwrap();
        if let Some(s) = g.as_ref() {
            return Ok(s.clone());
        }
        let dir = self.dir.join("full");
        std::fs::remove_dir_all(&dir).ok();
        let s = std::sync::Arc::new(fetch(&self.base, &self.secret, &[*sha], 1, &dir)?);
        *g = Some(s.clone());
        Ok(s)
    }
}

pub struct Store {
    pub dir: PathBuf,
    /// The handle caches per thread state; a mutex makes the store shareable across jobs.
    db: std::sync::Mutex<gix::odb::Handle>,
    /// Commits the fetch cut history at (their parents are absent).
    pub shallow: Vec<ObjectId>,
}

fn pkt(s: &str) -> Vec<u8> {
    githost_wire::pkt(s.as_bytes())
}

/// Read one pkt-line: `None` for a flush (or delim/response-end), `Some(data)` otherwise.
fn read_pkt(r: &mut dyn Read) -> Res<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len)?;
    let n = usize::from_str_radix(std::str::from_utf8(&len)?, 16)?;
    if n < 4 {
        return Ok(None);
    }
    let mut data = vec![0u8; n - 4];
    r.read_exact(&mut data)?;
    Ok(Some(data))
}

/// Fetch `wants` (and history `depth` deep; 0 = all of it) from `base` (githost's git front,
/// `<origin>/<owner>/<name>`, on the dispatch's token) into `dir`, with a partial-clone `filter` if given
/// (`blob:none`: commits and trees; `tree:0`: commits only).
pub fn fetch(base: &str, secret: &str, wants: &[ObjectId], depth: u32, dir: &Path) -> Res<Store> {
    fetch_filtered(base, secret, wants, depth, None, dir)
}

pub fn fetch_filtered(base: &str, secret: &str, wants: &[ObjectId], depth: u32, filter: Option<&str>, dir: &Path) -> Res<Store> {
    let pack_dir = dir.join("pack");
    std::fs::create_dir_all(&pack_dir)?;
    let mut body = Vec::new();
    for (i, w) in wants.iter().enumerate() {
        if i == 0 {
            let f = if filter.is_some() { " filter" } else { "" };
            body.extend(pkt(&format!("want {w} side-band-64k ofs-delta shallow no-progress{f} agent=githost-runner\n")));
        } else {
            body.extend(pkt(&format!("want {w}\n")));
        }
    }
    if depth > 0 {
        body.extend(pkt(&format!("deepen {depth}\n")));
    }
    if let Some(f) = filter {
        body.extend(pkt(&format!("filter {f}\n")));
    }
    body.extend_from_slice(b"0000");
    body.extend(pkt("done\n"));
    let resp = ureq::post(format!("{base}/git-upload-pack"))
        .header("authorization", &format!("Bearer {secret}"))
        .header("content-type", "application/x-git-upload-pack-request")
        .send(&body[..])
        .map_err(|e| format!("fetching {} from the gateway: {e}", wants.iter().map(|w| w.to_string()).collect::<Vec<_>>().join(", ")))?;
    let mut r = BufReader::with_capacity(1 << 16, resp.into_body().into_reader());
    let mut shallow = Vec::new();
    // Protocol lines: shallow list (then a flush), then NAK.
    loop {
        match read_pkt(&mut r)? {
            None => continue,
            Some(d) => {
                let line = String::from_utf8_lossy(&d).trim_end().to_string();
                if let Some(id) = line.strip_prefix("shallow ") {
                    shallow.push(ObjectId::from_hex(id.as_bytes())?);
                } else if line.starts_with("unshallow ") {
                } else if line == "NAK" || line.starts_with("ACK ") {
                    break;
                } else if let Some(e) = line.strip_prefix("ERR ") {
                    return Err(format!("the gateway refused the fetch: {e}").into());
                } else {
                    return Err(format!("unexpected line from upload-pack: {line:?}").into());
                }
            }
        }
    }
    // The pack, in side-band.
    let tmp = dir.join(format!("incoming-{}.pack", std::process::id()));
    {
        let mut f = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&tmp)?);
        loop {
            match read_pkt(&mut r)? {
                None => break,
                Some(d) if d.is_empty() => continue,
                Some(d) => match d[0] {
                    1 => f.write_all(&d[1..])?,
                    2 => {}
                    3 => return Err(format!("the gateway failed the fetch: {}", String::from_utf8_lossy(&d[1..]).trim()).into()),
                    b => return Err(format!("unexpected side-band {b}").into()),
                },
            }
        }
        f.flush()?;
    }
    let indexed = (|| -> Res<()> {
        gix_pack::Bundle::write_to_directory(
            &mut BufReader::with_capacity(1 << 20, std::fs::File::open(&tmp)?),
            Some(&pack_dir),
            &mut gix::progress::Discard,
            &AtomicBool::new(false),
            None::<gix::objs::find::Never>,
            gix::hash::Kind::Sha1,
            gix_pack::bundle::write::Options::default(),
        )?;
        Ok(())
    })();
    std::fs::remove_file(&tmp).ok();
    indexed?;
    for e in std::fs::read_dir(&pack_dir)? {
        let p = e?.path();
        if p.extension().is_some_and(|x| x == "keep") {
            std::fs::remove_file(p).ok();
        }
    }
    Store::open(dir, shallow)
}

impl Store {
    pub fn open(dir: &Path, shallow: Vec<ObjectId>) -> Res<Store> {
        let mut db = gix::odb::at(dir, gix::hash::Kind::Sha1)?;
        db.prevent_pack_unload();
        Ok(Store { dir: dir.to_path_buf(), db: std::sync::Mutex::new(db), shallow })
    }

    pub fn has(&self, id: &ObjectId) -> bool {
        use gix::objs::Exists;
        self.db.lock().unwrap().exists(id)
    }

    pub fn commit_tree(&self, commit: &ObjectId) -> Res<ObjectId> {
        let mut buf = Vec::new();
        Ok(self.db.lock().unwrap().find_commit(commit, &mut buf)?.tree())
    }

    pub fn commit_parents(&self, commit: &ObjectId) -> Res<Vec<ObjectId>> {
        let mut buf = Vec::new();
        Ok(self.db.lock().unwrap().find_commit(commit, &mut buf)?.parents().collect())
    }

    /// Commit metadata for `github.event.head_commit`.
    pub fn commit_info(&self, commit: &ObjectId) -> Res<serde_json::Value> {
        let mut buf = Vec::new();
        let c = self.db.lock().unwrap().find_commit(commit, &mut buf)?;
        let sig = |s: gix::actor::SignatureRef<'_>| serde_json::json!({"name": s.name.to_string(), "email": s.email.to_string()});
        Ok(serde_json::json!({
            "id": commit.to_string(),
            "tree_id": c.tree().to_string(),
            "message": c.message.to_string(),
            "author": sig(c.author()?),
            "committer": sig(c.committer()?),
        }))
    }

    fn entries(&self, tree: &ObjectId) -> Res<Vec<(String, gix::objs::tree::EntryMode, ObjectId)>> {
        let mut buf = Vec::new();
        let t = self.db.lock().unwrap().find_tree(tree, &mut buf)?;
        Ok(t.entries.iter().map(|e| (e.filename.to_string(), e.mode, e.oid.to_owned())).collect())
    }

    /// The entry at `path` (slash-separated) under `tree`.
    pub fn lookup(&self, tree: &ObjectId, path: &str) -> Res<Option<(gix::objs::tree::EntryMode, ObjectId)>> {
        let mut cur: (gix::objs::tree::EntryMode, ObjectId) = (gix::objs::tree::EntryKind::Tree.into(), *tree);
        for part in path.split('/').filter(|p| !p.is_empty()) {
            if !cur.0.is_tree() {
                return Ok(None);
            }
            match self.entries(&cur.1)?.into_iter().find(|e| e.0 == part) {
                Some((_, m, id)) => cur = (m, id),
                None => return Ok(None),
            }
        }
        Ok(Some(cur))
    }

    pub fn blob(&self, id: &ObjectId) -> Res<Vec<u8>> {
        let mut buf = Vec::new();
        Ok(self.db.lock().unwrap().find_blob(id, &mut buf)?.data.to_vec())
    }

    /// Workflow files at a commit: `.github/workflows/*.yml|*.yaml` (not subdirectories), sorted.
    pub fn workflows(&self, commit: &ObjectId) -> Res<Vec<(String, Vec<u8>)>> {
        let tree = self.commit_tree(commit)?;
        let Some((mode, dir)) = self.lookup(&tree, ".github/workflows")? else { return Ok(Vec::new()) };
        if !mode.is_tree() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for (name, mode, id) in self.entries(&dir)? {
            if (mode.is_blob()) && (name.ends_with(".yml") || name.ends_with(".yaml")) {
                out.push((format!(".github/workflows/{name}"), self.blob(&id)?));
            }
        }
        out.sort();
        Ok(out)
    }

    /// Paths that differ between two trees (added, deleted, modified, or changed type). `None`
    /// for `old` means every file in `new`.
    pub fn diff(&self, old: Option<&ObjectId>, new: &ObjectId) -> Res<Vec<String>> {
        let mut out = Vec::new();
        self.diff_into(old, Some(new), "", &mut out)?;
        out.sort();
        Ok(out)
    }

    fn diff_into(&self, old: Option<&ObjectId>, new: Option<&ObjectId>, prefix: &str, out: &mut Vec<String>) -> Res<()> {
        if out.len() > 100_000 {
            return Ok(());
        }
        let map = |t: Option<&ObjectId>| -> Res<BTreeMap<String, (gix::objs::tree::EntryMode, ObjectId)>> {
            Ok(match t {
                Some(t) => self.entries(t)?.into_iter().map(|(n, m, id)| (n, (m, id))).collect(),
                None => BTreeMap::new(),
            })
        };
        let (a, b) = (map(old)?, map(new)?);
        let names: std::collections::BTreeSet<&String> = a.keys().chain(b.keys()).collect();
        for name in names {
            let path = format!("{prefix}{name}");
            let (ea, eb) = (a.get(name), b.get(name));
            if ea == eb {
                continue;
            }
            let ta = ea.filter(|e| e.0.is_tree()).map(|e| &e.1);
            let tb = eb.filter(|e| e.0.is_tree()).map(|e| &e.1);
            if ta.is_some() || tb.is_some() {
                self.diff_into(ta, tb, &format!("{path}/"), out)?;
            }
            let fa = ea.is_some_and(|e| !e.0.is_tree());
            let fb = eb.is_some_and(|e| !e.0.is_tree());
            if fa || fb {
                out.push(path);
            }
        }
        Ok(())
    }

    /// Write `commit`'s tree into `dest` and make `dest/.git` a repository at it: objects
    /// (hard-linked), HEAD (on `branch` when given, else detached), the shallow list, an index.
    pub fn checkout(&self, commit: &ObjectId, dest: &Path, branch: Option<&str>) -> Res<usize> {
        std::fs::create_dir_all(dest)?;
        let tree = self.commit_tree(commit)?;
        let mut files = 0;
        self.write_tree(&tree, dest, &mut files)?;
        let git = dest.join(".git");
        let packs = git.join("objects/pack");
        std::fs::create_dir_all(&packs)?;
        std::fs::create_dir_all(git.join("refs/heads"))?;
        std::fs::create_dir_all(git.join("refs/tags"))?;
        for e in std::fs::read_dir(self.dir.join("pack"))? {
            let p = e?.path();
            let to = packs.join(p.file_name().unwrap_or_default());
            if std::fs::hard_link(&p, &to).is_err() {
                std::fs::copy(&p, &to)?;
            }
        }
        match branch {
            Some(b) => {
                let r = git.join("refs/heads").join(b);
                std::fs::create_dir_all(r.parent().unwrap_or(&git))?;
                std::fs::write(r, format!("{commit}\n"))?;
                std::fs::write(git.join("HEAD"), format!("ref: refs/heads/{b}\n"))?;
            }
            None => std::fs::write(git.join("HEAD"), format!("{commit}\n"))?,
        }
        if !self.shallow.is_empty() {
            let list: String = self.shallow.iter().map(|s| format!("{s}\n")).collect();
            std::fs::write(git.join("shallow"), list)?;
        }
        std::fs::write(git.join("config"), "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n")?;
        let state = gix::index::State::from_tree(&tree, &*self.db.lock().unwrap(), Default::default())?;
        let mut index = gix::index::File::from_state(state, git.join("index"));
        index.write(Default::default(), Default::default())?;
        Ok(files)
    }

    fn write_tree(&self, tree: &ObjectId, dir: &Path, files: &mut usize) -> Res<()> {
        std::fs::create_dir_all(dir)?;
        for (name, mode, id) in self.entries(tree)? {
            if name == ".git" || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
                continue;
            }
            let path = dir.join(&name);
            if mode.is_tree() {
                self.write_tree(&id, &path, files)?;
            } else if mode.is_link() {
                let target = String::from_utf8_lossy(&self.blob(&id)?).to_string();
                std::os::unix::fs::symlink(target, &path)?;
                *files += 1;
            } else if mode.is_commit() {
                std::fs::create_dir_all(&path)?;
            } else {
                std::fs::write(&path, self.blob(&id)?)?;
                if mode.is_executable() {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))?;
                }
                *files += 1;
            }
        }
        Ok(())
    }
}
