//! A clone's tail (program notebooks/cover-flight.md, "cover + tail"): what a clone's wants reach
//! beyond the cover it streams, built by the engine as a fetch with the cover's heads for haves,
//! and less every object the cover's own indexes list (a base's and its rest's).
//!
//! The tail and the cover, streamed from R2 after it, go under one header (EngineService's
//! concat), so the two must never hold an object twice: `git index-pack --strict` refuses a
//! duplicate, and a duplicated delta base breaks even a plain one. Reachability from the haves
//! can't promise that: a cover can hold what its heads don't reach any more, and a have the engine
//! can't walk (a deleted branch's tip, reclaimed) hides nothing. So it's the cover's membership that
//! leaves an object out, one index lookup per object counted, as a rest leaves out its base's.
//!
//! Not thin: a delta whose base is left out is written whole (write_counts), so the joined pack
//! names no base outside itself and needs no REF_DELTA reasoning. Written whole to a file before
//! its answer, so it fails before its first byte or not at all, and answered with its length:
//! EngineService streams it through after the cover, never holding it (no cap: a tail past one was
//! the engine's build of the whole repository, a 12.7 s first byte on 309 MiB, githost.ai r117).

use std::io::{Read, Seek, Write};
use std::sync::atomic::{AtomicU64, Ordering};

use gix::ObjectId;
use serde::Deserialize;

use crate::{Cfg, FetchSpec, Res, View, filter, flight, ranged, valid_cover_key, write_pack_with};

/// Most gets a tail read by range makes (eng-flight's FETCH_GETS for a fetch with haves): a walk that
/// runs on (a have it can't find) fails there, never makes egress gets without end, and the clone is
/// built by the engine instead.
const MOST_GETS: usize = 1000;

/// Most covers a tail is built beyond: a base and its rest.
const MAX_EXCLUDE: usize = 2;

/// Most bytes a tail is written to when its caller names fewer or none (engine.ts MAX_TAIL_BYTES).
/// A tail is a few pushes past its cover; one past this is a cover fallen far behind, and the
/// engine's build of the clone (its fallback) costs no more than writing it would, so it stops here.
const MAX_TAIL_BYTES: u64 = 256 << 20;

/// How long a tail may take to write: its caller gives up at 30 s (engine-client.ts
/// CONCAT_TAIL_ANSWER_MS) and builds the clone instead, so a tail still writing then is stopped,
/// never left to run beside that build. Checked as it writes, not while it counts.
const TAIL_DEADLINE: std::time::Duration = std::time::Duration::from_secs(25);

/// A tail refused as too large (past its caller's bound, or [`MAX_TAIL_BYTES`]) or too slow (past
/// [`TAIL_DEADLINE`]): the route answers 413, and the clone is built by the engine.
#[derive(Debug)]
pub(crate) struct TooLarge(String);

impl std::fmt::Display for TooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TooLarge {}

/// A writer that stops past `left` bytes or `until`, saying which in `over` (the pack writer's own
/// error is only an io::Error).
struct Bounded<W> {
    inner: W,
    left: u64,
    until: std::time::Instant,
    over: Option<String>,
}

impl<W: Write> Write for Bounded<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if buf.len() as u64 > self.left {
            self.over = Some("past its bound".to_owned());
        } else if std::time::Instant::now() > self.until {
            self.over = Some(format!("not written in {TAIL_DEADLINE:?}"));
        }
        if let Some(why) = &self.over {
            return Err(std::io::Error::other(format!("the tail is {why}")));
        }
        let n = self.inner.write(buf)?;
        self.left -= n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

#[derive(Deserialize)]
struct TailReq {
    /// The packs an ordinary fetch by this reader would read (RepoDomain's, never wider).
    packs: Vec<String>,
    /// The clone's wants.
    wants: Vec<String>,
    /// The cover's heads: what it was built of.
    #[serde(default)]
    haves: Vec<String>,
    /// The cover's keys, base first: each has its index stored beside it (cover.rs store_index).
    exclude: Vec<String>,
    /// Most bytes the tail may be (EngineService's room for it), within [`MAX_TAIL_BYTES`].
    #[serde(default)]
    most: Option<u64>,
}

