//! Small things: randomness, time, records.

/// What githostd tells githost it is, on every request: so a copy too old for what githost has
/// become can be told so, with the command that updates it. It never updates itself.
///
/// Only a release says a plain version: the release workflow builds it with `GITHOSTD_RELEASE` set
/// to the version it's releasing, which has to be Cargo.toml's or it doesn't compile. Any other
/// build says `-dev` after it, so a copy built from source is never taken for a release.
pub const USER_AGENT: &str = match option_env!("GITHOSTD_RELEASE") {
    Some(v) => {
        assert!(
            same(v, env!("CARGO_PKG_VERSION")),
            "GITHOSTD_RELEASE isn't the version in crates/githostd/Cargo.toml"
        );
        concat!(env!("CARGO_PKG_NAME"), "/", env!("CARGO_PKG_VERSION"))
    }
    None => concat!(
        env!("CARGO_PKG_NAME"),
        "/",
        env!("CARGO_PKG_VERSION"),
        "-dev"
    ),
};

const fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut i = 0;
    while i < a.len() {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

use std::ffi::OsStr;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn rand_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut b))
        .expect("/dev/urandom");
    b
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// A random version-4 UUID, lower case.
pub fn uuid() -> String {
    let mut b = rand_bytes::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}

/// UTC `yyyymmddThhmmssZ`: ref-safe, sorts by time.
/// Seconds since 1970 of an RFC 3339 time, as Claude Code writes them ("2026-12-16T01:08:42.886Z"),
/// with any offset; fractions of a second dropped.
pub fn parse_time(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |r: std::ops::Range<usize>| -> Option<i64> { s.get(r)?.parse().ok() };
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hh, mm, ss) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    let mut i = 19;
    if b.get(i) == Some(&b'.') {
        i += 1;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    let offset = match &s[i..] {
        "Z" | "z" => 0,
        o if o.len() == 6 && matches!(&o[..1], "+" | "-") && &o[3..4] == ":" => {
            let v = o[1..3].parse::<i64>().ok()? * 3600 + o[4..6].parse::<i64>().ok()? * 60;
            if o.starts_with('-') { -v } else { v }
        }
        _ => return None,
    };
    // Howard Hinnant's days_from_civil.
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hh * 3600 + mm * 60 + ss - offset)
}

pub fn stamp(t: i64) -> String {
    let days = t.div_euclid(86_400);
    let secs = t.rem_euclid(86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}{m:02}{d:02}T{:02}{:02}{:02}Z",
        secs / 3600,
        secs % 3600 / 60,
        secs % 60
    )
}

/// Append one JSON line to the runner's record of what it did (`records.jsonl`), and echo
/// [`echo`]'s outline of it to stderr.
pub fn record(home: &Path, v: serde_json::Value) {
    let mut v = v;
    v["at"] = serde_json::json!(now());
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(home.join("records.jsonl"))
    {
        let _ = writeln!(f, "{v}");
    }
    eprintln!("githostd: {}", echo(&v));
}

/// Fields whose values are ids, counts or githostd's own words, and so may be echoed.
const ECHOED: &[&str] = &[
    "job",
    "kind",
    "agent",
    "session",
    "state",
    "try",
    "secs",
    "bytes",
    "saved",
    "capacity",
    "sessions",
    "uncounted_reports",
    "sessions_left_running",
    "stopped",
    "launching",
    "remote_control",
    "restored",
    "ms",
    "packs",
    "files",
    "packs_ms",
    "clones_later",
    "clone_bytes_later",
    "clone_back",
    "clones_back",
    "at",
];

