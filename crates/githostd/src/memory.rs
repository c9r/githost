//! An agent's memory across containers: its home folder (its work, its conversation and githostd's
//! own record) kept outside the container, whose disk is lost each time it sleeps or dies.
//!
//! What's stored is a manifest (every file, folder and link) and packs (the files' bytes, about
//! 16 MiB each, compressed). A save writes new packs holding only the files that changed since the
//! last one, then the manifest, then deletes the packs nothing uses. The manifest is written last and
//! replaced whole, so a container that dies mid-save leaves the save before it, complete. Saving is
//! therefore cheap enough to do while the agent works, which bounds what a sudden death can lose.
//!
//! A file is unchanged when its size, mode and change time are. The change time is the kernel's, so
//! no program can set it back. A file written while it's read is saved as it was read, and the next
//! save takes it again.
//!
//! A clone of a repository on githost can be kept without the history githost holds (clones.rs);
//! githostd keeps clones whole for now.
//!
//! A wake puts back first what a turn needs (the conversation, `~/.claude`, githostd's own record:
//! everything but clones) and then the clones, on a thread of their own, each into a folder beside
//! it renamed into place once whole ([`Memory::restore_but_clones`], [`Behind`]). Until then a clone's
//! path doesn't exist, and a save carries its saved entries over unchanged, so nothing is lost if the
//! container dies first. Clones are most of a home's bytes, and a turn seldom needs one at once.
//!
//! Restoring never guesses: no manifest is a new agent, and anything else wrong is an error. Starting
//! fresh over a memory that couldn't be read would replace it at the next save.

use flate2::{Compression, read::ZlibDecoder, write::ZlibEncoder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{FileExt, MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime};

type Res<T> = Result<T, String>;

/// A pack's size before compression, about. A larger file spans several.
const PACK: usize = 16 << 20;
/// Packs a restore reads at once. Each is a round trip to githost and R2, which one after another
/// made most of a wake's wait (brand-lead's 1.3 to 2 GB home: 131 to 203 s on standard-1). At most
/// this many packs, compressed and not, are in memory at once: about 0.3 GB.
const FETCHES: usize = 8;
/// What a clone being restored is put in, beside where it goes, until it's whole.
pub(crate) const RESTORING: &str = ".githost-restoring";
/// What's added to a saved clone's name when something else was made at its path before it was back:
/// both are kept, side by side.
const ASIDE: &str = ".from-memory";
/// Why a clone doesn't come back, said so `Behind::for_good` knows it.
const NO_ROOM: &str = "the disk has no room for it";
const PACK_GONE: &str = " is missing";
/// Clones a restore left that aren't back yet: each folder as it was saved, and where it goes now
/// (the same, unless something was made there first), relative to the memory's root.
type Pending = std::sync::Arc<std::sync::Mutex<BTreeMap<String, String>>>;
const MANIFEST: &str = "manifest";
const VERSION: u32 = 1;

/// Where the memory is kept, by name.
pub trait Store: Send + Sync {
    /// None: there's no such object.
    fn get(&self, name: &str) -> Res<Option<Vec<u8>>>;
    fn put(&self, name: &str, bytes: &[u8]) -> Res<()>;
    fn delete(&self, name: &str) -> Res<()>;
    /// `get`, with the version the store holds it at, where it says.
    fn get_tagged(&self, name: &str) -> Res<Option<(Vec<u8>, Option<String>)>> {
        Ok(self.get(name)?.map(|b| (b, None)))
    }
    /// `put`, only while the object is still as `expect` says: what a manifest is written with.
    fn put_if(&self, name: &str, bytes: &[u8], _expect: &Expect) -> Res<Put> {
        self.put(name, bytes).map(|()| Put::Stored(None))
    }
    /// A page of the names stored, from `cursor` (the last page's), and the next page's cursor.
    fn list(&self, _cursor: Option<&str>) -> Res<(Vec<String>, Option<String>)> {
        Err("this store can't list what it holds".into())
    }
}

/// What a conditional write expects to find.
#[derive(Clone, Debug, PartialEq)]
pub enum Expect {
    /// Nothing known: write whatever is there.
    Any,
    /// Nothing there yet.
    Absent,
    /// The version last read or written here.
    At(String),
}

/// How a conditional write went.
#[derive(Debug, PartialEq)]
pub enum Put {
    /// Written, at this version where the store says.
    Stored(Option<String>),
    /// Someone else wrote it since: not written.
    Lost,
}

/// The header an object's SHA-256 travels in, hex: with a write, which R2 refuses if the bytes it gets
/// aren't these, and with a read of an object written so, which is checked here. Bytes damaged on
/// the way in or out are never kept, nor put back.
const SHA256: &str = "x-githost-sha256";

fn sha256(b: &[u8]) -> String {
    crate::util::hex(&Sha256::digest(b))
}

/// `<url>/<name>` over HTTP: what githost serves a container at gateway.internal/disk.
pub struct Http {
    url: String,
    token: String,
    http: ureq::Agent,
}

impl Http {
    pub fn new(url: &str, token: &str) -> Http {
        Http {
            url: url.trim_end_matches('/').into(),
            token: token.into(),
            http: ureq::Agent::config_builder()
                .user_agent(crate::util::USER_AGENT)
                .timeout_global(Some(Duration::from_secs(120)))
                .http_status_as_error(false)
                .build()
                .into(),
        }
    }

    /// Up to four tries: one dropped connection mustn't cost a save or a wake.
    fn tries<T>(&self, what: &str, f: impl Fn() -> Res<T>) -> Res<T> {
        let mut wait = Duration::from_millis(250);
        for _ in 0..3 {
            if let Ok(v) = f() {
                return Ok(v);
            }
            std::thread::sleep(wait);
            wait *= 4;
        }
        f().map_err(|e| format!("{what}: {e}"))
    }
}

impl Store for Http {
    fn get(&self, name: &str) -> Res<Option<Vec<u8>>> {
        Ok(self.get_tagged(name)?.map(|(b, _)| b))
    }

    fn get_tagged(&self, name: &str) -> Res<Option<(Vec<u8>, Option<String>)>> {
        self.tries(&format!("reading {name}"), || {
            let mut r = self
                .http
                .get(format!("{}/{name}", self.url))
                .header("Authorization", format!("Bearer {}", self.token))
                .call()
                .map_err(|e| e.to_string())?;
            match r.status().as_u16() {
                404 => Ok(None),
                200 => {
                    let header = |k: &str| {
                        r.headers()
                            .get(k)
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string)
                    };
                    let said = header("content-length").and_then(|v| v.parse::<usize>().ok());
                    let hashed = header(SHA256);
                    let tag = header("etag");
                    let mut b = Vec::new();
                    r.body_mut()
                        .as_reader()
                        .read_to_end(&mut b)
                        .map_err(|e| e.to_string())?;
                    // A body cut short can end without an error: read it again rather than
                    // hand on part of a pack.
                    match (said, hashed) {
                        (Some(n), _) if n != b.len() => Err(format!("{} of {n} bytes", b.len())),
                        (_, Some(h)) if h != sha256(&b) => Err("damaged on the way".into()),
                        _ => Ok(Some((b, tag))),
                    }
                }
                s => Err(format!("answered {s}")),
            }
        })
    }

    fn put(&self, name: &str, bytes: &[u8]) -> Res<()> {
        self.put_if(name, bytes, &Expect::Any).map(|_| ())
    }

    fn put_if(&self, name: &str, bytes: &[u8], expect: &Expect) -> Res<Put> {
        let hash = sha256(bytes);
        self.tries(&format!("writing {name}"), || {
            let mut q = self
                .http
                .put(format!("{}/{name}", self.url))
                .header("Authorization", format!("Bearer {}", self.token))
                .header(SHA256, &hash);
            match expect {
                Expect::Any => {}
                Expect::Absent => q = q.header("If-None-Match", "*"),
                Expect::At(tag) => q = q.header("If-Match", tag),
            }
            let r = q.send(bytes).map_err(|e| e.to_string())?;
            match r.status().as_u16() {
                200..=299 => Ok(Put::Stored(
                    r.headers()
                        .get("etag")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_string),
                )),
                412 => Ok(Put::Lost),
                s => Err(format!("answered {s}")),
            }
        })
    }

    fn list(&self, cursor: Option<&str>) -> Res<(Vec<String>, Option<String>)> {
        #[derive(Deserialize)]
        struct Page {
            names: Vec<String>,
            cursor: Option<String>,
        }
        self.tries("listing what's saved", || {
            let mut q = self
                .http
                .get(format!("{}/", self.url))
                .header("Authorization", format!("Bearer {}", self.token));
            if let Some(c) = cursor {
                q = q.query("cursor", c);
            }
            let mut r = q.call().map_err(|e| e.to_string())?;
            match r.status().as_u16() {
                200 => {
                    let p: Page = r.body_mut().read_json().map_err(|e| e.to_string())?;
                    Ok((p.names, p.cursor))
                }
                s => Err(format!("answered {s}")),
            }
        })
    }

    fn delete(&self, name: &str) -> Res<()> {
        let r = self
            .http
            .delete(format!("{}/{name}", self.url))
            .header("Authorization", format!("Bearer {}", self.token))
            .call()
            .map_err(|e| e.to_string())?;
        match r.status().as_u16() {
            200..=299 | 404 => Ok(()),
            s => Err(format!("deleting {name}: answered {s}")),
        }
    }
}

/// Bytes of a file: `len` at `at` in pack `pack`, uncompressed.
#[derive(Serialize, Deserialize, Clone, Debug)]
struct Part {
    pack: String,
    at: u64,
    len: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Entry {
    Dir {
        mode: u32,
    },
    Link {
        to: String,
    },
    File {
        mode: u32,
        /// Modified, in nanoseconds: git and build tools compare it.
        mtime: i64,
        /// On this disk, in nanoseconds: whether the file changed since. Set anew on a restore.
        ctime: i64,
        size: u64,
        parts: Vec<Part>,
    },
}

#[derive(Serialize, Deserialize, Default, Debug)]
struct Manifest {
    version: u32,
    entries: BTreeMap<String, Entry>,
    /// Each pack's size before compression.
    packs: BTreeMap<String, u64>,
}

/// What a save did.
#[derive(Debug, Default, PartialEq)]
pub struct Saved {
    pub files: usize,
    /// Files whose bytes were sent.
    pub changed: usize,
    /// Bytes sent, compressed, the manifest included.
    pub sent: usize,
}

/// What a restore put back and where its time went, for githostd's record of the wake.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Restored {
    pub packs: usize,
    pub files: usize,
    /// File bytes written.
    pub bytes: u64,
    /// The packs read and written out, from the first asked for to the last written.
    pub packs_ms: u128,
    /// All of it, the manifest included.
    pub ms: u128,
    /// Clones left for [`Behind`], and their bytes.
    pub clones_later: usize,
    pub clone_bytes_later: u64,
}