fn oids(hex: &[String], what: &str) -> Res<Vec<ObjectId>> {
    let mut ids = Vec::with_capacity(hex.len());
    for id in hex {
        ids.push(ObjectId::from_hex(id.as_bytes()).map_err(|_| format!("{what} isn't an object id"))?);
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}

/// `POST /repos/<repo>/tail`: the tail's pack, whole (header, entries, trailer), in a file already
/// unlinked from the disk (it goes when the answer drops it), or an error: [`TooLarge`], the gate's
/// `Busy`, a read by range that failed.
pub(crate) fn tail(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<std::fs::File> {
    let r: TailReq = serde_json::from_slice(body)?;
    if r.exclude.is_empty() || r.exclude.len() > MAX_EXCLUDE {
        return Err(format!("a tail is built beyond 1 to {MAX_EXCLUDE} covers").into());
    }
    if let Some(k) = r.exclude.iter().find(|k| !valid_cover_key(k, repo)) {
        return Err(format!("{k} isn't a cover's key").into());
    }
    let wants = oids(&r.wants, "a want")?;
    if wants.is_empty() {
        return Err("a tail of nothing".into());
    }
    let haves = oids(&r.haves, "a have")?;
    let t = std::time::Instant::now();
    let covers = r
        .exclude
        .iter()
        .map(|k| ranged::index(cfg, repo, k)?.ok_or_else(|| format!("the cover {k} has no index").into()))
        .collect::<Res<Vec<gix_pack::index::File>>>()?;
    let held = |id: &ObjectId| covers.iter().any(|idx| idx.lookup(id).is_some());
    // A fetch with haves, in the fetches' lane at its fixed weight, topped up by its count.
    let _permit = flight::fetches().admit(flight::FETCH_WEIGHT, cfg.wait)?;
    let mut built = crate::Built { admitted: Some((flight::FETCH_WEIGHT, cfg.wait)), ..Default::default() };
    // Only the packs listed, either way: the view and the store hold nothing else this engine has.
    let tmp = cfg.data.join("tmp");
    std::fs::create_dir_all(&tmp)?;
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let path = tmp.join(format!("tail-{}-{}.pack", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    // Removed on every way out; the answer reads it through the handle opened below.
    let _cleanup = crate::RemoveOnDrop(path.clone());
    let most = r.most.unwrap_or(MAX_TAIL_BYTES).min(MAX_TAIL_BYTES);
    let mut file = Bounded {
        inner: std::io::BufWriter::new(std::fs::File::create(&path)?),
        left: most,
        until: t + TAIL_DEADLINE,
        over: None,
    };
    // All in the cache: read from it. Else by range (ranged.rs), never filled: a cold engine's fill
    // is the whole repository (llvm's 2 GiB, 40 s), and the tail reads only what its walk touches,
    // the pushes since the cover and the commits down to its heads.
    let how = {
        let how = if r.packs.iter().all(|k| crate::cached(cfg, repo, k)) {
            let view = View::of(cfg, repo, &r.packs)?;
            let out = tail_pack(&view.odb()?, wants, haves, &held, &mut file, &mut built);
            if let Some(why) = file.over.take() {
                return Err(Box::new(TooLarge(format!("the tail is {why} ({most} bytes) in {:?}", t.elapsed()))));
            }
            out?;
            "from the cache".to_owned()
        } else {
            let gateway = ranged::Gateway(cfg);
            let store = ranged::Store::new(ranged::open(cfg, repo, &r.packs)?, &gateway, &cfg.fill.1).most_gets(MOST_GETS);
            let out = tail_pack(&&store, wants, haves, &held, &mut file, &mut built);
            if let Some(why) = file.over.take() {
                return Err(Box::new(TooLarge(format!("the tail is {why} ({most} bytes) in {:?}", t.elapsed()))));
            }
            // A read that failed is never taken for an answer: the walk would hide less, or count less.
            if let Some(f) = store.failure() {
                return Err(format!("a read by range failed: {f}").into());
            }
            out?;
            let (gets, bytes) = store.cost();
            format!("by range, {gets} gets of {bytes} bytes")
        };
        file.flush()?;
        how
    };
    let mut out = std::fs::File::open(&path)?;
    let mut head = [0u8; 12];
    out.read_exact(&mut head)?;
    out.rewind()?;
    eprintln!(
        "tail {repo}: {} objects, {} bytes beyond {} in {:?}, {how}: {built}",
        u32::from_be_bytes([head[8], head[9], head[10], head[11]]),
        out.metadata()?.len(),
        r.exclude.join(", "),
        t.elapsed()
    );
    Ok(out)
}

/// What `wants` reach beyond `haves`, less what `held` says the cover holds: a whole pack, into `out`.
fn tail_pack(
    db: &impl crate::Odb,
    wants: Vec<ObjectId>,
    haves: Vec<ObjectId>,
    held: &dyn Fn(&ObjectId) -> bool,
    out: &mut dyn Write,
    built: &mut crate::Built,
) -> Res<()> {
    let spec = FetchSpec {
        wants,
        common: haves,
        client_shallow: std::collections::HashSet::new(),
        deepen: None,
        filter: filter::Filter::default(),
        tags: Vec::new(),
    };
    write_pack_with(db, &spec, None, Some(held), None, out, built)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::tail_pack;
    use crate::reclaim::tests::git;
    use crate::{Indexed, odb_at, write_idx, write_pack_with};
    use gix::ObjectId;
    use std::io::Write;
    use std::path::Path;

    fn id(hex: &str) -> ObjectId {
        ObjectId::from_hex(hex.as_bytes()).unwrap()
    }

    #[test]
    fn a_tail_stops_past_its_bound_or_its_deadline_and_says_which() {
        let now = std::time::Instant::now();
        let mut w = super::Bounded { inner: Vec::new(), left: 10, until: now + super::TAIL_DEADLINE, over: None };
        w.write_all(b"PACK\0\0\0\x02").unwrap();
        assert!(w.write_all(b"more than two").is_err());
        assert_eq!(w.over.as_deref(), Some("past its bound"));
        assert_eq!(w.inner.len(), 8);
        let mut late = super::Bounded { inner: Vec::new(), left: 1 << 20, until: now, over: None };
        std::thread::sleep(std::time::Duration::from_millis(2));
        assert!(late.write_all(b"PACK").is_err());
        assert!(late.over.as_deref().is_some_and(|w| w.starts_with("not written in")));
        assert!(late.inner.is_empty());
    }

    /// The tail's pack, written into memory.
    fn tail_of(db: &impl crate::Odb, wants: Vec<ObjectId>, haves: Vec<ObjectId>, held: &dyn Fn(&ObjectId) -> bool) -> Vec<u8> {
        let mut out = Vec::new();
        tail_pack(db, wants, haves, held, &mut out, &mut crate::Built::default()).unwrap();
        out
    }

    fn count(p: &[u8]) -> u32 {
        u32::from_be_bytes([p[8], p[9], p[10], p[11]])
    }

    /// Packs back to back as concat joins them: one header counting all, their entries, one trailer.
    fn joined(packs: &[&[u8]]) -> Vec<u8> {
        let mut out = b"PACK".to_vec();
        out.extend_from_slice(&2u32.to_be_bytes());
        out.extend_from_slice(&packs.iter().map(|p| count(p)).sum::<u32>().to_be_bytes());
        for p in packs {
            out.extend_from_slice(&p[12..p.len() - 20]);
        }
        let mut sha = gix::hash::hasher(gix::hash::Kind::Sha1);
        sha.update(&out);
        out.extend_from_slice(sha.try_finalize().unwrap().as_slice());
        out
    }

    fn index_pack_strict(dir: &Path, pack: &[u8]) -> Result<(), String> {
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

    /// A cover's pack of `wants` beyond `haves`, less `skip`'s, and its index at `idx_path`.
    fn cover(
        db: &gix::odb::Handle,
        wants: &[&str],
        haves: &[&str],
        skip: Option<&dyn Fn(&ObjectId) -> bool>,
        idx_path: &Path,
    ) -> (Vec<u8>, gix_pack::index::File) {
        let mut pack = Vec::new();
        let mut entries: Vec<Indexed> = Vec::new();
        let sum = write_pack_with(
            db,
            &super::FetchSpec {
                wants: wants.iter().map(|w| id(w)).collect(),
                common: haves.iter().map(|h| id(h)).collect(),
                client_shallow: Default::default(),
                deepen: None,
                filter: Default::default(),
                tags: Vec::new(),
            },
            None,
            skip,
            Some(&mut entries),
            &mut pack,
            &mut crate::Built::default(),
        )
        .unwrap();
        write_idx(&mut std::fs::File::create(idx_path).unwrap(), &mut entries, &sum).unwrap();
        (pack, gix_pack::index::File::at(idx_path, gix::hash::Kind::Sha1).unwrap())
    }

    /// A base of main's first tip, a rest of a branch, then main moves on to a commit that brings back
    /// a blob only the base holds and one only the rest holds, beyond haves the walk can't see past
    /// (a deleted branch's tip it can't find). The tail leaves both out by the covers' indexes alone,
    /// and base, rest and tail joined are one pack git takes strictly, holding all that main reaches.
    #[test]
    fn a_tail_holds_nothing_its_cover_holds_whatever_its_haves_reach() {
        let dir = std::env::temp_dir().join(format!("tail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let src = dir.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare", "."], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let tree = |lines: &str| git(&src, &["mktree"], lines);
        let commit = |t: &str, parents: &[&str], m: &str| {
            let mut args = vec!["commit-tree", t, "-m", m];
            for p in parents {
                args.extend(["-p", p]);
            }
            git(&src, &args, "")
        };
        // main: a file the base will hold, then removed.
        let (old, readme) = (blob("in the base only\n"), blob("hi\n"));
        let main1 = commit(&tree(&format!("100644 blob {old}\told\n100644 blob {readme}\tREADME\n")), &[], "main 1");
        let main2 = commit(&tree(&format!("100644 blob {readme}\tREADME\n")), &[&main1], "main 2");
        // A branch with a file of its own: the rest's.
        let own = blob("the branch's own\n");
        let branch = commit(&tree(&format!("100644 blob {own}\town\n100644 blob {readme}\tREADME\n")), &[&main2], "branch");
        let db = odb_at(&src.join("objects")).unwrap();

        let (base, base_idx) = cover(&db, &[&main2], &[], None, &dir.join("base.idx"));
        let in_base = |o: &ObjectId| base_idx.lookup(o).is_some();
        let (rest, rest_idx) = cover(&db, &[&branch], &[&main2], Some(&in_base), &dir.join("rest.idx"));
        assert!(base_idx.lookup(id(&old)).is_some(), "the base holds main 1's file");
        assert!(rest_idx.lookup(id(&own)).is_some(), "the rest holds the branch's file");

        // main 3 brings both back, and a file of its own. The branch is deleted: its tip isn't a have.
        let new = blob("main 3's own\n");
        let main3 = commit(
            &tree(&format!("100644 blob {old}\told\n100644 blob {own}\town\n100644 blob {new}\tnew\n100644 blob {readme}\tREADME\n")),
            &[&main2],
            "main 3",
        );
        let missing = "1234567890123456789012345678901234567890";
        let held = |o: &ObjectId| base_idx.lookup(o).is_some() || rest_idx.lookup(o).is_some();
        let tail = tail_of(&db, vec![id(&main3)], vec![id(&main2), id(missing)], &held);
        assert_eq!(count(&tail), 3, "main 3's commit, its tree and its own file");
        let unskipped = tail_of(&db, vec![id(&main3)], vec![id(&main2)], &|_| false);
        assert!(count(&unskipped) > 3, "by reachability alone, old and own come again");
        assert!(
            index_pack_strict(&dir.join("twice"), &joined(&[&base, &rest, &unskipped])).is_err(),
            "without the indexes, a blob is in two"
        );

        let into = dir.join("clone");
        index_pack_strict(&into, &joined(&[&base, &rest, &tail])).unwrap();
        let all = git(&into, &["rev-list", "--objects", &main3, &branch], "");
        assert_eq!(all.lines().count(), 4 + 3 + 3 + 2, "main 1, 2 and 3, and the branch");

        // Read by range, as a cold engine reads it: the same tail.
        git(&src, &["update-ref", "refs/heads/main", &main3], "");
        git(&src, &["update-ref", "refs/heads/branch", &branch], "");
        git(&src, &["repack", "-a", "-d", "-q"], "");
        let packs = std::fs::read_dir(src.join("objects/pack")).unwrap();
        let pack = packs.map(|e| e.unwrap().path()).find(|p| p.extension().is_some_and(|x| x == "pack")).unwrap();
        let idx = gix_pack::index::File::at(pack.with_extension("idx"), gix::hash::Kind::Sha1).unwrap();
        let ranges = FileRanges(pack);
        let cache = crate::ranged::Cache::default();
        let store = crate::ranged::Store::new(vec![crate::ranged::Pack::new("r/p.pack", idx, None)], &ranges, &cache);
        let ranged = tail_of(&&store, vec![id(&main3)], vec![id(&main2), id(missing)], &held);
        assert!(store.failure().is_none());
        assert!(store.cost().0 > 0, "read by range");
        // The same objects; a delta git's repack wrote may be copied as it is, so not the same bytes.
        assert_eq!(count(&ranged), count(&tail));
        let into = dir.join("by-range");
        index_pack_strict(&into, &joined(&[&base, &rest, &ranged])).unwrap();
        let all = git(&into, &["rev-list", "--objects", &main3, &branch], "");
        assert_eq!(all.lines().count(), 4 + 3 + 3 + 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A pack read by range from its file, as R2 would answer.
    struct FileRanges(std::path::PathBuf);

    impl crate::ranged::Ranges for FileRanges {
        fn read(&self, _key: &str, start: u64, end: u64) -> crate::Res<(Vec<u8>, u64)> {
            let all = std::fs::read(&self.0)?;
            let len = all.len() as u64;
            let (s, e) = (start.min(len) as usize, end.min(len) as usize);
            Ok((all[s..e].to_vec(), len))
        }
    }
}
