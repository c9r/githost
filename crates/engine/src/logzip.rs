//! A CI run attempt's logs as one ZIP (program design/ci.md, "Logs"; GitHub's "download a workflow
//! run's logs"): `POST /repos/<repo>/logs-zip` `{key, jobs: [{key, name, at}], egress_grants}` →
//! `{key, bytes, entries}`.
//!
//! Each job's log is stored whole in R2 at `ci/<repo>/logs/<job>` (at most 64 MiB). This reads them
//! one at a time through the egress, one request each, and writes the ZIP forward only as it reads:
//! each entry deflated as it streams (flate2 on zlib-rs, gix's own), its CRC and sizes in a data
//! descriptor after its data (general purpose bit 3), so nothing seeks back; the central directory
//! at the end, and ZIP64 records where an offset or the directory passes 4 GiB (256 logs of 64 MiB
//! can). rawzip, which gix's zip archives use, writes the structure. The ZIP goes to R2 at `key`
//! (`ci/<repo>/logs-zip/<run>/<attempt>`) as it's written, a part at a time (main.rs `Upload`), so
//! memory holds one part and a read buffer, never a whole log or the ZIP.
//!
//! EngineDomain verified the `log` grant naming every key here and gave each key a grant of its
//! own (`egress_grants`, by the whole key), which the egress checks on each request: this checks
//! the keys' shapes again, as the engine checks what it's sent, and the egress decides.
//!
//! Entries follow GitHub's layout as far as the stored logs allow: one `<n>_<job name>.txt` per job
//! at the root (`n` from 0 in the run's order), where GitHub adds a folder of per-step files the
//! whole-job logs here don't split into. Names are made safe (no separators, no control characters,
//! no leading dots) and unique by their number.

use std::collections::HashSet;
use std::io::{Read, Write};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::{Cfg, Res, Upload, internal_get};

/// Most jobs one ZIP takes: a run's own cap (repo's MAX_JOBS).
const MAX_JOBS: usize = 256;
/// Most bytes of a job's name kept in its entry's name: room for the number and `.txt`.
const MAX_NAME: usize = 200;

#[derive(Deserialize)]
struct Req {
    key: String,
    jobs: Vec<Job>,
}

#[derive(Deserialize)]
struct Job {
    key: String,
    name: String,
    /// When the job completed, ms since the epoch: its entry's time.
    #[serde(default)]
    at: Option<i64>,
}

/// `ci/<repo>/<rest>` where `rest` is `rest_ok`'s: the repository's own key of that kind.
fn ci_key(key: &str, repo: &str, rest_ok: impl Fn(&[&str]) -> bool) -> bool {
    let Some(rest) = key.strip_prefix("ci/").and_then(|k| k.strip_prefix(repo)).and_then(|k| k.strip_prefix('/')) else {
        return false;
    };
    rest_ok(&rest.split('/').collect::<Vec<_>>())
}

/// A positive decimal id, as repo writes them (no sign, no leading zero, at most 16 digits).
fn id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 16 && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit())
}

/// The handler: the request checked, then the ZIP built and stored. A job whose log is gone from
/// R2 (the bucket's lifecycle rule ran between repo's read and this one) is left out.
pub(crate) fn build(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<Value> {
    let r: Req = serde_json::from_slice(body)?;
    if !ci_key(&r.key, repo, |p| matches!(p, ["logs-zip", run, attempt] if id(run) && id(attempt))) {
        return Err(format!("logs-zip: {} isn't this repository's logs ZIP", r.key).into());
    }
    if r.jobs.len() > MAX_JOBS {
        return Err(format!("logs-zip: {} jobs, past {MAX_JOBS}", r.jobs.len()).into());
    }
    if let Some(j) = r.jobs.iter().find(|j| !ci_key(&j.key, repo, |p| matches!(p, ["logs", job] if id(job)))) {
        return Err(format!("logs-zip: {} isn't one of this repository's job logs", j.key).into());
    }
    let mut up = Upload::new(cfg, &format!("{}/internal/{}", cfg.gateway, r.key), &r.key);
    if let Some(g) = cfg.grants.get(&r.key) {
        up = up.with_grant(g);
    }
    let mut zip = LogZip::new(up);
    for (n, job) in r.jobs.iter().enumerate() {
        let log = match internal_get(cfg, &format!("{}/internal/{}", cfg.gateway, job.key), &job.key).call() {
            Ok(res) => res,
            Err(ureq::Error::StatusCode(404)) => {
                eprintln!("logs-zip {}: {} isn't stored; left out", r.key, job.key);
                continue;
            }
            Err(e) => return Err(format!("logs-zip: reading {}: {e}", job.key).into()),
        };
        zip.add(&entry_name(n, &job.name), job.at.map_or(0, |ms| ms.div_euclid(1000)), &mut log.into_body().into_reader())?;
    }
    let entries = zip.entries;
    let bytes = zip.finish()?.finish()?;
    Ok(json!({"key": r.key, "bytes": bytes, "entries": entries}))
}

/// A job's entry: `<n>_<name>.txt`, its name made safe for every unzip: path separators and the
/// characters Windows refuses become `_`, control characters go, leading dots and spaces go (no
/// hidden file, no `..`), and it's cut to MAX_NAME bytes at a character. The number keeps it
/// unique; an empty name is `job`.
pub(crate) fn entry_name(n: usize, name: &str) -> String {
    let mut safe = String::with_capacity(name.len().min(MAX_NAME));
    for c in name.chars() {
        let c = match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => continue,
            c => c,
        };
        if safe.len() + c.len_utf8() > MAX_NAME {
            break;
        }
        safe.push(c);
    }
    let safe = safe.trim_start_matches(['.', ' ']).trim_end();
    format!("{n}_{}.txt", if safe.is_empty() { "job" } else { safe })
}

