//! Git for the runner, in Rust: fetch a commit over smart HTTP (protocol v0, stateless), index the
//! pack with gix-pack, and check it out into a job's workspace with a usable `.git`.
//!
//! Why not gix's own clone: its HTTP transport pulls in curl or reqwest; the runner already
//! speaks HTTP with ureq (as the engine does), and a stateless v0 fetch of known commits is a
//! handful of pkt-lines. Objects are then plain gix: pack indexing, the object database, trees.

use crate::pulse::{Beating, Pulse};
use gix::ObjectId;
use gix::objs::FindExt;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// Where jobs check out from: a repository, and the credential that reads it.
pub struct Objects {
    full: std::sync::Mutex<Option<std::sync::Arc<Store>>>,
    base: String,
    token: String,
    dir: PathBuf,
}

impl Objects {
    pub fn new(base: String, token: String, dir: PathBuf) -> Objects {
        Objects {
            full: std::sync::Mutex::new(None),
            base,
            token,
            dir,
        }
    }

    /// The commit with `depth` of its history (0: all of it), into `dir`, by `deadline`.
    pub fn at_depth(
        &self,
        sha: &ObjectId,
        depth: u32,
        dir: &Path,
        deadline: Instant,
        pulse: &Pulse,
    ) -> Res<Store> {
        fetch(&self.base, &self.token, sha, depth, dir, deadline, pulse)
    }

    /// The commit's whole tree, one deep: fetched by the first step that asks, kept for the next.
    pub fn full(
        &self,
        sha: &ObjectId,
        deadline: Instant,
        pulse: &Pulse,
    ) -> Res<std::sync::Arc<Store>> {
        let mut g = self.full.lock().unwrap();
        if let Some(s) = g.as_ref() {
            return Ok(s.clone());
        }
        let dir = self.dir.join("full");
        std::fs::remove_dir_all(&dir).ok();
        let s = std::sync::Arc::new(fetch(
            &self.base,
            &self.token,
            sha,
            1,
            &dir,
            deadline,
            pulse,
        )?);
        *g = Some(s.clone());
        Ok(s)
    }
}