/// What of a record goes to stderr. **githostd's stdout and stderr count as published** (a
/// container's reach Cloudflare's logs), so nothing a session or a person said goes there, and no
/// secret: a record's free text (a failed turn's words, git's stderr, githost's answers, paths in
/// an agent's folder) stays in `records.jsonl`. Echoed: the fields in [`ECHOED`] when their value
/// is a string, number or bool, a result's `ok`, and every other field's name alone.
pub fn echo(v: &serde_json::Value) -> String {
    let Some(o) = v.as_object() else {
        return "(a record)".into();
    };
    o.iter()
        .map(|(k, x)| {
            let scalar = x.is_string() || x.is_number() || x.is_boolean();
            if ECHOED.contains(&k.as_str()) && scalar {
                format!("{k}={x}")
            } else if let Some(ok) = x.get("ok").and_then(serde_json::Value::as_bool) {
                format!("{k}.ok={ok}")
            } else {
                k.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// A log file that never outgrows `limit`: past it, it starts again from empty (saying so), so it
/// holds the latest at most. For output that mustn't reach stdout and needn't all be kept.
pub struct Bounded {
    file: std::fs::File,
    written: u64,
    limit: u64,
}

impl Bounded {
    pub fn create(path: &Path, limit: u64) -> std::io::Result<Bounded> {
        Ok(Bounded {
            file: std::fs::File::create(path)?,
            written: 0,
            limit,
        })
    }
}

impl Write for Bounded {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        use std::io::Seek;
        if self.written + b.len() as u64 > self.limit {
            self.file.set_len(0)?;
            self.file.seek(std::io::SeekFrom::Start(0))?;
            let said = b"(githostd: earlier output dropped at the size limit)\n";
            self.file.write_all(said)?;
            self.written = said.len() as u64;
        }
        let n = self.file.write(&b[..b.len().min(self.limit as usize)])?;
        self.written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

/// This program, by the path it was run as. `current_exe` on Linux is where that path's links lead,
/// which for one Homebrew installed is a folder named for its version, deleted by the next upgrade.
/// Sessions outlive an upgrade and run githostd by the path they were given (git's credential, the
/// guard), so they're given the one that goes on leading to whichever version is installed.
///
/// `name` is `argv[0]`, which whoever runs a program chooses, so a path is taken only when it leads
/// to this very program.
pub fn run_as(exe: PathBuf, name: &OsStr, cwd: &Path, path: &OsStr) -> PathBuf {
    let Ok(real) = exe.canonicalize() else {
        return exe;
    };
    let name = Path::new(name);
    let found = if name.components().count() > 1 {
        Some(cwd.join(name))
    } else {
        std::env::split_paths(path)
            .map(|d| cwd.join(d).join(name))
            .find(|p| p.is_file())
    };
    found
        .filter(|p| p.canonicalize().is_ok_and(|r| r == real))
        .unwrap_or(exe)
}

/// The lock one githostd holds on its home while it works there (`run`, `leave`): `<home>/githostd.lock`.
/// The system lets go of it when the process ends, however it ends, so a crash leaves nothing held.
pub struct HomeLock(#[allow(dead_code)] std::fs::File);

/// Take the home's lock, or `Ok(None)` when another process holds it (a `githostd run` there).
pub fn lock_home(home: &Path) -> std::io::Result<Option<HomeLock>> {
    use std::os::fd::AsRawFd;
    std::fs::create_dir_all(home)?;
    let f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(home.join("githostd.lock"))?;
    if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Ok(Some(HomeLock(f)));
    }
    let e = std::io::Error::last_os_error();
    if e.raw_os_error() == Some(libc::EWOULDBLOCK) {
        Ok(None)
    } else {
        Err(e)
    }
}

/// Write a file readable only by this user, atomically.
pub fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    // A new file, never one already there or a link's target: private from its first byte.
    let _ = std::fs::remove_file(&tmp);
    {
        let mut f = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)?;
        f.write_all(data)?;
    }
    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    #[test]
    fn times_are_read_with_their_offset() {
        use super::parse_time;
        assert_eq!(parse_time("2026-12-13T23:15:12.886Z"), Some(1_797_203_712));
        assert_eq!(parse_time("2026-12-13T23:15:12Z"), Some(1_797_203_712));
        assert_eq!(parse_time("2026-12-13T15:15:12-08:00"), Some(1_797_203_712));
        assert_eq!(
            parse_time("2026-12-14T00:45:12.5+01:30"),
            Some(1_797_203_712)
        );
        assert_eq!(parse_time("2000-02-29T00:00:00Z"), Some(951_782_400));
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), Some(0));
        for bad in [
            "",
            "2026-12-13",
            "2026-12-13T23:15:12",
            "2026-13-01T00:00:00Z",
            "soon",
        ] {
            assert_eq!(parse_time(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_record_echoes_ids_and_never_its_free_text() {
        let v = serde_json::json!({
            "job": "j1", "kind": "stop", "agent": "githost/keys-lead", "session": "s1",
            "result": { "ok": false, "error": "its last turn failed: SECRET-WORDS from the session" },
            "warning": "git: fatal: SECRET-STDERR",
            "why": "SECRET-WHY", "cloned": "https://githost.ai/x/SECRET-REPO.git",
            "removed": "/agents/a/SECRET-PATH", "panicked": "SECRET-PANIC",
            "swept": ["SECRET-SWEPT"], "kept": [{ "notes": ["SECRET-NOTE"] }],
            "state": { "nested": "SECRET-NESTED" }, "secs": 12, "at": 1,
        });
        let e = super::echo(&v);
        assert!(!e.contains("SECRET"), "{e}");
        for k in [
            "job=\"j1\"",
            "kind=\"stop\"",
            "agent=\"githost/keys-lead\"",
            "session=\"s1\"",
            "result.ok=false",
            "warning",
            "why",
            "cloned",
            "secs=12",
        ] {
            assert!(e.contains(k), "{k} in {e}");
        }
        assert_eq!(super::echo(&serde_json::json!("SECRET")), "(a record)");
    }

    #[test]
    fn a_bounded_log_keeps_only_the_latest() {
        use std::io::Write;
        let p = std::env::temp_dir().join(format!("githostd-bounded-{}", std::process::id()));
        let mut b = super::Bounded::create(&p, 100).unwrap();
        for i in 0..50 {
            writeln!(b, "line {i:03}").unwrap();
        }
        b.write_all(&[b'x'; 500]).unwrap();
        writeln!(b, "last").unwrap();
        let text = std::fs::read_to_string(&p).unwrap();
        assert!(text.len() <= 100, "{}", text.len());
        assert!(
            text.ends_with("last\n") && !text.contains("line 000"),
            "{text}"
        );
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn it_names_itself_by_the_path_it_was_run_as_when_that_leads_to_it() {
        use super::run_as;
        use std::ffi::OsStr;
        let top = std::env::temp_dir().join(format!("githostd-run-as-{}", super::uuid()));
        let (bin, cellar) = (top.join("bin"), top.join("Cellar/githostd/1/bin"));
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&cellar).unwrap();
        let exe = cellar.join("githostd");
        std::fs::write(&exe, "").unwrap();
        std::fs::write(cellar.join("other"), "").unwrap();
        let link = bin.join("githostd");
        std::os::unix::fs::symlink(&exe, &link).unwrap();
        let path = std::env::join_paths([&top, &bin]).unwrap();
        let run = |name: &OsStr| run_as(exe.clone(), name, &top, &path);
        assert_eq!(run(link.as_os_str()), link, "by its whole path");
        assert_eq!(run(OsStr::new("bin/githostd")), link, "from a folder");
        assert_eq!(run(OsStr::new("githostd")), link, "found on PATH");
        // A name that leads elsewhere, or nowhere, isn't believed.
        assert_eq!(run(cellar.join("other").as_os_str()), exe);
        assert_eq!(run(OsStr::new("missing")), exe);
        assert_eq!(run(OsStr::new("")), exe);
        std::fs::remove_dir_all(&top).unwrap();
    }

    #[test]
    fn stamps() {
        assert_eq!(super::stamp(0), "19700101T000000Z");
        assert_eq!(super::stamp(1_797_203_712), "20261213T231512Z");
        assert_eq!(super::stamp(951_782_400), "20000229T000000Z");
    }

    #[test]
    fn uuids() {
        let u = super::uuid();
        assert_eq!(u.len(), 36);
        assert_eq!(&u[14..15], "4");
    }
}
