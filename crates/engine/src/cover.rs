//! A clone's cover (program design/clone-cover.md, design/cover-base.md): a pack built as a job and
//! stored at `key` in R2, so every full clone the live packs can't stream as they are streams stored
//! bytes instead of having the engine build a pack per clone. A clone streams two:
//!
//! - a **base**, everything the default branch reached when it was built (`index`: its pack index is
//!   stored beside it, `<repo>/cover-<name>.idx`, for the rests built on it), which no other ref's
//!   moving touches;
//! - a **rest**, what the advertised refs reach beyond the base's tip (`haves`), leaving out whatever
//!   the base holds (`exclude`, by the base's index), so the two streamed back to back are one pack
//!   with no object twice: `git index-pack --strict` refuses a duplicate. A rest of no base is a
//!   whole cover, everything the refs reach.
//!
//! Neither is thin: a delta whose base isn't written is written whole (write_counts), so concat can
//! join them as they are. The pack is written into an `Upload` as it is made: the disk holds nothing
//! beyond the live packs and, for a base, its index; memory holds the count, one part (UPLOAD_PART),
//! and for a base each entry's index line.

use std::io::Write;

use gix::ObjectId;
use serde::Deserialize;

use crate::{
    Cfg, FetchSpec, Indexed, Res, Upload, ensure_packs, filter, odb, ranged, unique_id, upload,
    valid_cover_key, write_idx, write_pack_with,
};

#[derive(Deserialize)]
struct CoverReq {
    packs: Vec<String>,
    /// The advertised refs' oids: what the cover is of.
    roots: Vec<String>,
    /// Where it is stored: `<repo>/cover-<name>.pack`.
    key: String,
    /// A rest's: its base's tip, whose history the base holds.
    #[serde(default)]
    haves: Vec<String>,
    /// A base's: its index is stored beside it.
    #[serde(default)]
    index: bool,
    /// A rest's: its base's key, whose index lists what isn't written again.
    #[serde(default)]
    exclude: Option<String>,
    /// A whole cover built as a flight (program cover-flight.md): written in parts at
    /// `<prefix>/<n>` as it's made, so the clones waiting for it follow it then; `key` is unused.
    #[serde(default)]
    flight: Option<CoverFlight>,
}

/// Where a cover built as a flight goes, as RepoDomain planned it at the ask, and so where the clones
/// waiting for it were told to follow: `prefix` (`<repo>/cover-<ms>-<uuid>`), its parts 1.. `size`
/// bytes. Its flight's hash is sha256 of `<prefix>\nr2`, the key flight::begin gives an R2 flight.
#[derive(Deserialize)]
struct CoverFlight {
    prefix: String,
    size: u64,
    /// The packs' objects and bytes as RepoDomain counted them (EngineDomain sends the job's): the
    /// flight is admitted by them before its fill, when the disk can't say yet. 0: unknown.
    #[serde(default)]
    objects: u64,
    #[serde(default)]
    bytes: u64,
    /// Some: re-headed from these stored packs (rehead.rs), oldest first, rather than counted and
    /// built. RepoDomain names them when every visible pack is clean (cover-ops.ts `reheadDeclined`).
    #[serde(default)]
    sources: Vec<CoverSource>,
}

/// A pack a cover is re-headed from: its key, and its length as listed.
#[derive(Deserialize)]
struct CoverSource {
    key: String,
    bytes: u64,
}