pub struct Store {
    pub dir: PathBuf,
    /// The handle caches per thread state; a mutex makes the store shareable.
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

/// Fetch commit `want` (and history `depth` deep; 0 = all of it) from `base` (githost's git front,
/// `<origin>/<owner>/<name>`) with the job's GITHUB_TOKEN, into `dir`.
/// How long the fetch's connection may take to open: githost answers at once or not at all.
const CONNECT: Duration = Duration::from_secs(30);

/// A fetch that's over by `deadline` (its step's, or its job's `timeout-minutes`), answered or not:
/// one whose answer stops coming would otherwise hold its step past any timeout, since it runs in
/// the runner, not in a process the step's deadline can stop (githost/mq-proof, 17 Dec: two
/// checkouts waited on a pack that never came, past their job's 10 minutes). Each read that brings
/// bytes beats `pulse`, so a pack that's still coming is the runner's work moving, and one that stopped
/// is silence the job's reports see (job.rs, STUCK) long before a 6-hour timeout.
pub fn fetch(
    base: &str,
    token: &str,
    want: &ObjectId,
    depth: u32,
    dir: &Path,
    deadline: Instant,
    pulse: &Pulse,
) -> Res<Store> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(format!(
            "fetching {want} from githost: no time left before the step's timeout"
        )
        .into());
    }
    let pack_dir = dir.join("pack");
    std::fs::create_dir_all(&pack_dir)?;
    let mut body = Vec::new();
    body.extend(pkt(&format!(
        "want {want} side-band-64k ofs-delta shallow no-progress agent=githost-runner\n"
    )));
    if depth > 0 {
        body.extend(pkt(&format!("deepen {depth}\n")));
    }
    body.extend_from_slice(b"0000");
    body.extend(pkt("done\n"));
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(left))
        .timeout_connect(Some(CONNECT.min(left)))
        .build()
        .into();
    let resp = agent
        .post(format!("{base}/git-upload-pack"))
        .header("authorization", &format!("Bearer {token}"))
        .header("content-type", "application/x-git-upload-pack-request")
        .send(&body[..])
        .map_err(|e| format!("fetching {want} from githost: {e}"))?;
    let mut r = BufReader::with_capacity(
        1 << 16,
        Beating {
            inner: resp.into_body().into_reader(),
            pulse: pulse.clone(),
        },
    );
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
                    3 => {
                        return Err(format!(
                            "the gateway failed the fetch: {}",
                            String::from_utf8_lossy(&d[1..]).trim()
                        )
                        .into());
                    }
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
        Ok(Store {
            dir: dir.to_path_buf(),
            db: std::sync::Mutex::new(db),
            shallow,
        })
    }

    pub fn commit_tree(&self, commit: &ObjectId) -> Res<ObjectId> {
        let mut buf = Vec::new();
        Ok(self
            .db
            .lock()
            .unwrap()
            .find_commit(commit, &mut buf)?
            .tree())
    }

    fn entries(&self, tree: &ObjectId) -> Res<Vec<(String, gix::objs::tree::EntryMode, ObjectId)>> {
        let mut buf = Vec::new();
        let t = self.db.lock().unwrap().find_tree(tree, &mut buf)?;
        Ok(t.entries
            .iter()
            .map(|e| (e.filename.to_string(), e.mode, e.oid.to_owned()))
            .collect())
    }

    pub fn blob(&self, id: &ObjectId) -> Res<Vec<u8>> {
        let mut buf = Vec::new();
        Ok(self
            .db
            .lock()
            .unwrap()
            .find_blob(id, &mut buf)?
            .data
            .to_vec())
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
        std::fs::write(
            git.join("config"),
            "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n",
        )?;
        let state =
            gix::index::State::from_tree(&tree, &*self.db.lock().unwrap(), Default::default())?;
        let mut index = gix::index::File::from_state(state, git.join("index"));
        index.write(Default::default(), Default::default())?;
        Ok(files)
    }

    fn write_tree(&self, tree: &ObjectId, dir: &Path, files: &mut usize) -> Res<()> {
        std::fs::create_dir_all(dir)?;
        for (name, mode, id) in self.entries(tree)? {
            if name == ".git"
                || name == "."
                || name == ".."
                || name.contains('/')
                || name.contains('\0')
            {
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

#[cfg(test)]
mod tests {
    use super::*;

    /// githost answers the fetch's headers and then nothing more, as a pack whose stream stopped
    /// does: the fetch fails at its deadline rather than holding its step for good.
    #[test]
    fn a_fetch_whose_answer_stops_ends_at_its_deadline() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/x-git-upload-pack-result\r\ntransfer-encoding: chunked\r\n\r\n");
                std::thread::sleep(Duration::from_secs(30));
            }
        });
        let dir = std::env::temp_dir().join(format!("githost-runner-fetch-{}", std::process::id()));
        let want = ObjectId::from_hex(b"29e042b336126709a09e3bef42f19126aa5e10d4").unwrap();
        let t = Instant::now();
        let r = fetch(
            &format!("http://{addr}"),
            "t",
            &want,
            1,
            &dir,
            t + Duration::from_secs(2),
            &Pulse::default(),
        );
        assert!(r.is_err(), "a stalled fetch fails");
        assert!(
            t.elapsed() < Duration::from_secs(10),
            "at its deadline: {:?}",
            t.elapsed()
        );
        let past = fetch(
            &format!("http://{addr}"),
            "t",
            &want,
            1,
            &dir,
            Instant::now(),
            &Pulse::default(),
        );
        assert!(
            past.err()
                .is_some_and(|e| e.to_string().contains("no time left"))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
