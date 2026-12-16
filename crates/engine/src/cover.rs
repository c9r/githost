//! A clone's cover (program design/clone-cover.md): one pack of everything the advertised refs reach,
//! built as a job and stored at `key` in R2, so every full clone the live packs can't stream as they
//! are streams it from stored bytes instead of having the engine build a pack per clone.
//!
//! The pack is written into an `Upload` as it is made: the disk holds nothing beyond the live packs,
//! and memory holds the count and one part (UPLOAD_PART), as a clone the engine serves does. No
//! index is stored: nothing reads a cover but repo's concat, which copies its entries as they are.

use std::io::Write;

use gix::ObjectId;
use serde::Deserialize;

use crate::{Cfg, Res, Upload, ensure_packs, odb, valid_cover_key, write_pack_between};

#[derive(Deserialize)]
struct CoverReq {
    packs: Vec<String>,
    /// The advertised refs' oids: what the cover is of.
    roots: Vec<String>,
    /// Where it is stored: `<repo>/cover-<name>.pack`.
    key: String,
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

/// The `cover` job: the pack of everything `roots` reach, stored at `key`. → `{key, objects, bytes}`.
pub(crate) fn cover(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: CoverReq = serde_json::from_slice(body)?;
    if !valid_cover_key(&r.key, repo) {
        return Err(format!("{} isn't a cover's key", r.key).into());
    }
    let mut wants = Vec::with_capacity(r.roots.len());
    for id in &r.roots {
        wants.push(ObjectId::from_hex(id.as_bytes()).map_err(|_| "a root isn't an object id")?);
    }
    wants.sort();
    wants.dedup();
    if wants.is_empty() {
        return Err("a cover of nothing".into());
    }
    let t = std::time::Instant::now();
    let _using = ensure_packs(cfg, repo, &r.packs)?;
    crate::verify_filled(cfg, repo, &r.packs)?;
    let db = odb(cfg, repo)?;
    // The gate (flight.rs), once the fill has given its permit back: a cover is a whole clone's
    // pack, weighed as one. A job, so it waits as long as it takes.
    let _permit = crate::flight::builds().admit(crate::flight::build_weight(crate::flight::objects_in(&crate::objects_dir(cfg, repo).join("pack"))), crate::flight::JOB_WAIT_CAP)?;
    let up = Upload::new(
        cfg,
        &format!("{}/internal/packs/{}", cfg.gateway, r.key),
        &r.key,
    );
    let mut out = Counted {
        inner: std::io::BufWriter::with_capacity(1 << 16, up),
        head: Vec::new(),
    };
    write_pack_between(&db, &wants, &[], &mut out)?;
    out.flush()?;
    let objects = out.objects()?;
    let up = out.inner.into_inner().map_err(|e| e.error().to_string())?;
    let bytes = up.finish()?;
    eprintln!(
        "cover {repo}: {objects} objects, {bytes} bytes from {} roots in {:?}",
        wants.len(),
        t.elapsed()
    );
    Ok(serde_json::json!({"key": r.key, "objects": objects, "bytes": bytes}))
}

#[cfg(test)]
mod tests {
    use super::Counted;
    use std::io::Write;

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