pub struct Memory {
    /// How the last restore went.
    pub restored: Restored,
    root: PathBuf,
    /// Paths under the root that aren't kept: caches the harness or a tool makes again.
    skip: Vec<PathBuf>,
    store: std::sync::Arc<dyn Store>,
    last: Manifest,
    /// Clones (their folders, relative to the root) a restore left for [`Behind`] that aren't back
    /// yet: a save carries their saved entries over as they were, and walks none of them.
    pending: Pending,
    /// The saved manifest's version as this githostd last read or wrote it. Its next manifest is
    /// written only over that one, so two githostds saving one agent (an old container still
    /// draining as a new one wakes) can't both win, and the one that loses deletes nothing.
    tag: Expect,
    /// githost's address (with its trailing slash): a clone of a repository there is kept without
    /// its objects, which githost holds (clones.rs). None: every clone is kept whole.
    lean_from: Option<String>,
    /// Files a save that failed had sent whole, as it sent them, and the packs it stored: the next
    /// save takes any file still unchanged from here rather than sending it again (a first save of
    /// gigabytes that fails near its end is retried every few seconds, `save_last`).
    sent: BTreeMap<String, Entry>,
    sent_packs: BTreeMap<String, u64>,
    /// Whether the next save that stands lists the store and deletes the packs nothing names: what
    /// saves that failed, here or in a container before this one, left behind.
    sweep: bool,
}

/// The most pages of names a sweep reads: far more packs than any agent's memory holds.
const SWEEP_PAGES: usize = 100;

fn ctime(m: &fs::Metadata) -> i64 {
    m.ctime() * 1_000_000_000 + m.ctime_nsec()
}

fn mtime(m: &fs::Metadata) -> i64 {
    m.mtime() * 1_000_000_000 + m.mtime_nsec()
}

fn pack_name() -> String {
    format!(
        "pack-{}",
        crate::util::hex(&crate::util::rand_bytes::<12>())
    )
}

fn compress(b: &[u8]) -> Res<Vec<u8>> {
    let mut z = ZlibEncoder::new(Vec::new(), Compression::fast());
    z.write_all(b)
        .and_then(|()| z.finish())
        .map_err(|e| e.to_string())
}

/// Reads of an object that come back unreadable before the restore gives up: the bytes stored are
/// whole (a pack is written once, under a name of its own), so a bad read is the read's.
const READS: usize = 3;

/// `name` from the store, decompressed; read again while what comes back doesn't decompress. None:
/// there's no such object.
fn read_unpacked(store: &dyn Store, name: &str) -> Res<Option<(Vec<u8>, Option<String>)>> {
    let mut last = String::new();
    for _ in 0..READS {
        let Some((raw, tag)) = store.get_tagged(name)? else {
            return Ok(None);
        };
        match decompress(&raw) {
            Ok(b) => return Ok(Some((b, tag))),
            Err(e) => last = e,
        }
    }
    Err(format!("{name}: {last}, {READS} reads in a row"))
}

fn decompress(b: &[u8]) -> Res<Vec<u8>> {
    let mut out = Vec::new();
    ZlibDecoder::new(b)
        .read_to_end(&mut out)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

/// A path from the manifest, under `root`: only plain names, so none leaves it.
fn under(root: &Path, rel: &str) -> Res<PathBuf> {
    let p = Path::new(rel);
    if rel.is_empty() || !p.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(format!("the saved memory names {rel:?}"));
    }
    Ok(root.join(p))
}

/// A folder a tool makes again from what's kept: one tagged as a cache (bford.info/cachedir, which
/// cargo does to `target`), or a package's `node_modules`. One build's output is often gigabytes, and
/// it would go out at every save and come back at every wake.
fn made_again(dir: &Path) -> bool {
    let tagged = || {
        fs::File::open(dir.join("CACHEDIR.TAG")).is_ok_and(|mut f| {
            let mut b = [0; 43];
            f.read_exact(&mut b).is_ok() && &b == b"Signature: 8a477f597d28d172789f06886806bc55"
        })
    };
    let installed = || {
        dir.file_name().is_some_and(|n| n == "node_modules")
            && dir.with_file_name("package.json").is_file()
    };
    (installed() || tagged()) && !committed(dir)
}

/// Whether the repository `dir` is in has files of it committed, as a JavaScript action has its
/// node_modules: left out, git would show each as deleted after a wake.
fn committed(dir: &Path) -> bool {
    let (Some(parent), Some(name)) = (dir.parent(), dir.file_name()) else {
        return false;
    };
    std::process::Command::new("git")
        .args(crate::clones::UNTRUSTED)
        .arg("-C")
        .arg(parent)
        .args(["ls-files", "-z", "--"])
        .arg(name)
        .output()
        .is_ok_and(|o| !o.stdout.is_empty())
}

/// Whether `rel` is `root` or under it, both relative to the memory's root.
fn under_rel(rel: &str, root: &str) -> bool {
    rel == root || rel.strip_prefix(root).is_some_and(|r| r.starts_with('/'))
}

/// The clones in a manifest: each folder that holds a `.git` folder, outermost only, and none in
/// `.claude` or the root itself.
fn clone_roots(entries: &BTreeMap<String, Entry>) -> Vec<String> {
    let mut roots: Vec<String> = Vec::new();
    for (rel, e) in entries {
        let Entry::Dir { .. } = e else { continue };
        let Some(repo) = rel.strip_suffix("/.git") else {
            continue;
        };
        if repo.is_empty() || repo == ".claude" || repo.starts_with(".claude/") {
            continue;
        }
        if roots.iter().any(|r| under_rel(repo, r)) {
            continue;
        }
        roots.retain(|r| !under_rel(r, repo));
        roots.push(repo.to_string());
    }
    roots
}

/// What a pack gives a file: the file, where in it, and which of the pack's bytes.
type Want = (PathBuf, u64, Part);

/// A saved file's bytes, without writing it anywhere.
fn read_parts(store: &dyn Store, parts: &[Part]) -> Res<Vec<u8>> {
    let mut out = Vec::new();
    for p in parts {
        let pack = read_unpacked(store, &p.pack)?
            .ok_or_else(|| format!("the saved memory lacks {}", p.pack))?
            .0;
        let (at, len) = (p.at as usize, p.len as usize);
        out.extend_from_slice(
            pack.get(at..at + len)
                .ok_or_else(|| format!("the saved memory's {} is short", p.pack))?,
        );
    }
    Ok(out)
}

/// Put `entries` back, each at its path: folders first (writable until they're filled), then files
/// and links, their packs read FETCHES at once, then times and modes, deepest first. Each file's
/// `ctime` is set to the new one, so the next save sees it unchanged.
fn put_back(store: &dyn Store, entries: &mut [(PathBuf, &mut Entry)]) -> Res<Restored> {
    let at = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    for (p, e) in entries.iter() {
        if let Entry::Dir { .. } = e {
            fs::create_dir_all(p).map_err(|e| at(p, e))?;
            fs::set_permissions(p, fs::Permissions::from_mode(0o700)).map_err(|e| at(p, e))?;
        }
    }
    let mut stats = Restored::default();
    // What each pack gives, to which file, and where in it: each pack is read once.
    let mut wants: HashMap<String, Vec<Want>> = HashMap::new();
    for (p, e) in entries.iter() {
        match &**e {
            Entry::Dir { .. } => {}
            Entry::Link { to } => {
                let _ = fs::remove_file(p);
                std::os::unix::fs::symlink(to, p).map_err(|e| at(p, e))?;
            }
            Entry::File { parts, .. } => {
                stats.files += 1;
                let _ = fs::remove_file(p);
                fs::File::create(p).map_err(|e| at(p, e))?;
                let mut off = 0;
                for part in parts {
                    wants
                        .entry(part.pack.clone())
                        .or_default()
                        .push((p.clone(), off, part.clone()));
                    off += part.len;
                }
            }
        }
    }
    stats.packs = wants.len();
    let clock = std::time::Instant::now();
    let wants: Vec<(String, Vec<Want>)> = wants.into_iter().collect();
    let next = std::sync::atomic::AtomicUsize::new(0);
    let written = std::sync::atomic::AtomicU64::new(0);
    let failed = std::sync::Mutex::new(None::<String>);
    std::thread::scope(|scope| {
        for _ in 0..FETCHES.min(wants.len()) {
            scope.spawn(|| {
                let one = |(pack, files): &(String, Vec<Want>)| -> Res<()> {
                    let (bytes, _) = read_unpacked(store, pack)?
                        .ok_or_else(|| format!("the saved memory's {pack}{PACK_GONE}"))?;
                    for (p, off, part) in files {
                        let b = bytes
                            .get(part.at as usize..(part.at + part.len) as usize)
                            .ok_or_else(|| format!("{pack} is short for {}", p.display()))?;
                        fs::File::options()
                            .write(true)
                            .open(p)
                            .and_then(|f| f.write_all_at(b, *off))
                            .map_err(|e| at(p, e))?;
                        written.fetch_add(part.len, std::sync::atomic::Ordering::Relaxed);
                    }
                    Ok(())
                };
                loop {
                    // One failure ends the restore: the others stop at their next pack.
                    if failed.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
                        return;
                    }
                    let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some(want) = wants.get(i) else { return };
                    if let Err(e) = one(want) {
                        failed
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .get_or_insert(e);
                        return;
                    }
                }
            });
        }
    });
    if let Some(e) = failed.into_inner().unwrap_or_else(|e| e.into_inner()) {
        return Err(e);
    }
    stats.packs_ms = clock.elapsed().as_millis();
    stats.bytes = written.into_inner();
    for (p, e) in entries.iter_mut().rev() {
        match &mut **e {
            Entry::Link { .. } => {}
            Entry::Dir { mode } => {
                fs::set_permissions(&*p, fs::Permissions::from_mode(*mode)).map_err(|e| at(p, e))?;
            }
            Entry::File {
                mode,
                mtime,
                ctime: c,
                ..
            } => {
                let t = SystemTime::UNIX_EPOCH + Duration::from_nanos((*mtime).max(0) as u64);
                fs::File::options()
                    .write(true)
                    .open(&*p)
                    .and_then(|f| f.set_modified(t))
                    .and_then(|()| fs::set_permissions(&*p, fs::Permissions::from_mode(*mode)))
                    .map_err(|e| at(p, e))?;
                *c = ctime(&fs::symlink_metadata(&*p).map_err(|e| at(p, e))?);
            }
        }
    }
    Ok(stats)
}

