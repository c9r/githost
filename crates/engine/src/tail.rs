//! A clone's tail (program notebooks/cover-flight.md, "cover + tail"): what a clone's wants reach
//! beyond the cover it streams, built by the engine as a fetch with the cover's heads for haves,
//! and less every object the cover's own indexes list (a base's and its rest's).
//!
//! The cover streams from R2 and the tail is spliced after it under one header (EngineService's
//! concat), so the two must never hold an object twice: `git index-pack --strict` refuses a
//! duplicate, and a duplicated delta base breaks even a plain one. Reachability from the haves
//! can't promise that: a cover can hold what its heads don't reach any more, and a have the engine
//! can't walk (a deleted branch's tip, reclaimed) hides nothing. So it's the cover's membership that
//! leaves an object out, one index lookup per object counted, as a rest leaves out its base's.
//!
//! Not thin: a delta whose base is left out is written whole (write_counts), so the joined pack
//! names no base outside itself and needs no REF_DELTA reasoning. Small by construction (a push or
//! a few since the cover), and capped at [`MAX_TAIL_BYTES`], held in memory here and in the Worker
//! that splices it: past it the tail is refused, and the clone is built by the engine instead.

use std::io::Write;

use gix::ObjectId;
use serde::Deserialize;

use crate::{Cfg, FetchSpec, Res, View, filter, flight, ranged, valid_cover_key, write_pack_with};

/// Most bytes a tail may be: apps/engine/src/engine.ts `MAX_TAIL_BYTES`, which the Worker reads to.
pub(crate) const MAX_TAIL_BYTES: usize = 8 << 20;

/// Most gets a tail read by range makes (eng-flight's FETCH_GETS for a fetch with haves): a walk that
/// runs on (a have it can't find) fails there, never makes egress gets without end, and the clone is
/// built by the engine instead.
const MOST_GETS: usize = 1000;

/// Most covers a tail is built beyond: a base and its rest.
const MAX_EXCLUDE: usize = 2;

/// A refusal of a tail past [`MAX_TAIL_BYTES`]: the clone is built whole instead.
#[derive(Debug)]
pub(crate) struct TooLarge;

impl std::fmt::Display for TooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the tail is past {} MiB", MAX_TAIL_BYTES >> 20)
    }
}

impl std::error::Error for TooLarge {}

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
}

/// A writer that refuses past `max` bytes, and says so in `over`.
struct Capped {
    buf: Vec<u8>,
    max: usize,
    over: bool,
}

impl Write for Capped {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        if self.buf.len() + b.len() > self.max {
            self.over = true;
            return Err(std::io::Error::other(TooLarge));
        }
        self.buf.extend_from_slice(b);
        Ok(b.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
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

/// `POST /repos/<repo>/tail`: the tail's pack, whole (header, entries, trailer), or an error:
/// [`TooLarge`], or the gate's `Busy`.
pub(crate) fn tail(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<Vec<u8>> {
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
    // All in the cache: read from it. Else by range (ranged.rs), never filled: a cold engine's fill
    // is the whole repository (llvm's 2 GiB, 40 s), and the tail reads only what its walk touches,
    // the pushes since the cover and the commits down to its heads.
    let (out, how) = if r.packs.iter().all(|k| crate::cached(cfg, repo, k)) {
        let view = View::of(cfg, repo, &r.packs)?;
        (tail_pack(&view.odb()?, wants, haves, &held, &mut built)?, "from the cache".to_owned())
    } else {
        let gateway = ranged::Gateway(cfg);
        let store = ranged::Store::new(ranged::open(cfg, repo, &r.packs)?, &gateway, &cfg.fill.1).most_gets(MOST_GETS);
        let out = tail_pack(&&store, wants, haves, &held, &mut built);
        // A read that failed is never taken for an answer: the walk would hide less, or count less.
        if let Some(f) = store.failure() {
            return Err(format!("a read by range failed: {f}").into());
        }
        let (gets, bytes) = store.cost();
        (out?, format!("by range, {gets} gets of {bytes} bytes"))
    };
    eprintln!(
        "tail {repo}: {} objects, {} bytes beyond {} in {:?}, {how}: {built}",
        u32::from_be_bytes([out[8], out[9], out[10], out[11]]),
        out.len(),
        r.exclude.join(", "),
        t.elapsed()
    );
    Ok(out)
}

/// What `wants` reach beyond `haves`, less what `held` says the cover holds: a whole pack, at most
/// [`MAX_TAIL_BYTES`].
fn tail_pack(
    db: &impl crate::Odb,
    wants: Vec<ObjectId>,
    haves: Vec<ObjectId>,
    held: &dyn Fn(&ObjectId) -> bool,
    built: &mut crate::Built,
) -> Res<Vec<u8>> {
    let spec = FetchSpec {
        wants,
        common: haves,
        client_shallow: std::collections::HashSet::new(),
        deepen: None,
        filter: filter::Filter::default(),
        tags: Vec::new(),
    };
    let mut out = Capped { buf: Vec::new(), max: MAX_TAIL_BYTES, over: false };
    match write_pack_with(db, &spec, None, Some(held), None, &mut out, built) {
        Ok(_) => Ok(out.buf),
        Err(_) if out.over => Err(TooLarge.into()),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::{Capped, TooLarge, tail_pack};
    use crate::reclaim::tests::git;
    use crate::{Indexed, odb_at, write_idx, write_pack_with};
    use gix::ObjectId;
    use std::io::Write;
    use std::path::Path;

    fn id(hex: &str) -> ObjectId {
        ObjectId::from_hex(hex.as_bytes()).unwrap()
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
        let tail = tail_pack(&db, vec![id(&main3)], vec![id(&main2), id(missing)], &held, &mut crate::Built::default()).unwrap();
        assert_eq!(count(&tail), 3, "main 3's commit, its tree and its own file");
        let unskipped = tail_pack(&db, vec![id(&main3)], vec![id(&main2)], &|_| false, &mut crate::Built::default()).unwrap();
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
        let ranged = tail_pack(&&store, vec![id(&main3)], vec![id(&main2), id(missing)], &held, &mut crate::Built::default()).unwrap();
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

    #[test]
    fn a_tail_past_its_cap_is_refused_as_too_large() {
        let mut c = Capped { buf: Vec::new(), max: 10, over: false };
        c.write_all(b"0123456789").unwrap();
        let e = c.write_all(b"x").unwrap_err();
        assert!(c.over);
        assert!(e.into_inner().is_some_and(|i| i.downcast_ref::<TooLarge>().is_some()));
    }
}