/// Whether `prefix` names a cover's parts of `repo`: `<repo>/cover-<name>`, the name URL- and
/// path-safe, as RepoDomain makes them.
fn valid_cover_prefix(prefix: &str, repo: &str) -> bool {
    prefix
        .strip_prefix(repo)
        .and_then(|p| p.strip_prefix("/cover-"))
        .is_some_and(|n| {
            !n.is_empty() && n.len() <= 80 && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

/// What a flight's build passed on: its bytes, and the first PART0 + 1 of them, so a cover small
/// enough that the flight kept it inline is still stored, as its one part.
struct Tee<'a> {
    inner: &'a mut dyn Write,
    head: Vec<u8>,
    total: u64,
}

impl Write for Tee<'_> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(b)?;
        let keep = usize::try_from(crate::flight::PART0).unwrap_or(usize::MAX) + 1;
        if self.head.len() < keep {
            let take = n.min(keep - self.head.len());
            self.head.extend_from_slice(&b[..take]);
        }
        self.total += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// How many parts a flight stores of a pack of `total` bytes, `size` its plan's (flight.rs
/// store_parts: each part `part_len`, the last of PARTS_MAX taking the rest).
fn parts_of(size: u64, total: u64) -> u32 {
    use crate::flight::{PARTS_MAX, part_len};
    let (mut n, mut at) = (0u32, 0u64);
    while at < total {
        at = at.saturating_add(if n + 1 == PARTS_MAX { u64::MAX } else { part_len(size, n) });
        n += 1;
    }
    n
}

/// What a writer passed on, and the pack header's object count once 12 bytes have gone by.
struct Counted<W: Write> {
    inner: W,
    head: Vec<u8>,
}

impl<W: Write> Write for Counted<W> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(b)?;
        if self.head.len() < 12 {
            let take = n.min(12 - self.head.len());
            self.head.extend_from_slice(&b[..take]);
        }
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl<W: Write> Counted<W> {
    /// The count the pack's header says: bytes 8..12, big-endian.
    fn objects(&self) -> Res<u32> {
        match self.head.get(..12) {
            Some(h) if &h[..4] == b"PACK" => Ok(u32::from_be_bytes([h[8], h[9], h[10], h[11]])),
            _ => Err("the cover's pack has no header".into()),
        }
    }
}

fn oids(hex: &[String], what: &str) -> Res<Vec<ObjectId>> {
    let mut ids = Vec::with_capacity(hex.len());
    for id in hex {
        ids.push(
            ObjectId::from_hex(id.as_bytes()).map_err(|_| format!("{what} isn't an object id"))?,
        );
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}

/// The spec of a cover: `wants` less what `haves` reach, as a fetch's.
fn spec_of(wants: Vec<ObjectId>, haves: Vec<ObjectId>) -> FetchSpec {
    FetchSpec {
        wants,
        common: haves,
        client_shallow: std::collections::HashSet::new(),
        deepen: None,
        filter: filter::Filter::default(),
        tags: Vec::new(),
    }
}

/// The `cover` job: the pack of what `roots` reach beyond `haves`, less what `exclude`'s index lists,
/// stored at `key`, with its index beside it when `index`. → `{key, objects, bytes, ms}`, `ms`
/// its time filling packs, waiting for the gate and building.
pub(crate) fn cover(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: CoverReq = serde_json::from_slice(body)?;
    if let Some(fl) = &r.flight {
        // A failure before its flight is known is said to whoever waits to follow it (main.rs
        // awaited_flight), at once rather than when their wait runs out: they fall back.
        let out = flown(cfg, repo, &r, fl);
        if let Err(e) = &out {
            let hash = crate::flight::sha256_hex(&format!("{}\nr2", fl.prefix));
            if crate::flight::find(repo, &hash).is_none() {
                crate::flight::note_unflown(repo, &hash, &e.to_string());
            }
        }
        return out;
    }
    if !valid_cover_key(&r.key, repo) {
        return Err(format!("{} isn't a cover's key", r.key).into());
    }
    if let Some(base) = &r.exclude
        && (!valid_cover_key(base, repo) || r.index)
    {
        return Err(format!("{base} isn't a base this cover can be built on").into());
    }
    let wants = oids(&r.roots, "a root")?;
    if wants.is_empty() {
        return Err("a cover of nothing".into());
    }
    let haves = oids(&r.haves, "a have")?;
    let t = std::time::Instant::now();
    let _using = ensure_packs(cfg, repo, &r.packs)?;
    crate::verify_filled(cfg, repo, &r.packs)?;
    let db = odb(cfg, repo)?;
    // The base's index, fetched once and kept as receives keep theirs (ranged.rs).
    let base = match &r.exclude {
        Some(b) => {
            Some(ranged::index(cfg, repo, b)?.ok_or_else(|| format!("the base {b} has no index"))?)
        }
        None => None,
    };
    let held = |id: &ObjectId| base.as_ref().is_some_and(|idx| idx.lookup(id).is_some());
    // The gate (flight.rs), once the fill has given its permit back: a cover is a whole clone's
    // pack, weighed as one. A job, so it waits as long as it takes.
    let filled = t.elapsed();
    let _permit = crate::flight::builds().admit_job(crate::flight::build_weight(crate::flight::objects_in(
        &crate::objects_dir(cfg, repo).join("pack"),
    )))?;
    let admitted = t.elapsed();
    let up = Upload::new(
        cfg,
        &format!("{}/internal/packs/{}", cfg.gateway, r.key),
        &r.key,
    );
    let mut out = Counted {
        inner: std::io::BufWriter::with_capacity(1 << 16, up),
        head: Vec::new(),
    };
    // Every cover stores its index beside it, a base's and a rest's: whatever is ever named in a
    // grant has one in R2, so no engine indexes it from scratch (engine-reads.md I1).
    let mut entries: Vec<Indexed> = Vec::new();
    let mut built = crate::Built::default();
    let skip: Option<&dyn Fn(&ObjectId) -> bool> = if base.is_some() { Some(&held) } else { None };
    let checksum = write_pack_with(
        &db,
        &spec_of(wants.clone(), haves),
        None,
        skip,
        Some(&mut entries),
        &mut out,
        &mut built,
    )?;
    out.flush()?;
    let objects = out.objects()?;
    let up = out.inner.into_inner().map_err(|e| e.error().to_string())?;
    let bytes = up.finish()?;
    store_index(cfg, &r.key, &mut entries, &checksum)?;
    eprintln!(
        "cover {repo}: {objects} objects, {bytes} bytes from {} roots{}{} in {:?}",
        wants.len(),
        if r.index { ", a base" } else { "" },
        r.exclude
            .as_deref()
            .map(|b| format!(", beyond {b}"))
            .unwrap_or_default(),
        t.elapsed()
    );
    // Its timings, in the report: the engine's stderr isn't kept, so the repository logs them.
    let ms = |d: std::time::Duration| u64::try_from(d.as_millis()).unwrap_or(u64::MAX);
    Ok(serde_json::json!({
        "key": r.key, "objects": objects, "bytes": bytes,
        "ms": {"fill": ms(filled), "wait": ms(admitted - filled), "build": ms(t.elapsed() - admitted)},
    }))
}

/// A whole cover built as a flight: led under its prefix's flight, its parts stored as it's written
/// (flight.rs `fly`, through the gateway at `/internal/packs/<prefix>/<n>`), so a clone waiting for
/// it reads the parts stored and asks the engine for the rest. The gate's permit as any cover's,
/// waited for as a job's. → `{key: prefix, parted: {prefix, parts, total}, objects, bytes, ms}`.
///
/// No index is stored: a whole cover is never a base (a rest is never built on it) and only concat
/// reads it, in the Worker.
fn flown(cfg: &Cfg, repo: &str, r: &CoverReq, fl: &CoverFlight) -> Res<serde_json::Value> {
    use crate::flight::{self, Start};
    if !valid_cover_prefix(&fl.prefix, repo) {
        return Err(format!("{} isn't a cover's prefix", fl.prefix).into());
    }
    if r.exclude.is_some() || r.index || !r.haves.is_empty() {
        return Err("only a whole cover is built as a flight".into());
    }
    // Any size past 0: a part past one request's body goes up as a multipart object (flight.rs PIECE).
    if fl.size == 0 {
        return Err("a cover's parts are at least a byte".into());
    }
    let wants = oids(&r.roots, "a root")?;
    if wants.is_empty() {
        return Err("a cover of nothing".into());
    }
    if !fl.sources.is_empty() {
        return reheaded(cfg, repo, r, fl);
    }
    let t = std::time::Instant::now();
    // Begun before the fill, so the clones told to follow it hear the flight (and its keepalives)
    // while a cold engine fills, rather than give up on a flight not yet known and build their own
    // (cover-flight.md, the cold first wave). Weighed by RepoDomain's count, or the disk's if larger.
    let pack_dir = crate::objects_dir(cfg, repo).join("pack");
    // The disk it needs counts the fill not yet on disk as well as the flight's own file: begin's
    // check runs before the fill now (rev-eng). Room made for both first; short of it, the job fails
    // before its flight (unflown), and its followers fall back at once rather than meet a full disk.
    let on_disk = flight::pack_bytes(&pack_dir);
    let missing = fl.bytes.saturating_sub(on_disk);
    let bytes = fl.bytes.max(on_disk);
    crate::evict::make_room_to(cfg, repo, Some(flight::room_for(bytes) + missing));
    // The fill is the flight's prepare (flight.rs begin_after): run once the flight is registered,
    // so followers find it and hear its keepalives, and before the build's permit is taken, since
    // a fill takes index permits of its own and holding one through it could deadlock (eng-flight).
    let mut using = None;
    let mut filled = std::time::Duration::ZERO;
    let start = flight::begin_after(flight::Plan {
        repo: repo.to_owned(),
        key: Some(fl.prefix.clone()),
        r2: true,
        weight: flight::build_weight(fl.objects.max(flight::objects_in(&pack_dir))),
        bytes: bytes + missing,
        // The clone it builds for, admitted as one: a job's longer cap would hold every clone of
        // every repository behind it at the front of the builds queue (rev-eng). Busy fails it, and
        // its followers fall back to the engine.
        cap: flight::WAIT_CAP,
        fetch: false,
    }, || {
        using = Some(ensure_packs(cfg, repo, &r.packs)?);
        crate::verify_filled(cfg, repo, &r.packs)?;
        filled = t.elapsed();
        Ok(())
    })?;
    let _using = using;
    let admitted = t.elapsed();
    match &start {
        Start::Lead(..) => {}
        Start::Follow(_) => {
            start.fly(&crate::GatewayParts(cfg, Some(&fl.prefix)), fl.size, |_| Ok(()))?;
            return Err(format!("{} is being built already", fl.prefix).into());
        }
        Start::Alone(_, why) => return Err(format!("the cover's flight couldn't start ({why})").into()),
    }
    let mut built = crate::Built::default();
    let mut made: Option<(ObjectId, Vec<u8>, u64)> = None;
    let spec = spec_of(wants.clone(), Vec::new());
    let db = odb(cfg, repo)?;
    start.fly(&crate::GatewayParts(cfg, Some(&fl.prefix)), fl.size, |w| {
        let mut tee = Tee { inner: w, head: Vec::new(), total: 0 };
        let checksum = write_pack_with(&db, &spec, None, None, None, &mut tee, &mut built)?;
        made = Some((checksum, tee.head, tee.total));
        Ok(())
    })?;
    let (checksum, head, total) = made.ok_or("the cover's build didn't run")?;
    let objects = match head.get(..12) {
        Some(h) if &h[..4] == b"PACK" => u32::from_be_bytes([h[8], h[9], h[10], h[11]]),
        _ => return Err("the cover's pack has no header".into()),
    };
    let parts = if total <= flight::PART0 {
        // The flight kept it inline, storing nothing: stored here, as its one part.
        store_part(cfg, &fl.prefix, &head, total, &checksum)?;
        1
    } else {
        parts_of(fl.size, total)
    };
    eprintln!("cover {repo}: {objects} objects, {total} bytes in {parts} parts at {}, from {} roots in {:?}", fl.prefix, wants.len(), t.elapsed());
    let ms = |d: std::time::Duration| u64::try_from(d.as_millis()).unwrap_or(u64::MAX);
    Ok(serde_json::json!({
        "key": fl.prefix, "parted": {"prefix": fl.prefix, "parts": parts, "total": total},
        "objects": objects, "bytes": total,
        "ms": {"fill": ms(filled), "wait": ms(admitted.saturating_sub(filled)), "build": ms(t.elapsed() - admitted)},
    }))
}

/// A whole cover re-headed from the stored packs (rehead.rs) as a flight: nothing filled, counted or
/// built, so its first part goes out once the packs' indexes are read and merged. Weighed at the
/// largest pack's table and what it reads ahead. → as [`flown`].
fn reheaded(cfg: &Cfg, repo: &str, r: &CoverReq, fl: &CoverFlight) -> Res<serde_json::Value> {
    use crate::flight::{self, Start};
    let granted: std::collections::HashSet<&str> = r.packs.iter().map(String::as_str).collect();
    let mut seen = std::collections::HashSet::new();
    for s in &fl.sources {
        let k = s.key.as_str();
        // Only what the job's grant lends, each once; never a key a rewrite replaced, which holds
        // what it dropped (reclaim.rs `forget`).
        if !granted.contains(k) || !seen.insert(k) || !crate::valid_key(k, repo) || crate::reclaim::tombstone(cfg, repo, k).exists() {
            return Err(format!("{k} isn't a pack a cover can be re-headed from").into());
        }
    }
    let t = std::time::Instant::now();
    let keys: Vec<&str> = fl.sources.iter().map(|s| s.key.as_str()).collect();
    let mut idxs = Vec::with_capacity(keys.len());
    for (k, i) in keys.iter().zip(ranged::each(&keys, crate::rehead::AT_ONCE, |k| ranged::index(cfg, repo, k))) {
        idxs.push(i?.ok_or_else(|| format!("{k} has no index stored"))?);
    }
    // Merged before it's admitted, so its weight counts the shared ids' map (rev-eng). A follower
    // reads every index too, only to follow: cheap once they're cached, as they are after one.
    let sources: Vec<crate::rehead::Source<'_>> = fl
        .sources
        .iter()
        .zip(&idxs)
        .map(|(s, idx)| crate::rehead::Source { key: &s.key, len: s.bytes, idx })
        .collect();
    let merged = crate::rehead::merge(&sources)?;
    let indexed = t.elapsed();
    let largest = idxs.iter().map(gix_pack::index::File::num_objects).max().unwrap_or(0);
    let start = flight::begin(flight::Plan {
        repo: repo.to_owned(),
        key: Some(fl.prefix.clone()),
        r2: true,
        weight: crate::rehead::table_bytes(largest) + crate::rehead::placed_bytes(merged.shared) + crate::rehead::READ_AHEAD,
        bytes: crate::rehead::bytes_bound(fl.sources.iter().map(|s| s.bytes).sum(), &merged),
        cap: flight::WAIT_CAP,
        fetch: false,
    })
    .map_err(|b| b.to_string())?;
    let admitted = t.elapsed();
    match &start {
        Start::Lead(..) => {}
        Start::Follow(_) => {
            start.fly(&crate::GatewayParts(cfg, Some(&fl.prefix)), fl.size, |_| Ok(()))?;
            return Err(format!("{} is being built already", fl.prefix).into());
        }
        Start::Alone(_, why) => return Err(format!("the cover's flight couldn't start ({why})").into()),
    }
    let mut made: Option<(ObjectId, u32, Vec<u8>, u64)> = None;
    start.fly(&crate::GatewayParts(cfg, Some(&fl.prefix)), fl.size, |w| {
        let mut tee = Tee { inner: w, head: Vec::new(), total: 0 };
        let (checksum, objects) = crate::rehead::write(&sources, &merged, &ranged::Gateway(cfg), &mut tee)?;
        made = Some((checksum, objects, tee.head, tee.total));
        Ok(())
    })?;
    let (checksum, objects, head, total) = made.ok_or("the cover's re-head didn't run")?;
    let parts = if total <= flight::PART0 {
        store_part(cfg, &fl.prefix, &head, total, &checksum)?;
        1
    } else {
        parts_of(fl.size, total)
    };
    eprintln!("cover {repo}: re-headed {objects} objects, {total} bytes from {} packs in {parts} parts at {} in {:?}", keys.len(), fl.prefix, t.elapsed());
    let ms = |d: std::time::Duration| u64::try_from(d.as_millis()).unwrap_or(u64::MAX);
    // `fill` is the indexes' read: a re-head fills nothing else.
    Ok(serde_json::json!({
        "key": fl.prefix, "parted": {"prefix": fl.prefix, "parts": parts, "total": total},
        "objects": objects, "bytes": total, "reheaded": true,
        "ms": {"fill": ms(indexed), "wait": ms(admitted - indexed), "build": ms(t.elapsed() - admitted)},
    }))
}

/// A small cover's one part, `<prefix>/0`, with the pack's total and trailer as a flight's last
/// part carries them.
fn store_part(cfg: &Cfg, prefix: &str, bytes: &[u8], total: u64, checksum: &ObjectId) -> Res<()> {
    crate::gateway_http()
        .put(format!("{}/internal/packs/{prefix}/0", cfg.gateway))
        .header("x-githost-egress", &cfg.egress)
        .header("x-githost-flight-total", &total.to_string())
        .header("x-githost-flight-trailer", &checksum.to_string())
        .send(bytes)?;
    Ok(())
}

/// A cover's index, stored beside it at `<repo>/cover-<name>.idx`: required, since a rest can't be
/// built on a base without one, and an engine that reads either never indexes it itself.
fn store_index(cfg: &Cfg, key: &str, entries: &mut [Indexed], checksum: &ObjectId) -> Res<()> {
    let idx_key = format!(
        "{}.idx",
        key.strip_suffix(".pack")
            .ok_or("a cover's key ends .pack")?
    );
    let dir = cfg.data.join("tmp");
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("cover-{}.idx", unique_id()));
    let stored = (|| -> Res<()> {
        let mut f = std::io::BufWriter::new(std::fs::File::create(&path)?);
        write_idx(&mut f, entries, checksum)?;
        drop(f);
        upload(cfg, &idx_key, &path)
    })();
    let _ = std::fs::remove_file(&path);
    stored
}

#[cfg(test)]
mod tests {
    use super::{Counted, spec_of};
    use crate::reclaim::tests::git;
    use crate::{Indexed, odb_at, write_idx, write_pack_with};
    use gix::ObjectId;
    use std::io::Write;
    use std::path::Path;

    fn id(hex: &str) -> ObjectId {
        ObjectId::from_hex(hex.as_bytes()).unwrap()
    }

    /// Packs back to back as concat joins them: one header counting all, their entries, one trailer.
    fn joined(packs: &[&[u8]]) -> Vec<u8> {
        let count: u32 = packs
            .iter()
            .map(|p| u32::from_be_bytes([p[8], p[9], p[10], p[11]]))
            .sum();
        let mut out = b"PACK".to_vec();
        out.extend_from_slice(&2u32.to_be_bytes());
        out.extend_from_slice(&count.to_be_bytes());
        for p in packs {
            out.extend_from_slice(&p[12..p.len() - 20]);
        }
        let mut sha = gix::hash::hasher(gix::hash::Kind::Sha1);
        sha.update(&out);
        out.extend_from_slice(sha.try_finalize().unwrap().as_slice());
        out
    }

    /// git's own strict index-pack of `pack` into a fresh repository at `dir`: whether it takes it.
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
        if out.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).into_owned())
        }
    }

    /// A base of main and a rest of a branch that moves one of main's files elsewhere: the rest's
    /// tree-by-path count names the moved blob again, and only the base's index keeps it out. The
    /// two joined are one pack git takes strictly, holding all that both tips reach.
    #[test]
    fn a_rest_beside_its_base_holds_nothing_twice_and_together_they_hold_everything() {
        let dir = std::env::temp_dir().join(format!("cover-rest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let src = dir.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare", "."], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let tree = |lines: &str| git(&src, &["mktree"], lines);
        let (x, readme) = (blob("moved about\n"), blob("hi\n"));
        let sub = tree(&format!("100644 blob {x}\tx\n"));
        let root_a = tree(&format!(
            "040000 tree {sub}\ta\n100644 blob {readme}\tREADME\n"
        ));
        let main = git(&src, &["commit-tree", &root_a, "-m", "main"], "");
        // The branch: x moved from a/ to b/, and a file of its own.
        let own = blob("the branch's own\n");
        let sub_b = tree(&format!("100644 blob {x}\tx\n100644 blob {own}\ty\n"));
        let root_b = tree(&format!(
            "040000 tree {sub_b}\tb\n100644 blob {readme}\tREADME\n"
        ));
        let branch = git(
            &src,
            &["commit-tree", &root_b, "-p", &main, "-m", "branch"],
            "",
        );
        let db = odb_at(&src.join("objects")).unwrap();

        let mut base = Vec::new();
        let mut entries: Vec<Indexed> = Vec::new();
        let sum = write_pack_with(
            &db,
            &spec_of(vec![id(&main)], vec![]),
            None,
            None,
            Some(&mut entries),
            &mut base,
            &mut crate::Built::default(),
        )
        .unwrap();
        let idx_path = dir.join("base.idx");
        write_idx(
            &mut std::fs::File::create(&idx_path).unwrap(),
            &mut entries,
            &sum,
        )
        .unwrap();
        let idx = gix_pack::index::File::at(&idx_path, gix::hash::Kind::Sha1).unwrap();
        assert_eq!(
            idx.num_objects(),
            5,
            "main's commit, 2 trees, x and the README"
        );

        let rest_of = |skip: Option<&dyn Fn(&ObjectId) -> bool>| {
            let mut rest = Vec::new();
            write_pack_with(
                &db,
                &spec_of(vec![id(&branch)], vec![id(&main)]),
                None,
                skip,
                None,
                &mut rest,
                &mut crate::Built::default(),
            )
            .unwrap();
            rest
        };
        let held = |o: &ObjectId| idx.lookup(o).is_some();
        let (unskipped, rest) = (rest_of(None), rest_of(Some(&held)));
        let count = |p: &[u8]| u32::from_be_bytes([p[8], p[9], p[10], p[11]]);
        assert_eq!(
            count(&unskipped),
            5,
            "the branch's commit, 2 trees, its own blob, and x again"
        );
        assert_eq!(count(&rest), 4, "x is the base's");
        let twice = index_pack_strict(&dir.join("twice"), &joined(&[&base, &unskipped]));
        assert!(
            twice.is_err_and(|e| e.contains("twice")),
            "without the index, x is in both"
        );

        let into = dir.join("clone");
        index_pack_strict(&into, &joined(&[&base, &rest])).unwrap();
        let all = git(&into, &["rev-list", "--objects", &main, &branch], "");
        assert_eq!(all.lines().count(), 5 + 4);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn counts_from_the_header_however_it_is_written() {
        let mut head = b"PACK".to_vec();
        head.extend_from_slice(&2u32.to_be_bytes());
        head.extend_from_slice(&70_000u32.to_be_bytes());
        let mut c = Counted {
            inner: Vec::new(),
            head: Vec::new(),
        };
        for b in head.chunks(5) {
            c.write_all(b).unwrap();
        }
        c.write_all(b"rest of the pack").unwrap();
        assert_eq!(c.objects().unwrap(), 70_000);
        assert_eq!(c.inner.len(), 12 + 16);
    }

    #[test]
    fn refuses_a_stream_that_isnt_a_pack() {
        let mut c = Counted {
            inner: Vec::new(),
            head: Vec::new(),
        };
        c.write_all(b"not a pack at all").unwrap();
        assert!(c.objects().is_err());
    }
}