/// The clones a restore left that aren't back yet, readable without the memory's lock (a save can
/// hold that for minutes).
#[derive(Clone)]
pub struct Coming {
    root: PathBuf,
    pending: Pending,
}

impl Coming {
    /// The memory's root, which the clones' names are relative to.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Whether the clone saved at `rel` is still to come.
    pub fn has(&self, rel: &str) -> bool {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(rel)
    }

    /// Their folders.
    pub fn paths(&self) -> Vec<PathBuf> {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .map(|c| self.root.join(c))
            .collect()
    }
}

/// A clone put back whole by [`Behind`], in a folder beside where it goes: [`Memory::place`] moves it
/// there. One that isn't placed goes with this, so a disk it filled is free again.
pub struct Staged {
    folder: PathBuf,
    entries: Vec<(String, Entry)>,
}

impl Drop for Staged {
    fn drop(&mut self) {
        if let Some(up) = self.folder.parent()
            && fs::symlink_metadata(&self.folder).is_ok()
        {
            let _ = crate::disk::remove(up, &self.folder);
        }
    }
}

/// The clones a restore left, to put back each into a folder beside where it goes, for
/// [`Memory::place`]. Holds no lock on the memory while it reads: saves go on meanwhile, carrying
/// these clones as they were saved.
pub struct Behind {
    store: std::sync::Arc<dyn Store>,
    root: PathBuf,
    clones: Vec<(String, Vec<(String, Entry)>)>,
}

impl Behind {
    /// The clones' folders, relative to the memory's root.
    pub fn clones(&self) -> Vec<String> {
        self.clones.iter().map(|(c, _)| c.clone()).collect()
    }

    /// Whether trying again is no use for a clone that failed so: the disk has no room for it, or what
    /// was saved of it is gone.
    pub fn for_good(why: &str) -> bool {
        // ENOSPC, the same number on Linux and macOS.
        why.contains(NO_ROOM) || why.contains("(os error 28)") || why.ends_with(PACK_GONE)
    }

    /// Clone `rel` back beside where it goes (its packs read FETCHES at once), with its time and
    /// bytes for githostd's record. None: it isn't one of these.
    pub fn stage(&self, rel: &str) -> Option<(Res<Staged>, Restored)> {
        let (_, entries) = self.clones.iter().find(|(c, _)| c == rel)?;
        let clock = std::time::Instant::now();
        let bytes = entries
            .iter()
            .map(|(_, e)| match e {
                Entry::File { size, .. } => *size,
                _ => 0,
            })
            .sum();
        let free = crate::disk::free(&self.root);
        let r = if free < bytes {
            Err(format!(
                "{NO_ROOM} ({} needed, {} free)",
                crate::disk::human(bytes),
                crate::disk::human(free)
            ))
        } else {
            self.one(rel, entries.clone())
        };
        let files = entries.iter().filter(|(_, e)| matches!(e, Entry::File { .. })).count();
        Some((
            r,
            Restored {
                files,
                bytes,
                ms: clock.elapsed().as_millis(),
                ..Restored::default()
            },
        ))
    }

    fn one(&self, rel: &str, mut entries: Vec<(String, Entry)>) -> Res<Staged> {
        let dest = under(&self.root, rel)?;
        let name = dest
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| format!("{} has no name", dest.display()))?;
        let staging = dest.with_file_name(format!(".{name}{RESTORING}"));
        let _ = fs::remove_dir_all(&staging);
        // Dropped with whatever it has if this fails.
        let mut staged = Staged {
            folder: staging.clone(),
            entries: Vec::new(),
        };
        let mut at: Vec<(PathBuf, &mut Entry)> = Vec::new();
        for (r, e) in entries.iter_mut() {
            let tail = r.strip_prefix(rel).unwrap_or("").trim_start_matches('/');
            at.push((if tail.is_empty() { staging.clone() } else { staging.join(tail) }, e));
        }
        put_back(self.store.as_ref(), &mut at)?;
        staged.entries = entries;
        Ok(staged)
    }
}

/// The pack being filled.
struct Packer<'a> {
    store: &'a dyn Store,
    name: String,
    buf: Vec<u8>,
    done: BTreeMap<String, u64>,
    sent: usize,
}

impl Packer<'_> {
    fn flush(&mut self) -> Res<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let z = compress(&self.buf)?;
        self.store.put(&self.name, &z)?;
        self.sent += z.len();
        self.done.insert(
            std::mem::replace(&mut self.name, pack_name()),
            self.buf.len() as u64,
        );
        self.buf.clear();
        Ok(())
    }

    /// The whole of `f`, as it reads now.
    fn add(&mut self, mut f: fs::File) -> Res<Vec<Part>> {
        let mut parts = Vec::new();
        loop {
            let at = self.buf.len();
            let room = (PACK - at) as u64;
            let n = (&mut f)
                .take(room)
                .read_to_end(&mut self.buf)
                .map_err(|e| e.to_string())? as u64;
            if n > 0 {
                parts.push(Part {
                    pack: self.name.clone(),
                    at: at as u64,
                    len: n,
                });
            }
            if self.buf.len() < PACK {
                return Ok(parts);
            }
            self.flush()?;
        }
    }
}

impl Memory {
    pub fn new(root: &Path, skip: Vec<PathBuf>, store: Box<dyn Store>) -> Memory {
        Memory {
            restored: Restored::default(),
            root: root.into(),
            skip,
            store: std::sync::Arc::from(store),
            pending: std::sync::Arc::default(),
            last: Manifest::default(),
            tag: Expect::Any,
            lean_from: None,
            sent: BTreeMap::new(),
            sent_packs: BTreeMap::new(),
            sweep: true,
        }
    }

    /// Clones of repositories at `from` (githost's address) kept without their objects.
    pub fn lean_clones(mut self, from: &str) -> Memory {
        self.lean_from = Some(format!("{}/", from.trim_end_matches('/')));
        self
    }

    /// The clones restored without their objects that no wake has put back yet, by their `.git`.
    pub fn waiting_clones(&self) -> Vec<PathBuf> {
        crate::clones::waiting_in(&self.root, self.last.entries.keys())
    }

    /// Put the saved memory back, all of it. False: there is none, so the agent is new here.
    pub fn restore(&mut self) -> Res<bool> {
        self.restore_but_clones(Path::new(""), |_| Vec::new())
    }

    /// Put back everything a turn needs: all but the clones inside an agent's own folder, which are
    /// [`Memory::behind`]'s. `folders` says which folders are agents', from githostd's record as it was
    /// saved at `record` (relative to the root). Only those clones wait, since only of those is the
    /// agent told: a clone elsewhere (`~/.nvm`) may be what its tools are, and an agent whose own folder
    /// is a repository would otherwise start with none of its files. Without a record, none waits.
    /// False: there's no memory, so the agent is new here.
    pub fn restore_but_clones(
        &mut self,
        record: &Path,
        folders: impl Fn(&[u8]) -> Vec<PathBuf>,
    ) -> Res<bool> {
        let clock = std::time::Instant::now();
        let Some((raw, tag)) = read_unpacked(self.store.as_ref(), MANIFEST)? else {
            self.tag = Expect::Absent;
            return Ok(false);
        };
        self.tag = tag.map_or(Expect::Any, Expect::At);
        let mut m: Manifest = serde_json::from_slice(&raw)
            .map_err(|e| format!("the saved memory's manifest: {e}"))?;
        if m.version != VERSION {
            return Err(format!(
                "the saved memory is version {}, and this githostd reads {VERSION}",
                m.version
            ));
        }
        let agents: Vec<String> = match record.to_str().and_then(|r| m.entries.get(r)) {
            Some(Entry::File { parts, .. }) => {
                folders(&read_parts(self.store.as_ref(), parts)?)
                    .iter()
                    .filter_map(|f| self.rel(f))
                    .collect()
            }
            _ => Vec::new(),
        };
        let mut clones = clone_roots(&m.entries);
        clones.retain(|c| agents.iter().any(|a| c != a && under_rel(c, a)));
        let later = |rel: &str| clones.iter().any(|c| under_rel(rel, c));
        let mut now: Vec<(PathBuf, &mut Entry)> = Vec::new();
        let mut stats = Restored {
            clones_later: clones.len(),
            ..Restored::default()
        };
        for (rel, e) in m.entries.iter_mut() {
            if later(rel) {
                if let Entry::File { size, .. } = e {
                    stats.clone_bytes_later += *size;
                }
                continue;
            }
            now.push((under(&self.root, rel)?, e));
        }
        let put = put_back(self.store.as_ref(), &mut now)?;
        stats.packs = put.packs;
        stats.files = put.files;
        stats.bytes = put.bytes;
        stats.packs_ms = put.packs_ms;
        *self.pending.lock().unwrap_or_else(|e| e.into_inner()) =
            clones.into_iter().map(|c| (c.clone(), c)).collect();
        self.last = m;
        stats.ms = clock.elapsed().as_millis();
        self.restored = stats;
        Ok(true)
    }

    /// The clones the last restore left, to put back on a thread of their own. None: there are none.
    pub fn behind(&self) -> Option<Behind> {
        let pending = self.pending.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if pending.is_empty() {
            return None;
        }
        let clones = pending
            .into_keys()
            .map(|c| {
                let entries = self
                    .last
                    .entries
                    .iter()
                    .filter(|(rel, _)| under_rel(rel, &c))
                    .map(|(rel, e)| (rel.clone(), e.clone()))
                    .collect();
                (c, entries)
            })
            .collect();
        Some(Behind {
            store: self.store.clone(),
            root: self.root.clone(),
            clones,
        })
    }

    /// Move clone `rel` (as it was saved) into place, whole: from now on saves walk it as any folder.
    /// Where it went: its own path, or beside it when something was made there meanwhile.
    pub fn place(&mut self, rel: &str, mut staged: Staged) -> Res<PathBuf> {
        self.step_aside();
        let to = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(rel)
            .cloned()
            .ok_or_else(|| format!("{rel} isn't coming back"))?;
        let dest = under(&self.root, &to)?;
        fs::rename(&staged.folder, &dest).map_err(|e| format!("{}: {e}", dest.display()))?;
        for (r, e) in std::mem::take(&mut staged.entries) {
            let tail = r.strip_prefix(rel).unwrap_or("");
            self.last.entries.insert(format!("{to}{tail}"), e);
        }
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(rel);
        Ok(dest)
    }