/// A ZIP written forward only to `W`: entries deflated as they stream, each with a data descriptor.
pub(crate) struct LogZip<W: Write> {
    ar: rawzip::ZipArchiveWriter<W>,
    names: HashSet<String>,
    entries: usize,
}

impl<W: Write> LogZip<W> {
    pub(crate) fn new(out: W) -> Self {
        LogZip { ar: rawzip::ZipArchiveWriter::new(out), names: HashSet::new(), entries: 0 }
    }

    /// One entry, `name`, modified at `at` (seconds since the epoch), its bytes read from `data` to
    /// the end and deflated as they come. → its uncompressed size.
    pub(crate) fn add(&mut self, name: &str, at: i64, data: &mut dyn Read) -> Res<u64> {
        // The caller's names are unique; a repeat would be a ZIP most tools refuse to unpack.
        if !self.names.insert(name.to_owned()) {
            return Err(format!("logs-zip: {name} twice").into());
        }
        let (mut entry, config) = self
            .ar
            .new_file(name)
            .compression_method(rawzip::CompressionMethod::DEFLATE)
            .last_modified(rawzip::time::UtcDateTime::from_unix(at))
            .unix_permissions(0o644)
            .start()?;
        let encoder = flate2::write::DeflateEncoder::new(&mut entry, flate2::Compression::default());
        let mut writer = config.wrap(encoder);
        let size = std::io::copy(data, &mut writer)?;
        let (encoder, descriptor) = writer.finish()?;
        encoder.finish()?;
        entry.finish(descriptor)?;
        self.entries += 1;
        Ok(size)
    }

    /// The central directory written (ZIP64's records too where they're needed): the writer back.
    pub(crate) fn finish(self) -> Res<W> {
        Ok(self.ar.finish()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    /// A reader that hands out at most 3 bytes a call, as a network body does in pieces.
    struct Trickle<'a>(&'a [u8]);
    impl Read for Trickle<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = self.0.len().min(buf.len()).min(3);
            buf[..n].copy_from_slice(&self.0[..n]);
            self.0 = &self.0[n..];
            Ok(n)
        }
    }

    #[test]
    fn streams_a_zip_rawzip_reads_back_whole() {
        let big = "step\n".repeat(50_000);
        let logs: [(&str, &str); 3] = [("build", "compiling...\nok\n"), ("test (ubuntu, 22)", &big), ("lint/check: all", "")];
        let mut zip = LogZip::new(Vec::new());
        for (n, (name, text)) in logs.iter().enumerate() {
            let size = zip.add(&entry_name(n, name), 1_765_000_000, &mut Trickle(text.as_bytes())).unwrap();
            assert_eq!(size, text.len() as u64);
        }
        assert!(zip.add(&entry_name(0, "build"), 0, &mut Trickle(b"")).is_err(), "a repeated name is refused");
        let out = zip.finish().unwrap();
        assert!(out.len() < big.len() / 10, "deflated: {} bytes", out.len());

        let archive = rawzip::ZipArchive::from_slice(&out).unwrap();
        let mut entries = archive.entries();
        let mut got = Vec::new();
        while let Some(e) = entries.next_entry().unwrap() {
            let name = e.file_path().try_normalize().unwrap().as_ref().to_owned();
            assert_eq!(e.compression_method(), rawzip::CompressionMethod::DEFLATE);
            let local = archive.get_entry(e.wayfinder()).unwrap();
            // Written forward only: every entry's sizes and CRC follow its data.
            let descriptor = local.data_descriptor().unwrap().expect("a data descriptor");
            let mut text = String::new();
            local.verifying_reader(flate2::bufread::DeflateDecoder::new(local.data())).read_to_string(&mut text).unwrap();
            assert_eq!(descriptor.uncompressed_size(), text.len() as u64);
            got.push((name, text));
        }
        let want: Vec<(String, String)> = vec![
            ("0_build.txt".into(), logs[0].1.into()),
            ("1_test (ubuntu, 22).txt".into(), big.clone()),
            ("2_lint_check_ all.txt".into(), String::new()),
        ];
        assert_eq!(got, want);
    }

    #[test]
    fn entry_names_are_safe_and_numbered() {
        assert_eq!(entry_name(0, "build"), "0_build.txt");
        assert_eq!(entry_name(3, "../../etc/passwd"), "3__.._etc_passwd.txt");
        assert_eq!(entry_name(4, "..hidden"), "4_hidden.txt");
        assert_eq!(entry_name(5, "a\u{0}b\nc\\d"), "5_abc_d.txt");
        assert_eq!(entry_name(6, " . "), "6_job.txt");
        assert_eq!(entry_name(7, "ünïcødé ✓"), "7_ünïcødé ✓.txt");
        let long = entry_name(8, &"é".repeat(300));
        assert!(long.len() <= MAX_NAME + "8_.txt".len() && long.starts_with("8_é") && long.ends_with("é.txt"));
    }

    #[test]
    fn only_the_repositorys_own_keys() {
        let zip = |k: &str| ci_key(k, "r7", |p| matches!(p, ["logs-zip", run, attempt] if id(run) && id(attempt)));
        assert!(zip("ci/r7/logs-zip/5/1"));
        assert!(!zip("ci/r8/logs-zip/5/1") && !zip("ci/r7/logs-zip/5/0") && !zip("ci/r7/logs-zip/5/1/x") && !zip("ci/r7/logs/5"));
        let log = |k: &str| ci_key(k, "r7", |p| matches!(p, ["logs", job] if id(job)));
        assert!(log("ci/r7/logs/42") && !log("ci/r7/logs/../42") && !log("ci/r70/logs/42") && !log("packs/r7/logs/42"));
    }
}