    /// `p` relative to the root, if it's inside.
    fn rel(&self, p: &Path) -> Option<String> {
        p.strip_prefix(&self.root)
            .ok()
            .or_else(|| p.strip_prefix(self.root.canonicalize().ok()?).ok())
            .and_then(|r| r.to_str())
            .map(str::to_string)
    }

    /// Let go of the clones at `path` or inside it that aren't back yet: they don't come back, and the
    /// next save keeps nothing of them. Their bytes.
    pub fn forget(&mut self, path: &Path) -> u64 {
        // Something made where one was coming back is what `path` names now, and the clone isn't.
        self.step_aside();
        let Some(path) = self.rel(path) else { return 0 };
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let gone: Vec<String> = pending
            .values()
            .filter(|to| under_rel(to, &path))
            .cloned()
            .collect();
        pending.retain(|_, to| !gone.contains(to));
        let mut bytes = 0;
        self.last.entries.retain(|rel, e| {
            let goes = gone.iter().any(|g| under_rel(rel, g));
            if let (true, Entry::File { size, .. }) = (goes, e) {
                bytes += *size;
            }
            !goes
        });
        bytes
    }

    /// Where something was made at the path of a clone that isn't back yet, the clone goes beside it
    /// instead. Both are kept: what's there is the agent's and saved like anything else, which it
    /// wouldn't be while its path stood for the saved clone.
    fn step_aside(&mut self) {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        for to in pending.values_mut() {
            if fs::symlink_metadata(self.root.join(&*to)).is_err() {
                continue;
            }
            let from = to.clone();
            let mut n = 1;
            let aside = loop {
                let name = if n == 1 {
                    format!("{from}{ASIDE}")
                } else {
                    format!("{from}{ASIDE}-{n}")
                };
                if fs::symlink_metadata(self.root.join(&name)).is_err()
                    && !self.last.entries.contains_key(&name)
                {
                    break name;
                }
                n += 1;
            };
            let moving: Vec<String> = self
                .last
                .entries
                .keys()
                .filter(|r| under_rel(r, &from))
                .cloned()
                .collect();
            for r in moving {
                if let Some(e) = self.last.entries.remove(&r) {
                    self.last
                        .entries
                        .insert(format!("{aside}{}", &r[from.len()..]), e);
                }
            }
            *to = aside;
        }
    }

    /// The clones not back yet, as they stand from now on.
    pub fn coming(&self) -> Coming {
        Coming {
            root: self.root.clone(),
            pending: self.pending.clone(),
        }
    }

    /// The clones not back yet, by their folder.
    pub fn clones_coming(&self) -> Vec<PathBuf> {
        self.coming().paths()
    }

    /// Every file, folder and link under the root but what's skipped, by its path there. Sockets,
    /// pipes and devices aren't kept, nor a name that isn't UTF-8.
    fn walk(&self) -> BTreeMap<String, fs::Metadata> {
        let pending: Vec<PathBuf> = self.clones_coming();
        let mut out = BTreeMap::new();
        let mut dirs = vec![self.root.clone()];
        // The objects of clones kept without them, and what a wake fills them from.
        let mut lean: Vec<PathBuf> = Vec::new();
        while let Some(d) = dirs.pop() {
            let Ok(list) = fs::read_dir(&d) else { continue };
            for e in list.flatten() {
                let p = e.path();
                if self.skip.contains(&p)
                    || lean.contains(&p)
                    || pending.contains(&p)
                    || p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(RESTORING))
                {
                    continue;
                }
                // It may be gone by now: the agent is working.
                let Ok(m) = fs::symlink_metadata(&p) else {
                    continue;
                };
                let t = m.file_type();
                if !(t.is_dir() || t.is_file() || t.is_symlink()) {
                    continue;
                }
                if t.is_dir() && made_again(&p) {
                    continue;
                }
                if t.is_dir()
                    && let Some(from) = &self.lean_from
                    && crate::clones::kept_lean(&p, from)
                {
                    // Its pack of what githost lacks is made before its folder is read. If it
                    // can't be, the one there is kept: the clone is waiting for a wake, or git
                    // couldn't read it now.
                    if crate::clones::pack_unpushed(&p).is_err() {
                        // Not its path or why: both are the agent's (githostd's stderr counts as
                        // published). The clone is kept, and its wake says what's wrong.
                        eprintln!("githostd: a clone waiting for its objects kept as last saved");
                    }
                    for n in ["objects", "objects.waking", "githost-waking"] {
                        lean.push(p.join(n));
                    }
                }
                if t.is_dir() {
                    dirs.push(p.clone());
                }
                if let Some(rel) = p.strip_prefix(&self.root).ok().and_then(|r| r.to_str()) {
                    out.insert(rel.to_string(), m);
                }
            }
        }
        out
    }

    /// Keep the memory as it is now. Sends nothing when nothing changed.
    pub fn save(&mut self) -> Res<Saved> {
        self.step_aside();
        let found = self.walk();
        // Clones not back yet: their saved entries, as they were.
        let coming: Vec<String> = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect();
        let carried: Vec<(String, Entry)> = self
            .last
            .entries
            .iter()
            .filter(|(rel, _)| coming.iter().any(|c| under_rel(rel, c)))
            .map(|(r, e)| (r.clone(), e.clone()))
            .collect();
        // A file kept as it is: same size, mode and change time as when its bytes were sent.
        let same = |rel: &str, m: &fs::Metadata| -> Option<Entry> {
            let fits = |e: &Entry| match e {
                Entry::File {
                    mode,
                    ctime: c,
                    size,
                    ..
                } => m.is_file() && *mode == m.mode() && *c == ctime(m) && *size == m.len(),
                _ => false,
            };
            // Sent by a save that failed, and unchanged since: those bytes are stored already.
            [self.sent.get(rel), self.last.entries.get(rel)]
                .into_iter()
                .flatten()
                .find(|e| fits(e))
                .cloned()
        };
        let mut kept: BTreeMap<&String, Entry> = found
            .iter()
            .filter_map(|(rel, m)| Some((rel, same(rel, m)?)))
            .collect();
        // A pack mostly of bytes nothing uses is let go: its files are sent again.
        let mut live: HashMap<String, u64> = HashMap::new();
        for e in kept.values().chain(carried.iter().map(|(_, e)| e)) {
            if let Entry::File { parts, .. } = e {
                for p in parts {
                    *live.entry(p.pack.clone()).or_default() += p.len;
                }
            }
        }
        let thin: BTreeSet<&String> = self
            .last
            .packs
            .iter()
            .chain(&self.sent_packs)
            .filter(|(name, size)| live.get(*name).copied().unwrap_or(0) * 2 < **size)
            .map(|(name, _)| name)
            .collect();
        kept.retain(|_, e| match e {
            Entry::File { parts, .. } => !parts.iter().any(|p| thin.contains(&p.pack)),
            _ => true,
        });

        let mut packer = Packer {
            store: self.store.as_ref(),
            name: pack_name(),
            buf: Vec::new(),
            done: BTreeMap::new(),
            sent: 0,
        };
        let mut next = Manifest {
            version: VERSION,
            ..Manifest::default()
        };
        let mut saved = Saved::default();
        // What saves that failed sent goes in a manifest, or is deleted, though nothing changed since.
        let mut shape_changed = found.len() + carried.len() != self.last.entries.len()
            || !self.sent_packs.is_empty();
        let sending = (|| -> Res<()> {
            for (rel, m) in &found {
                let path = self.root.join(rel);
                let e = if m.is_dir() {
                    Entry::Dir { mode: m.mode() }
                } else if m.is_symlink() {
                    let Ok(to) = fs::read_link(&path) else {
                        continue;
                    };
                    let Some(to) = to.to_str() else { continue };
                    Entry::Link { to: to.into() }
                } else if let Some(e) = kept.remove(rel) {
                    saved.files += 1;
                    e
                } else {
                    // Gone, or closed to us: left out, rather than failing everything else's save.
                    let Ok(f) = fs::File::open(&path) else {
                        continue;
                    };
                    let parts = packer.add(f)?;
                    saved.files += 1;
                    saved.changed += 1;
                    Entry::File {
                        mode: m.mode(),
                        mtime: mtime(m),
                        // As it was before reading: a write since shows as a change next time.
                        ctime: ctime(m),
                        size: m.len(),
                        parts,
                    }
                };
                shape_changed |= match (&e, self.last.entries.get(rel)) {
                    (Entry::Dir { mode: a }, Some(Entry::Dir { mode: b })) => a != b,
                    (Entry::Link { to: a }, Some(Entry::Link { to: b })) => a != b,
                    (Entry::File { .. }, Some(Entry::File { .. })) => false,
                    _ => true,
                };
                next.entries.insert(rel.clone(), e);
            }
            for (rel, e) in &carried {
                next.entries.insert(rel.clone(), e.clone());
            }
            if saved.changed == 0 && !shape_changed && self.last.version == VERSION {
                return Ok(());
            }
            packer.flush()
        })();
        let (done, sent) = (packer.done, packer.sent);
        if let Err(e) = sending {
            // What went out whole is kept for the next save; what didn't, the sweep finds.
            for (rel, e) in next.entries {
                if let Entry::File { parts, .. } = &e
                    && parts.iter().all(|p| done.contains_key(&p.pack))
                    && !parts.is_empty()
                {
                    self.sent.insert(rel, e);
                }
            }
            self.sent_packs.extend(done);
            self.sweep = true;
            return Err(e);
        }
        if done.is_empty() && saved.changed == 0 && !shape_changed && self.last.version == VERSION {
            return Ok(saved);
        }
        saved.sent = sent;
        next.packs = done;
        for e in next.entries.values() {
            if let Entry::File { parts, .. } = e {
                for p in parts {
                    if let Some(size) = self
                        .last
                        .packs
                        .get(&p.pack)
                        .or(self.sent_packs.get(&p.pack))
                    {
                        next.packs.insert(p.pack.clone(), *size);
                    }
                }
            }
        }
        let z = compress(&serde_json::to_vec(&next).map_err(|e| e.to_string())?)?;
        let put = self.store.put_if(MANIFEST, &z, &self.tag).inspect_err(|_| {
            // Whether it landed isn't known: what it would have used stays, for the next save
            // and for the sweep.
            self.sweep = true;
            for (rel, e) in &next.entries {
                if matches!(e, Entry::File { parts, .. } if parts.iter().any(|p| next.packs.contains_key(&p.pack))) {
                    self.sent.insert(rel.clone(), e.clone());
                }
            }
            self.sent_packs.extend(next.packs.clone());
        })?;
        self.tag = match put {
            Put::Stored(tag) => tag.map_or(Expect::Any, Expect::At),
            // A write that landed but whose answer was lost looks the same on its retry: it's ours
            // when what's there is what we wrote.
            Put::Lost => match self.store.get_tagged(MANIFEST)? {
                Some((there, tag)) if there == z => tag.map_or(Expect::Any, Expect::At),
                _ => {
                    return Err(
                        "another githostd saved this agent's memory since this one read it: \
                         not saved, and nothing deleted"
                            .into(),
                    );
                }
            },
        };
        saved.sent += z.len();
        // The new manifest stands: what only the old one used can go, and what saves that failed
        // sent and it doesn't use. One left behind is only storage, and the next sweep's.
        for old in self.last.packs.keys().chain(self.sent_packs.keys()) {
            if !next.packs.contains_key(old) {
                let _ = self.store.delete(old);
            }
        }
        self.sent.clear();
        self.sent_packs.clear();
        self.last = next;
        // Once: a sweep that can't list (an engine without the list, say) isn't tried at every save.
        if std::mem::take(&mut self.sweep)
            && let Err(e) = self.sweep_store()
        {
            eprintln!("githostd: not swept: {e}");
        }
        Ok(saved)
    }

    /// Delete every pack the manifest that stands doesn't name. Safe once that manifest is this
    /// githostd's own: another saving this agent (an old container still draining) loses its next
    /// manifest write to it, and deletes nothing then, so the packs it's sending were never to be
    /// used. Reads and deletes one object each, outside any one request to githost.
    fn sweep_store(&self) -> Res<usize> {
        let mut gone = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..SWEEP_PAGES {
            let (names, next) = self.store.list(cursor.as_deref())?;
            gone.extend(
                names
                    .into_iter()
                    .filter(|n| n.starts_with("pack-") && !self.last.packs.contains_key(n)),
            );
            cursor = next;
            if cursor.is_none() {
                break;
            }
        }
        for n in &gone {
            self.store.delete(n)?;
        }
        if !gone.is_empty() {
            eprintln!("githostd: swept {} packs no save uses", gone.len());
        }
        Ok(gone.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Fake {
        objects: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
        /// Refuse the manifest: a container that dies mid-save.
        dies: Arc<Mutex<bool>>,
        /// Reads still to come back cut short: a body that ends early without an error.
        short: Arc<Mutex<usize>>,
        /// Each object's version, as R2's etag: bumped at each write.
        versions: Arc<Mutex<BTreeMap<String, u64>>>,
        /// The next conditional write lands, but its answer is lost: its retry is refused.
        answer_lost: Arc<Mutex<bool>>,
        /// Packs still to be stored before the rest are refused: a connection that goes mid-save.
        packs_left: Arc<Mutex<Option<usize>>>,
        /// Packs stored, all told.
        packs_put: Arc<Mutex<usize>>,
    }

    impl Store for Fake {
        fn get(&self, name: &str) -> Res<Option<Vec<u8>>> {
            let mut b = self.objects.lock().unwrap().get(name).cloned();
            let mut short = self.short.lock().unwrap();
            if *short > 0
                && let Some(b) = b.as_mut()
            {
                *short -= 1;
                b.truncate(b.len() / 2);
            }
            Ok(b)
        }
        fn put(&self, name: &str, bytes: &[u8]) -> Res<()> {
            if name == MANIFEST && *self.dies.lock().unwrap() {
                return Err("died".into());
            }
            if name != MANIFEST {
                if let Some(left) = self.packs_left.lock().unwrap().as_mut() {
                    if *left == 0 {
                        return Err("connection reset".into());
                    }
                    *left -= 1;
                }
                *self.packs_put.lock().unwrap() += 1;
            }
            self.objects
                .lock()
                .unwrap()
                .insert(name.into(), bytes.into());
            Ok(())
        }
        fn delete(&self, name: &str) -> Res<()> {
            self.objects.lock().unwrap().remove(name);
            self.versions.lock().unwrap().remove(name);
            Ok(())
        }
        fn get_tagged(&self, name: &str) -> Res<Option<(Vec<u8>, Option<String>)>> {
            let tag = self.versions.lock().unwrap().get(name).map(u64::to_string);
            Ok(self.get(name)?.map(|b| (b, tag)))
        }
        fn put_if(&self, name: &str, bytes: &[u8], expect: &Expect) -> Res<Put> {
            let now = self.versions.lock().unwrap().get(name).copied();
            let holds = match expect {
                Expect::Any => true,
                Expect::Absent => now.is_none(),
                Expect::At(t) => now.map(|v| v.to_string()).as_ref() == Some(t),
            };
            if !holds {
                return Ok(Put::Lost);
            }
            self.put(name, bytes)?;
            let mut versions = self.versions.lock().unwrap();
            let v = versions.entry(name.into()).or_insert(0);
            *v += 1;
            if std::mem::take(&mut *self.answer_lost.lock().unwrap()) {
                return Ok(Put::Lost);
            }
            Ok(Put::Stored(Some(v.to_string())))
        }
        /// Two names a page, so a sweep follows the cursor.
        fn list(&self, cursor: Option<&str>) -> Res<(Vec<String>, Option<String>)> {
            let objects = self.objects.lock().unwrap();
            let names: Vec<String> = objects
                .keys()
                .filter(|n| cursor.is_none_or(|c| n.as_str() > c))
                .take(2)
                .cloned()
                .collect();
            let more = names.last().is_some_and(|l| objects.keys().any(|n| n > l));
            Ok((names.clone(), more.then(|| names.last().unwrap().clone())))
        }
    }

    fn packs_in(store: &Fake) -> usize {
        store
            .objects
            .lock()
            .unwrap()
            .keys()
            .filter(|n| n.starts_with("pack-"))
            .count()
    }

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "githostd-memory-{name}-{}",
            crate::util::hex(&crate::util::rand_bytes::<6>())
        ));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn mem(root: &Path, store: &Fake) -> Memory {
        Memory::new(root, vec![root.join("cache")], Box::new(store.clone()))
    }

    /// A home as a wake finds it: the conversation, githostd's record, and a clone with history.
    fn home_with_a_clone(a: &Path) {
        fs::create_dir_all(a.join(".claude/projects/p")).unwrap();
        fs::write(a.join(".claude/projects/p/conv.jsonl"), b"{\"turn\":1}").unwrap();
        fs::create_dir_all(a.join("githostd/agents/o/n/repo/.git/objects/ab")).unwrap();
        fs::write(a.join("githostd/state.json"), b"{}").unwrap();
        fs::write(a.join("githostd/agents/o/n/repo/.git/objects/ab/cd"), vec![7u8; 40_000]).unwrap();
        fs::write(a.join("githostd/agents/o/n/repo/README"), b"hello").unwrap();
    }

    /// A restore that leaves the clones in agent o/n's folder for after.
    fn but_clones(m: &mut Memory, root: &Path) -> bool {
        m.restore_but_clones(Path::new("githostd/state.json"), |_| {
            vec![root.join("githostd/agents/o/n")]
        })
        .unwrap()
    }

    #[test]
    fn only_clones_inside_an_agents_own_folder_wait() {
        // Its tools' clone, and an agent whose own folder is a repository, with a clone in it.
        for own in [false, true] {
            let (a, b, store) = (dir("a"), dir("b"), Fake::default());
            home_with_a_clone(&a);
            fs::create_dir_all(a.join(".nvm/.git")).unwrap();
            fs::write(a.join(".nvm/nvm.sh"), b"tools").unwrap();
            if own {
                fs::create_dir_all(a.join("githostd/agents/o/n/.git")).unwrap();
                fs::write(a.join("githostd/agents/o/n/notes"), b"mine").unwrap();
            }
            mem(&a, &store).save().unwrap();
            let mut m = mem(&b, &store);
            assert!(but_clones(&mut m, &b));
            assert_eq!(fs::read(b.join(".nvm/nvm.sh")).unwrap(), b"tools");
            let there = b.join("githostd/agents/o/n/repo/README").exists();
            if own {
                assert_eq!(fs::read(b.join("githostd/agents/o/n/notes")).unwrap(), b"mine");
                assert!(there && m.behind().is_none());
            } else {
                assert!(!there && m.behind().is_some());
            }
        }
    }

    #[test]
    fn a_clone_let_go_before_its_back_never_comes_and_isnt_saved() {
        let (a, b, c, store) = (dir("a"), dir("b"), dir("c"), Fake::default());
        home_with_a_clone(&a);
        mem(&a, &store).save().unwrap();
        let mut m = mem(&b, &store);
        assert!(but_clones(&mut m, &b));
        let repo = "githostd/agents/o/n/repo";
        let (staged, _) = m.behind().unwrap().stage(repo).unwrap();
        assert_eq!(m.forget(&b.join("githostd/agents/o/n/other")), 0);
        assert_eq!(m.forget(&b.join(repo)), 40_005);
        // It was half way: not placed, and nothing of it left on the disk.
        assert!(m.place(repo, staged.unwrap()).is_err());
        assert_eq!(fs::read_dir(b.join("githostd/agents/o/n")).unwrap().count(), 0);
        m.save().unwrap();
        assert!(mem(&c, &store).restore().unwrap());
        assert!(!c.join(repo).exists());
        assert!(c.join(".claude/projects/p/conv.jsonl").exists());
    }

    #[test]
    fn a_wake_puts_back_what_a_turn_needs_first_and_each_clone_whole_after() {
        let (a, b, c, store) = (dir("a"), dir("b"), dir("c"), Fake::default());
        home_with_a_clone(&a);
        mem(&a, &store).save().unwrap();

        let mut m = mem(&b, &store);
        assert!(but_clones(&mut m, &b));
        assert_eq!(fs::read(b.join(".claude/projects/p/conv.jsonl")).unwrap(), b"{\"turn\":1}");
        assert!(b.join("githostd/state.json").exists());
        // The clone isn't there at all until it's whole; its parent, the agent's folder, is.
        assert!(b.join("githostd/agents/o/n").is_dir());
        assert!(!b.join("githostd/agents/o/n/repo").exists());
        assert_eq!(m.clones_coming(), vec![b.join("githostd/agents/o/n/repo")]);
        assert_eq!((m.restored.clones_later, m.restored.clone_bytes_later), (1, 40_005));

        // A save meanwhile (the agent works) keeps the clone as it was saved.
        fs::write(b.join(".claude/projects/p/conv.jsonl"), b"{\"turn\":2}").unwrap();
        m.save().unwrap();
        assert!(mem(&c, &store).restore().unwrap());
        assert_eq!(fs::read(c.join("githostd/agents/o/n/repo/README")).unwrap(), b"hello");
        assert_eq!(fs::read(c.join(".claude/projects/p/conv.jsonl")).unwrap(), b"{\"turn\":2}");

        // Behind: the clone comes back whole, renamed into place, with nothing left beside it.
        let behind = m.behind().unwrap();
        assert_eq!(behind.clones(), vec!["githostd/agents/o/n/repo".to_string()]);
        let (r, took) = behind.stage("githostd/agents/o/n/repo").unwrap();
        assert!(!b.join("githostd/agents/o/n/repo").exists(), "not until it's placed");
        // And a save while it's half way walks neither it nor its folder beside.
        assert_eq!(m.save().unwrap().changed, 0);
        m.place("githostd/agents/o/n/repo", r.unwrap()).unwrap();
        assert_eq!(took.bytes, 40_005);
        assert_eq!(fs::read(b.join("githostd/agents/o/n/repo/.git/objects/ab/cd")).unwrap().len(), 40_000);
        assert!(m.clones_coming().is_empty());
        let beside: Vec<_> = fs::read_dir(b.join("githostd/agents/o/n")).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(beside, vec![std::ffi::OsString::from("repo")]);
        // Saved from then on as any folder is: unchanged, nothing sent.
        let saved = m.save().unwrap();
        assert_eq!(saved.changed, 0, "{saved:?}");
    }

    #[test]
    fn a_folder_made_where_a_clone_was_coming_back_is_kept_and_saved_and_so_is_the_clone() {
        let repo = "githostd/agents/o/n/repo";
        // The save comes before the clone is back, or after: either way both are there next wake.
        for save_first in [true, false] {
            let (a, b, c, store) = (dir("a"), dir("b"), dir("c"), Fake::default());
            home_with_a_clone(&a);
            mem(&a, &store).save().unwrap();
            let mut m = mem(&b, &store);
            assert!(but_clones(&mut m, &b));
            let behind = m.behind().unwrap();
            fs::create_dir_all(b.join(repo)).unwrap();
            fs::write(b.join(repo).join("mine"), b"the agent's").unwrap();
            if save_first {
                m.save().unwrap();
                // Killed here, before the clone was back: nothing of either is lost.
                let d = dir("d");
                assert!(mem(&d, &store).restore().unwrap());
                assert_eq!(fs::read(d.join(repo).join("mine")).unwrap(), b"the agent's");
                let kept = d.join(format!("{repo}{ASIDE}/README"));
                assert_eq!(fs::read(kept).unwrap(), b"hello");
            }
            let (staged, _) = behind.stage(repo).unwrap();
            let at = m.place(repo, staged.unwrap()).unwrap();
            assert_eq!(at, b.join(format!("{repo}{ASIDE}")));
            assert!(m.clones_coming().is_empty());
            m.save().unwrap();
            assert!(mem(&c, &store).restore().unwrap());
            assert_eq!(fs::read(c.join(repo).join("mine")).unwrap(), b"the agent's");
            assert!(!c.join(repo).join("README").exists());
            assert_eq!(fs::read(c.join(format!("{repo}{ASIDE}/README"))).unwrap(), b"hello");
        }
    }

    #[test]
    fn of_two_githostds_saving_one_agent_the_later_loses_and_deletes_nothing() {
        let (a, b, c, store) = (dir("a"), dir("b"), dir("c"), Fake::default());
        fs::write(a.join("notes"), b"one").unwrap();
        let mut old = mem(&a, &store);
        assert!(!old.restore().unwrap());
        old.save().unwrap();
        // A new container wakes from that save while the old one still drains.
        let mut new = mem(&b, &store);
        assert!(new.restore().unwrap());
        fs::write(b.join("notes"), b"two, from the new container").unwrap();
        new.save().unwrap();
        fs::write(a.join("notes"), b"three, from the old one").unwrap();
        let e = old.save().unwrap_err();
        assert!(e.contains("another githostd"), "{e}");
        // The new container's save stands, whole: the old one deleted none of its packs.
        assert!(mem(&c, &store).restore().unwrap());
        assert_eq!(
            fs::read(c.join("notes")).unwrap(),
            b"two, from the new container"
        );
        // And the new one goes on saving over its own.
        fs::write(b.join("notes"), b"four").unwrap();
        new.save().unwrap();
    }

    #[test]
    fn a_save_whose_answer_was_lost_finds_its_own_manifest_and_goes_on() {
        let (a, b, store) = (dir("a"), dir("b"), Fake::default());
        fs::write(a.join("notes"), b"one").unwrap();
        let mut m = mem(&a, &store);
        assert!(!m.restore().unwrap());
        m.save().unwrap();
        // The write lands, and the answer to it is lost: its retry is refused as someone else's.
        *store.answer_lost.lock().unwrap() = true;
        fs::write(a.join("notes"), b"two").unwrap();
        m.save().unwrap();
        // It knew the manifest for its own, so the next save writes over it.
        fs::write(a.join("notes"), b"three").unwrap();
        m.save().unwrap();
        assert!(mem(&b, &store).restore().unwrap());
        assert_eq!(fs::read(b.join("notes")).unwrap(), b"three");
    }

    #[test]
    fn a_read_cut_short_is_read_again_and_three_in_a_row_say_so() {
        let (a, b, c, store) = (dir("a"), dir("b"), dir("c"), Fake::default());
        let big: Vec<u8> = (0..300_000u32).flat_map(|i| i.to_le_bytes()).collect();
        fs::write(a.join("kept"), &big).unwrap();
        mem(&a, &store).save().unwrap();
        // The manifest's read and a pack's both come back short once: the wake goes on.
        *store.short.lock().unwrap() = 2;
        assert!(mem(&b, &store).restore().unwrap());
        assert_eq!(fs::read(b.join("kept")).unwrap(), big);
        // Short every time: an error naming what couldn't be read, not memory made up.
        *store.short.lock().unwrap() = usize::MAX;
        let e = mem(&c, &store).restore().unwrap_err();
        assert!(e.contains("3 reads in a row"), "{e}");
    }

    #[test]
    fn a_new_disk_gets_back_files_links_modes_and_times() {
        let (a, b, store) = (dir("a"), dir("b"), Fake::default());
        fs::create_dir_all(a.join("work/closed")).unwrap();
        fs::create_dir_all(a.join("cache")).unwrap();
        fs::write(a.join("cache/big"), b"made again").unwrap();
        fs::write(a.join("work/run.sh"), b"#!/bin/sh\n").unwrap();
        fs::set_permissions(a.join("work/run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(a.join("work/closed/read-only"), b"x").unwrap();
        fs::write(a.join("work/empty"), b"").unwrap();
        std::os::unix::fs::symlink("run.sh", a.join("work/link")).unwrap();
        // Larger than two packs, so it spans three.
        let big: Vec<u8> = (0..PACK * 2 + 77).map(|i| (i * 7 % 251) as u8).collect();
        fs::write(a.join("work/big"), &big).unwrap();
        let then = SystemTime::UNIX_EPOCH + Duration::new(1_700_000_000, 123_456_789);
        fs::File::options()
            .write(true)
            .open(a.join("work/run.sh"))
            .unwrap()
            .set_modified(then)
            .unwrap();
        fs::set_permissions(a.join("work/closed"), fs::Permissions::from_mode(0o555)).unwrap();

        assert!(!mem(&a, &store).restore().unwrap(), "a new agent");
        let s = mem(&a, &store).save().unwrap();
        assert_eq!((s.files, s.changed), (4, 4));

        let mut m = mem(&b, &store);
        assert!(m.restore().unwrap());
        assert_eq!(fs::read(b.join("work/big")).unwrap(), big);
        assert_eq!(fs::read(b.join("work/empty")).unwrap(), b"");
        assert_eq!(fs::read(b.join("work/closed/read-only")).unwrap(), b"x");
        assert_eq!(
            fs::read_link(b.join("work/link")).unwrap(),
            Path::new("run.sh")
        );
        let meta = fs::metadata(b.join("work/run.sh")).unwrap();
        assert_eq!(meta.mode() & 0o777, 0o755);
        assert_eq!(meta.modified().unwrap(), then);
        assert_eq!(
            fs::metadata(b.join("work/closed")).unwrap().mode() & 0o777,
            0o555
        );
        assert!(!b.join("cache").exists(), "skipped");
        // What was just put back isn't sent again.
        assert_eq!(m.save().unwrap().sent, 0);
        for d in [a, b] {
            let _ = fs::set_permissions(d.join("work/closed"), fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(d);
        }
    }

    #[test]
    fn a_save_sends_only_what_changed_and_lets_old_bytes_go() {
        let (a, b, store) = (dir("a"), dir("b"), Fake::default());
        let noise = crate::util::rand_bytes::<200_000>();
        fs::write(a.join("large"), noise).unwrap();
        fs::write(a.join("log"), b"one\n").unwrap();
        let mut m = mem(&a, &store);
        assert!(m.save().unwrap().sent > 200_000);
        for i in 0..20 {
            fs::write(a.join("log"), format!("{i}\n").repeat(i + 2)).unwrap();
            let s = m.save().unwrap();
            assert_eq!(s.changed, 1);
            assert!(s.sent < 2_000, "{s:?}");
        }
        // The first pack, the latest log's and the manifest: the logs between are gone.
        assert_eq!(store.objects.lock().unwrap().len(), 3);
        fs::remove_file(a.join("large")).unwrap();
        m.save().unwrap();
        assert_eq!(store.objects.lock().unwrap().len(), 2);
        mem(&b, &store).restore().unwrap();
        assert!(!b.join("large").exists());
        assert_eq!(
            fs::read_to_string(b.join("log")).unwrap(),
            "19\n".repeat(21)
        );
        let _ = fs::remove_dir_all(a);
        let _ = fs::remove_dir_all(b);
    }

    #[test]
    fn what_a_build_makes_again_isnt_kept() {
        let (root, store) = (dir("builds"), Fake::default());
        for (p, b) in [
            ("repo/package.json", "{}"),
            ("repo/node_modules/a/index.js", "dependency"),
            (
                "repo/target/CACHEDIR.TAG",
                "Signature: 8a477f597d28d172789f06886806bc55\n",
            ),
            ("repo/target/debug/big", "built"),
            // Neither beside a package.json nor tagged: someone's own.
            ("tools/node_modules/mine.txt", "kept"),
            ("repo/out/target/notes.txt", "kept"),
        ] {
            let p = root.join(p);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, b).unwrap();
        }
        mem(&root, &store).save().unwrap();
        let back = dir("builds-back");
        assert!(mem(&back, &store).restore().unwrap());
        assert!(!back.join("repo/node_modules").exists());
        assert!(!back.join("repo/target").exists());
        for p in [
            "repo/package.json",
            "tools/node_modules/mine.txt",
            "repo/out/target/notes.txt",
        ] {
            assert!(back.join(p).is_file(), "{p}");
        }
    }

    #[test]
    fn a_committed_node_modules_is_kept() {
        let (root, store) = (dir("action"), Fake::default());
        fs::create_dir_all(root.join("node_modules/a")).unwrap();
        fs::write(root.join("package.json"), "{}").unwrap();
        fs::write(root.join("node_modules/a/index.js"), "committed").unwrap();
        for args in [&["init", "-q"][..], &["add", "-A"]] {
            let ok = std::process::Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status();
            assert!(ok.unwrap().success());
        }
        mem(&root, &store).save().unwrap();
        let back = dir("action-back");
        assert!(mem(&back, &store).restore().unwrap());
        assert!(back.join("node_modules/a/index.js").is_file());
    }

    /// A memory saved by githostd on 2026-12-16, kept as it was stored. An agent's saved memory
    /// outlives the githostd that wrote it, and one that can't be read is an agent that can't wake:
    /// so when the format changes, this goes on passing, and the new format gets one of its own.
    #[test]
    fn a_memory_saved_in_the_first_format_comes_back() {
        let store = Fake::default();
        let kept = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/memory-v1");
        for e in fs::read_dir(&kept).unwrap().flatten() {
            let name = e.file_name().into_string().unwrap();
            store
                .objects
                .lock()
                .unwrap()
                .insert(name, fs::read(e.path()).unwrap());
        }
        let back = dir("v1-back");
        assert!(mem(&back, &store).restore().unwrap());
        let read = |p: &str| fs::read_to_string(back.join(p)).unwrap();
        assert_eq!(read("work/notes.txt"), "the blue door\n");
        assert_eq!(read("work/empty"), "");
        assert_eq!(read("link"), "the blue door\n");
        assert_eq!(
            fs::read_link(back.join("link")).unwrap(),
            Path::new("work/notes.txt")
        );
        let run = fs::metadata(back.join("work/run.sh")).unwrap();
        assert_eq!(run.permissions().mode() & 0o777, 0o755);
        assert_eq!(run.mtime(), 1_797_000_000);
    }

    #[test]
    fn dying_mid_save_leaves_the_save_before_it() {
        let (a, b, store) = (dir("a"), dir("b"), Fake::default());
        fs::write(a.join("note"), b"first").unwrap();
        let mut m = mem(&a, &store);
        m.save().unwrap();
        *store.dies.lock().unwrap() = true;
        fs::write(a.join("note"), b"second!").unwrap();
        assert!(m.save().is_err());
        mem(&b, &store).restore().unwrap();
        assert_eq!(fs::read(b.join("note")).unwrap(), b"first");
        // The same process, alive after all, saves it next time.
        *store.dies.lock().unwrap() = false;
        m.save().unwrap();
        mem(&b, &store).restore().unwrap();
        assert_eq!(fs::read(b.join("note")).unwrap(), b"second!");
        let _ = fs::remove_dir_all(a);
        let _ = fs::remove_dir_all(b);
    }

    #[test]
    fn a_save_cut_short_sends_only_the_rest_next_time() {
        let (a, b, store) = (dir("a"), dir("b"), Fake::default());
        // Four files of a pack each: each is sent whole as its pack fills.
        for n in ["one", "two", "three", "four"] {
            fs::write(a.join(n), vec![n.len() as u8; PACK]).unwrap();
        }
        let mut m = mem(&a, &store);
        assert!(!m.restore().unwrap());
        *store.packs_left.lock().unwrap() = Some(2);
        assert!(m.save().unwrap_err().contains("connection reset"));
        assert_eq!(packs_in(&store), 2);
        assert!(!mem(&b, &store).restore().unwrap(), "nothing stands yet");
        // The next try sends the two files the first didn't, and nothing twice.
        *store.packs_left.lock().unwrap() = None;
        let s = m.save().unwrap();
        assert_eq!((s.files, s.changed), (4, 2));
        assert_eq!(*store.packs_put.lock().unwrap(), 4);
        assert_eq!(packs_in(&store), 4);
        assert!(mem(&b, &store).restore().unwrap());
        for n in ["one", "two", "three", "four"] {
            assert_eq!(fs::read(b.join(n)).unwrap(), vec![n.len() as u8; PACK]);
        }
        // One changed while the save failed is sent again, and its first bytes let go.
        *store.packs_left.lock().unwrap() = Some(1);
        fs::write(a.join("five"), vec![5; PACK]).unwrap();
        fs::write(a.join("six"), vec![6; PACK]).unwrap();
        assert!(m.save().is_err());
        fs::write(a.join("five"), vec![55; PACK]).unwrap();
        *store.packs_left.lock().unwrap() = None;
        m.save().unwrap();
        assert_eq!(packs_in(&store), 6);
        assert!(mem(&b, &store).restore().unwrap());
        assert_eq!(fs::read(b.join("five")).unwrap(), vec![55; PACK]);
        assert_eq!(fs::read(b.join("six")).unwrap(), vec![6; PACK]);
        let _ = fs::remove_dir_all(a);
        let _ = fs::remove_dir_all(b);
    }

    #[test]
    fn packs_saves_that_failed_left_behind_are_swept() {
        let (a, b, store) = (dir("a"), dir("b"), Fake::default());
        fs::write(a.join("notes"), b"one").unwrap();
        mem(&a, &store).save().unwrap();
        // Containers that died mid-save, before this one: their packs no manifest names.
        for n in ["pack-dead1", "pack-dead2", "pack-dead3"] {
            store.put(n, b"lost").unwrap();
        }
        let mut m = mem(&b, &store);
        assert!(m.restore().unwrap());
        // Nothing changed: nothing is written, and nothing swept.
        m.save().unwrap();
        assert_eq!(packs_in(&store), 4);
        fs::write(b.join("notes"), b"two").unwrap();
        m.save().unwrap();
        let left: Vec<String> = store.objects.lock().unwrap().keys().cloned().collect();
        assert_eq!(left.len(), 2, "{left:?}");
        assert!(left.contains(&MANIFEST.to_string()));
        // Swept once a container: later saves don't list the store.
        store.put("pack-dead4", b"lost").unwrap();
        fs::write(b.join("notes"), b"three").unwrap();
        m.save().unwrap();
        assert!(store.objects.lock().unwrap().contains_key("pack-dead4"));
        let _ = fs::remove_dir_all(a);
        let _ = fs::remove_dir_all(b);
    }

    #[test]
    fn a_memory_that_cant_be_read_is_an_error_never_a_new_agent() {
        let (a, store) = (dir("a"), Fake::default());
        fs::write(a.join("note"), b"kept").unwrap();
        mem(&a, &store).save().unwrap();
        let pack = store
            .objects
            .lock()
            .unwrap()
            .keys()
            .find(|k| k.starts_with("pack-"))
            .unwrap()
            .clone();
        store.objects.lock().unwrap().remove(&pack);
        assert!(mem(&a, &store).restore().unwrap_err().contains("missing"));
        store.put(MANIFEST, b"not a manifest").unwrap();
        assert!(mem(&a, &store).restore().is_err());
        assert!(under(&a, "../out").is_err() && under(&a, "/etc/x").is_err());
        let _ = fs::remove_dir_all(a);
    }

    /// git in `dir`, as a test's author, failing the test when it fails. Its output.
    fn git(dir: &Path, args: &[&str]) -> String {
        let o = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "init.defaultBranch=main",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            o.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&o.stderr)
        );
        String::from_utf8(o.stdout).unwrap()
    }

    /// An origin with two commits at `base/origin.git`, and a clone of it in `home/work` with work
    /// origin hasn't got: a commit, a staged file and an untracked one.
    fn clone_with_work(base: &Path, home: &Path) -> PathBuf {
        clone_with_work_at(base, home, &[])
    }

    fn clone_with_work_at(base: &Path, home: &Path, how: &[&str]) -> PathBuf {
        let seed = base.join("seed");
        fs::create_dir_all(&seed).unwrap();
        git(&seed, &["init", "-q"]);
        for n in ["one", "two"] {
            fs::write(seed.join(n), n).unwrap();
            git(&seed, &["add", n]);
            git(&seed, &["commit", "-qm", n]);
        }
        git(base, &["clone", "-q", "--bare", "seed", "origin.git"]);
        fs::create_dir_all(home).unwrap();
        let url = format!("file://{}/origin.git", base.display());
        let mut args = vec!["clone", "-q"];
        args.extend(how);
        args.extend([url.as_str(), "work"]);
        git(home, &args);
        let work = home.join("work");
        fs::write(work.join("mine"), "unpushed").unwrap();
        git(&work, &["add", "mine"]);
        git(&work, &["commit", "-qm", "mine"]);
        fs::write(work.join("staged"), "staged").unwrap();
        git(&work, &["add", "staged"]);
        fs::write(work.join("loose"), "untracked").unwrap();
        work
    }

    /// What githostd's git needs to reach these tests' origins, local paths, which it refuses in
    /// an agent's clone (`clones::PROTOCOLS`).
    fn local_origin() -> [(String, String); 1] {
        [("GIT_ALLOW_PROTOCOL".into(), "file".into())]
    }

    fn lean(root: &Path, base: &Path, store: &Fake) -> Memory {
        Memory::new(root, vec![], Box::new(store.clone()))
            .lean_clones(&format!("file://{}", base.display()))
    }

    #[test]
    fn a_clone_of_githosts_is_kept_without_what_githost_holds_and_comes_back_whole() {
        let base = dir("lean");
        let store = Fake::default();
        clone_with_work(&base, &base.join("home"));
        lean(&base.join("home"), &base, &store).save().unwrap();
        let raw = decompress(store.objects.lock().unwrap().get(MANIFEST).unwrap()).unwrap();
        let m: Manifest = serde_json::from_slice(&raw).unwrap();
        assert!(!m.entries.keys().any(|k| k.contains(".git/objects")));
        assert!(m.entries.contains_key("work/.git/githost-unpushed.pack"));

        let home = base.join("home2");
        let mut back = lean(&home, &base, &store);
        assert!(back.restore().unwrap());
        let g = home.join("work/.git");
        assert_eq!(back.waiting_clones(), vec![g.clone()]);
        assert!(
            crate::clones::wake(&g, &local_origin(), crate::clones::FETCH_LIMIT)
                .unwrap()
                .is_empty()
        );
        assert!(back.waiting_clones().is_empty());
        let work = home.join("work");
        assert_eq!(git(&work, &["log", "--format=%s"]), "mine\ntwo\none\n");
        assert_eq!(
            git(&work, &["status", "--porcelain"]),
            "A  staged\n?? loose\n"
        );
        assert_eq!(
            git(&work, &["rev-list", "--count", "origin/main..main"]),
            "1\n"
        );
        git(&work, &["fsck", "--no-progress"]);
        // Nothing changed since: the next save sends no pack of its own again.
        let s = back.save().unwrap();
        assert!(s.sent < 4096, "{s:?}");
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn a_shallow_clone_comes_back_shallow_with_what_origin_lacks_on_top() {
        let base = dir("lean-shallow");
        let store = Fake::default();
        let work = clone_with_work_at(
            &base,
            &base.join("home"),
            &["--depth", "1", "--no-single-branch"],
        );
        assert!(work.join(".git/shallow").is_file());
        lean(&base.join("home"), &base, &store).save().unwrap();
        let raw = decompress(store.objects.lock().unwrap().get(MANIFEST).unwrap()).unwrap();
        let m: Manifest = serde_json::from_slice(&raw).unwrap();
        assert!(!m.entries.keys().any(|k| k.contains(".git/objects")));
        assert!(m.entries.contains_key("work/.git/shallow"));

        let home = base.join("home2");
        let mut back = lean(&home, &base, &store);
        back.restore().unwrap();
        let g = home.join("work/.git");
        assert!(
            crate::clones::wake(&g, &local_origin(), crate::clones::FETCH_LIMIT)
                .unwrap()
                .is_empty()
        );
        let work = home.join("work");
        assert_eq!(git(&work, &["log", "--format=%s"]), "mine\ntwo\n");
        assert_eq!(
            git(&work, &["rev-parse", "--is-shallow-repository"]),
            "true\n"
        );
        // Fetched whole, never shallow (githost streams only that from its packs), and still as
        // shallow as it was: its own shallow file says where its history stops.
        let first = git(&base.join("origin.git"), &["rev-parse", "main~1"]);
        git(&work, &["cat-file", "-e", first.trim()]);
        assert_eq!(
            git(&work, &["status", "--porcelain"]),
            "A  staged\n?? loose\n"
        );
        git(&work, &["fsck", "--no-progress"]);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn a_commit_origin_purged_is_skipped_and_what_reached_it_is_said() {
        let base = dir("lean-lost");
        let store = Fake::default();
        let work = clone_with_work(&base, &base.join("home"));
        let mine = git(&work, &["rev-parse", "HEAD"]).trim().to_string();
        lean(&base.join("home"), &base, &store).save().unwrap();
        // Origin pushes its last commit, which the clone had seen there, over, and purges it.
        let origin = base.join("origin.git");
        let two = git(&origin, &["rev-parse", "main"]).trim().to_string();
        let one = git(&origin, &["rev-parse", "main~1"]).trim().to_string();
        git(&origin, &["update-ref", "refs/heads/main", &one]);
        git(&origin, &["reflog", "expire", "--expire=now", "--all"]);
        git(&origin, &["gc", "-q", "--prune=now"]);

        let home = base.join("home2");
        let mut back = lean(&home, &base, &store);
        back.restore().unwrap();
        let g = home.join("work/.git");
        let said = crate::clones::wake(&g, &local_origin(), crate::clones::FETCH_LIMIT).unwrap();
        assert!(back.waiting_clones().is_empty());
        let note = crate::clones::lost(&g, &said);
        assert!(note.contains(&two) && note.contains(&mine), "{note}");
        assert!(
            note.contains("origin/main is now where origin's main is"),
            "{note}"
        );
        assert!(
            note.contains("refs/heads/main reached history that's gone"),
            "{note}"
        );
        // origin/main is where origin's is; main is off, kept by name and tip; its commit is here.
        let work = home.join("work");
        assert_eq!(git(&work, &["rev-parse", "origin/main"]).trim(), one);
        assert_eq!(
            fs::read_to_string(g.join(crate::clones::LOST)).unwrap(),
            format!("refs/heads/main {mine}\n")
        );
        git(&work, &["cat-file", "-e", &mine]);
        // Every ref's history is whole (fsck also says HEAD's branch is unborn, which it is).
        git(&work, &["rev-list", "--objects", "--all", "--quiet"]);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn a_readable_clone_made_whole_since_wakes_without_fetching_again() {
        let base = dir("lean-whole-since");
        let store = Fake::default();
        clone_with_work(&base, &base.join("home"));
        lean(&base.join("home"), &base, &store).save().unwrap();
        let home = base.join("home2");
        let mut back = lean(&home, &base, &store);
        back.restore().unwrap();
        let g = home.join("work/.git");
        let url = format!("file://{}/origin.git", base.display());
        let set_url = |to: &str| {
            let c = fs::read_to_string(g.join("config")).unwrap();
            let from = if to == url {
                "ext::sleep 60"
            } else {
                url.as_str()
            };
            fs::write(g.join("config"), c.replace(from, to)).unwrap();
        };
        let env = [("GIT_ALLOW_PROTOCOL", "ext:file")].map(|(k, v)| (k.to_string(), v.to_string()));
        set_url("ext::sleep 60");
        crate::clones::wake(&g, &env, Duration::from_secs(1)).unwrap_err();
        assert_eq!(back.waiting_clones(), vec![g.clone()]);
        // The agent fetches, as the wake told it it may: the clone is whole again.
        set_url(&url);
        let work = home.join("work");
        git(&work, &["fetch", "-q", "origin"]);
        git(&work, &["rev-list", "--objects", "--all", "--quiet"]);
        // The next wake fetches nothing (an origin that never answers would make it fail), and the
        // clone stops waiting: before, every wake fetched its whole history again.
        set_url("ext::sleep 60");
        let began = std::time::Instant::now();
        assert!(
            crate::clones::wake(&g, &env, Duration::from_secs(1))
                .unwrap()
                .is_empty()
        );
        assert!(began.elapsed() < Duration::from_secs(5));
        assert!(back.waiting_clones().is_empty());
        assert_eq!(git(&work, &["log", "--format=%s"]), "mine\ntwo\none\n");
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn a_fetch_that_takes_too_long_leaves_a_readable_clone_woken_again_later() {
        let base = dir("lean-slow");
        let store = Fake::default();
        clone_with_work(&base, &base.join("home"));
        lean(&base.join("home"), &base, &store).save().unwrap();
        let home = base.join("home2");
        let mut back = lean(&home, &base, &store);
        back.restore().unwrap();
        let g = home.join("work/.git");
        // An origin that never answers.
        let mut config = fs::read_to_string(g.join("config")).unwrap();
        config = config.replace(
            &format!("file://{}/origin.git", base.display()),
            "ext::sleep 60",
        );
        fs::write(g.join("config"), config).unwrap();
        let env = [("GIT_ALLOW_PROTOCOL", "ext:file")].map(|(k, v)| (k.to_string(), v.to_string()));
        let began = std::time::Instant::now();
        let e = crate::clones::wake(&g, &env, Duration::from_secs(1)).unwrap_err();
        assert!(
            began.elapsed() < Duration::from_secs(10),
            "{:?}",
            began.elapsed()
        );
        assert!(
            e.contains("not within 1 s") && e.contains("git fetch didn't finish"),
            "{e}"
        );
        assert_eq!(back.waiting_clones(), vec![g.clone()]);
        // Left a repository git can read, what origin lacked in it, marked to be tried again.
        let work = home.join("work");
        let mine = git(&base.join("home/work"), &["rev-parse", "HEAD"]);
        git(&work, &["cat-file", "-e", mine.trim()]);
        assert!(g.join(crate::clones::AGAIN).is_file());
        // Its remote-tracking refs at history it doesn't have are taken off and said, so the
        // agent's own `git fetch` works (a kept one failed every fetch with `bad object`).
        assert!(e.contains("refs/remotes/origin/main"), "{e}");
        assert!(
            fs::read_to_string(g.join(crate::clones::DROPPED))
                .unwrap()
                .starts_with("refs/remotes/origin/main ")
        );
        assert_eq!(git(&work, &["for-each-ref", "refs/remotes/"]), "");
        // Saved whole while it's so (what the agent commits there is in its objects), and woken
        // again from that save once origin answers.
        back.save().unwrap();
        let raw = decompress(store.objects.lock().unwrap().get(MANIFEST).unwrap()).unwrap();
        let m: Manifest = serde_json::from_slice(&raw).unwrap();
        assert!(
            m.entries
                .keys()
                .any(|k| k.starts_with("work/.git/objects/"))
        );
        let home = base.join("home3");
        let mut again = lean(&home, &base, &store);
        again.restore().unwrap();
        let g = home.join("work/.git");
        assert_eq!(again.waiting_clones(), vec![g.clone()]);
        let config = fs::read_to_string(g.join("config")).unwrap().replace(
            "ext::sleep 60",
            &format!("file://{}/origin.git", base.display()),
        );
        fs::write(g.join("config"), config).unwrap();
        assert!(
            crate::clones::wake(&g, &local_origin(), crate::clones::FETCH_LIMIT)
                .unwrap()
                .is_empty()
        );
        assert!(again.waiting_clones().is_empty() && !g.join(crate::clones::AGAIN).exists());
        let work = home.join("work");
        assert_eq!(git(&work, &["log", "--format=%s"]), "mine\ntwo\none\n");
        // And put back where origin's branch is, once the wake finishes.
        assert!(!g.join(crate::clones::DROPPED).exists());
        assert_eq!(
            git(&work, &["rev-parse", "origin/main"]),
            git(&base.join("origin.git"), &["rev-parse", "main"])
        );
        assert_eq!(
            git(&work, &["status", "--porcelain"]),
            "A  staged\n?? loose\n"
        );
        git(&work, &["rev-list", "--objects", "--all", "--quiet"]);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn a_clone_of_somewhere_else_is_kept_whole() {
        let base = dir("whole");
        let store = Fake::default();
        clone_with_work(&base, &base.join("home"));
        Memory::new(&base.join("home"), vec![], Box::new(store.clone()))
            .lean_clones("https://githost.example")
            .save()
            .unwrap();
        let raw = decompress(store.objects.lock().unwrap().get(MANIFEST).unwrap()).unwrap();
        let m: Manifest = serde_json::from_slice(&raw).unwrap();
        assert!(
            m.entries
                .keys()
                .any(|k| k.starts_with("work/.git/objects/"))
        );
        assert!(!m.entries.contains_key("work/.git/githost-unpushed.pack"));
        let _ = fs::remove_dir_all(base);
    }
}
