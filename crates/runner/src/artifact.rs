//! Artifacts: choosing files by upload-artifact's path rules, zipping them, and unzipping a
//! downloaded artifact safely.
//!
//! Zip, not tar: GitHub's artifacts are zips (the API serves `archive_format: zip`), so an
//! artifact downloaded from githost's API opens the same as one from GitHub. The writer streams
//! each file through deflate to a file on disk and patches its local header afterwards; no
//! zip64, so one artifact holds < 65,535 files and < 4 GiB ([`MAX_ARTIFACT_BYTES`]).

use flate2::Compression;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

/// Largest artifact (zip bytes) this runner makes: the zip format without zip64.
pub const MAX_ARTIFACT_BYTES: u64 = (4 << 30) - (64 << 20);
pub const MAX_FILES: usize = 65_000;

/// One upload pattern from `with.path`, compiled.
struct Pattern {
    negate: bool,
    /// The pattern's leading part with no glob characters: where searching starts.
    search: PathBuf,
    /// Matches a whole path (absolute, `/`-separated).
    re: Regex,
}

fn has_glob(s: &str) -> bool {
    s.contains(['*', '?', '['])
}

/// `@actions/glob` rules: `*` and `?` stay within a segment, `**` crosses segments,
/// `[abc]` is a class. A pattern also matches everything below a directory it matches.
fn compile(abs: &str) -> Result<Regex, String> {
    let c: Vec<char> = abs.chars().collect();
    let mut re = String::from("^");
    let mut i = 0;
    while i < c.len() {
        match c[i] {
            '*' if c.get(i + 1) == Some(&'*') => {
                if c.get(i + 2) == Some(&'/') {
                    re.push_str("(?:.*/)?");
                    i += 3;
                } else {
                    re.push_str(".*");
                    i += 2;
                }
                continue;
            }
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            '[' => match c[i + 1..].iter().position(|&x| x == ']') {
                Some(end) if end > 0 => {
                    re.push('[');
                    for &ch in &c[i + 1..i + 1 + end] {
                        if matches!(ch, '\\' | '[' | '&' | '~' | '^') {
                            re.push('\\');
                        }
                        re.push(ch);
                    }
                    re.push(']');
                    i += end + 2;
                    continue;
                }
                _ => re.push_str("\\["),
            },
            ch => re.push_str(&regex::escape(&ch.to_string())),
        }
        i += 1;
    }
    re.push_str("(?:/.*)?$");
    Regex::new(&re).map_err(|e| format!("pattern {abs:?}: {e}"))
}

/// Normalize `p` lexically (no symlink resolution), resolving `.` and `..`.
pub fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// The files `paths` (upload-artifact's multi-line `path`) select, and the root their names in
/// the artifact are relative to (the deepest directory containing every search path, as
/// upload-artifact does). Paths resolve against `workspace` and must stay inside `jail`.
pub fn select(
    paths: &str,
    workspace: &Path,
    jail: &Path,
    include_hidden: bool,
) -> Result<(PathBuf, Vec<(PathBuf, String)>), String> {
    let mut pats = Vec::new();
    for line in paths
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
    {
        let (negate, raw) = match line.strip_prefix('!') {
            Some(r) => (true, r.trim()),
            None => (false, line),
        };
        let raw = raw
            .strip_prefix("~/")
            .map(|r| {
                format!(
                    "{}/{r}",
                    workspace
                        .parent()
                        .unwrap_or(workspace)
                        .join("home")
                        .display()
                )
            })
            .unwrap_or(raw.to_string());
        let abs = normalize(&workspace.join(&raw));
        if !abs.starts_with(jail) {
            return Err(format!(
                "path {raw:?} is outside the job's directory; artifacts come from the workspace or RUNNER_TEMP"
            ));
        }
        let abs_s = abs.to_string_lossy().to_string();
        let mut search = PathBuf::from("/");
        for comp in abs.components().skip(1) {
            let s = comp.as_os_str().to_string_lossy();
            if has_glob(&s) {
                break;
            }
            search.push(comp.as_os_str());
        }
        pats.push(Pattern {
            negate,
            search,
            re: compile(&abs_s)?,
        });
    }
    let includes: Vec<&Pattern> = pats.iter().filter(|p| !p.negate).collect();
    if includes.is_empty() {
        return Err("with.path names no files to upload".into());
    }
    // Root: the common ancestor of the search paths (a file's own directory if it's a file).
    let mut root: Option<PathBuf> = None;
    for p in &includes {
        let s = if p.search.is_file() {
            p.search.parent().map(Path::to_path_buf).unwrap_or_default()
        } else {
            p.search.clone()
        };
        root = Some(match root {
            None => s,
            Some(r) => {
                let mut common = PathBuf::new();
                for (a, b) in r.components().zip(s.components()) {
                    if a != b {
                        break;
                    }
                    common.push(a.as_os_str());
                }
                common
            }
        });
    }
    let root = root.unwrap_or_else(|| workspace.to_path_buf());
    let mut found: Vec<PathBuf> = Vec::new();
    for p in &includes {
        walk(&p.search, &mut found)?;
    }
    found.sort();
    found.dedup();
    let mut out = Vec::new();
    for f in found {
        let fs = f.to_string_lossy();
        let mut keep = false;
        for p in &pats {
            if p.re.is_match(&fs) {
                keep = !p.negate;
            }
        }
        if !keep {
            continue;
        }
        let Ok(rel) = f.strip_prefix(&root) else {
            continue;
        };
        let name = rel.to_string_lossy().replace('\\', "/");
        if !include_hidden && name.split('/').any(|seg| seg.starts_with('.')) {
            continue;
        }
        out.push((f.clone(), name));
        if out.len() > MAX_FILES {
            return Err(format!(
                "more than {MAX_FILES} files; zip them into one first"
            ));
        }
    }
    Ok((root, out))
}

fn walk(p: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let meta = match std::fs::symlink_metadata(p) {
        Ok(m) => m,
        Err(_) => return Ok(()),
    };
    if meta.is_file() || (meta.file_type().is_symlink() && p.is_file()) {
        out.push(p.to_path_buf());
    } else if meta.is_dir() {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(p)
            .map_err(|e| format!("{}: {e}", p.display()))?
            .flatten()
            .map(|e| e.path())
            .collect();
        entries.sort();
        for e in entries {
            walk(&e, out)?;
        }
        if out.len() > MAX_FILES * 2 {
            return Err(format!("more than {MAX_FILES} files under {}", p.display()));
        }
    }
    Ok(())
}

/// Write `files` (path on disk, name in the zip) as a zip at `dest`. Returns its size and
/// `sha256:<hex>`.
pub fn zip(files: &[(PathBuf, String)], dest: &Path, level: u32) -> Result<(u64, String), String> {
    let f = std::fs::File::create(dest).map_err(|e| e.to_string())?;
    let mut w = BufWriter::with_capacity(1 << 20, f);
    let mut central = Vec::new();
    let mut count: u16 = 0;
    for (path, name) in files {
        let offset = w.stream_position().map_err(|e| e.to_string())?;
        if offset > MAX_ARTIFACT_BYTES {
            return Err(format!(
                "the artifact is over {} MiB; split it",
                MAX_ARTIFACT_BYTES >> 20
            ));
        }
        let mode = std::fs::metadata(path).map(|m| {
            use std::os::unix::fs::PermissionsExt;
            m.permissions().mode()
        });
        let name_b = name.as_bytes();
        let method: u16 = if level == 0 { 0 } else { 8 };
        // Local header, sizes patched after the data.
        let mut h = Vec::with_capacity(30 + name_b.len());
        h.extend(0x0403_4b50u32.to_le_bytes());
        h.extend(20u16.to_le_bytes());
        h.extend(0x0800u16.to_le_bytes()); // UTF-8 names
        h.extend(method.to_le_bytes());
        h.extend([0u8; 4]); // time, date
        h.extend([0u8; 12]); // crc, sizes
        h.extend((name_b.len() as u16).to_le_bytes());
        h.extend(0u16.to_le_bytes());
        h.extend(name_b);
        w.write_all(&h).map_err(|e| e.to_string())?;
        let data_start = w.stream_position().map_err(|e| e.to_string())?;
        let mut src = std::fs::File::open(path).map_err(|e| format!("{name}: {e}"))?;
        let mut crc = crc32fast::Hasher::new();
        let mut size: u64 = 0;
        let mut buf = vec![0u8; 256 * 1024];
        {
            let mut sink: Box<dyn Write> = if method == 8 {
                Box::new(DeflateEncoder::new(&mut w, Compression::new(level.min(9))))
            } else {
                Box::new(&mut w)
            };
            loop {
                let n = src.read(&mut buf).map_err(|e| format!("{name}: {e}"))?;
                if n == 0 {
                    break;
                }
                crc.update(&buf[..n]);
                size += n as u64;
                if size >= u32::MAX as u64 {
                    return Err(format!(
                        "{name} is 4 GiB or more; artifacts here hold smaller files"
                    ));
                }
                sink.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            }
            sink.flush().map_err(|e| e.to_string())?;
        }
        let end = w.stream_position().map_err(|e| e.to_string())?;
        let csize = end - data_start;
        let crc = crc.finalize();
        w.seek(SeekFrom::Start(offset + 14))
            .map_err(|e| e.to_string())?;
        w.write_all(&crc.to_le_bytes()).map_err(|e| e.to_string())?;
        w.write_all(&(csize as u32).to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.write_all(&(size as u32).to_le_bytes())
            .map_err(|e| e.to_string())?;
        w.seek(SeekFrom::Start(end)).map_err(|e| e.to_string())?;
        // Central directory entry.
        let mut c = Vec::new();
        c.extend(0x0201_4b50u32.to_le_bytes());
        c.extend((0x0300u16 | 20).to_le_bytes()); // made by Unix
        c.extend(20u16.to_le_bytes());
        c.extend(0x0800u16.to_le_bytes());
        c.extend(method.to_le_bytes());
        c.extend([0u8; 4]);
        c.extend(crc.to_le_bytes());
        c.extend((csize as u32).to_le_bytes());
        c.extend((size as u32).to_le_bytes());
        c.extend((name_b.len() as u16).to_le_bytes());
        c.extend([0u8; 8]); // extra, comment, disk, internal attrs
        let attr = mode
            .map(|m| (0o100000 | (m & 0o777)) << 16)
            .unwrap_or(0o100644 << 16);
        c.extend(attr.to_le_bytes());
        c.extend((offset as u32).to_le_bytes());
        c.extend(name_b);
        central.extend(c);
        count += 1;
    }
    let cd_start = w.stream_position().map_err(|e| e.to_string())?;
    w.write_all(&central).map_err(|e| e.to_string())?;
    let mut e = Vec::new();
    e.extend(0x0605_4b50u32.to_le_bytes());
    e.extend([0u8; 4]);
    e.extend(count.to_le_bytes());
    e.extend(count.to_le_bytes());
    e.extend((central.len() as u32).to_le_bytes());
    e.extend((cd_start as u32).to_le_bytes());
    e.extend(0u16.to_le_bytes());
    w.write_all(&e).map_err(|e| e.to_string())?;
    w.flush().map_err(|e| e.to_string())?;
    drop(w);
    let size = std::fs::metadata(dest).map_err(|e| e.to_string())?.len();
    if size > MAX_ARTIFACT_BYTES {
        return Err(format!(
            "the artifact is over {} MiB; split it",
            MAX_ARTIFACT_BYTES >> 20
        ));
    }
    Ok((size, sha256_file(dest)?))
}

pub fn sha256_file(p: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(p).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(format!(
        "sha256:{}",
        h.finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    ))
}

fn u16_at(b: &[u8], o: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(o..o + 2)?.try_into().ok()?))
}
fn u32_at(b: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(o..o + 4)?.try_into().ok()?))
}

/// Extract the zip at `src` into `dest`. Names that would land outside `dest` (absolute, `..`)
/// are refused. Returns the number of files.
pub fn unzip(src: &Path, dest: &Path) -> Result<usize, String> {
    let bad = |m: &str| format!("not a readable artifact zip: {m}");
    let mut f = std::fs::File::open(src).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let tail_len = len.min(65_557) as usize;
    let mut tail = vec![0u8; tail_len];
    f.seek(SeekFrom::Start(len - tail_len as u64))
        .map_err(|e| e.to_string())?;
    f.read_exact(&mut tail).map_err(|e| e.to_string())?;
    let eocd = (0..tail_len.saturating_sub(21))
        .rev()
        .find(|&i| u32_at(&tail, i) == Some(0x0605_4b50))
        .ok_or_else(|| bad("no end record"))?;
    let count = u16_at(&tail, eocd + 10).ok_or_else(|| bad("end record"))? as usize;
    let cd_size = u32_at(&tail, eocd + 12).ok_or_else(|| bad("end record"))? as usize;
    let cd_off = u32_at(&tail, eocd + 16).ok_or_else(|| bad("end record"))? as u64;
    let mut cd = vec![0u8; cd_size];
    f.seek(SeekFrom::Start(cd_off)).map_err(|e| e.to_string())?;
    f.read_exact(&mut cd)
        .map_err(|_| bad("central directory"))?;
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let mut p = 0;
    let mut n = 0;
    for _ in 0..count {
        if u32_at(&cd, p) != Some(0x0201_4b50) {
            return Err(bad("central entry"));
        }
        let method = u16_at(&cd, p + 10).ok_or_else(|| bad("entry"))?;
        let crc = u32_at(&cd, p + 16).ok_or_else(|| bad("entry"))?;
        let csize = u32_at(&cd, p + 20).ok_or_else(|| bad("entry"))? as u64;
        let name_len = u16_at(&cd, p + 28).ok_or_else(|| bad("entry"))? as usize;
        let extra_len = u16_at(&cd, p + 30).ok_or_else(|| bad("entry"))? as usize;
        let comment_len = u16_at(&cd, p + 32).ok_or_else(|| bad("entry"))? as usize;
        let attr = u32_at(&cd, p + 38).ok_or_else(|| bad("entry"))?;
        let local = u32_at(&cd, p + 42).ok_or_else(|| bad("entry"))? as u64;
        let name = String::from_utf8_lossy(
            cd.get(p + 46..p + 46 + name_len)
                .ok_or_else(|| bad("name"))?,
        )
        .to_string();
        p += 46 + name_len + extra_len + comment_len;
        let rel = Path::new(&name);
        if name.is_empty()
            || rel.is_absolute()
            || rel.components().any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err(format!(
                "refusing the artifact entry {name:?}: it would land outside the download path"
            ));
        }
        let out = dest.join(rel);
        if name.ends_with('/') {
            std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        let mut lh = [0u8; 30];
        f.seek(SeekFrom::Start(local)).map_err(|e| e.to_string())?;
        f.read_exact(&mut lh).map_err(|_| bad("local header"))?;
        let data =
            local + 30 + u16_at(&lh, 26).unwrap_or(0) as u64 + u16_at(&lh, 28).unwrap_or(0) as u64;
        f.seek(SeekFrom::Start(data)).map_err(|e| e.to_string())?;
        if let Some(d) = out.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        let mut w =
            BufWriter::new(std::fs::File::create(&out).map_err(|e| format!("{name}: {e}"))?);
        let raw = (&mut f).take(csize);
        let mut hasher = crc32fast::Hasher::new();
        let mut copy = |r: &mut dyn Read| -> io::Result<()> {
            let mut buf = vec![0u8; 256 * 1024];
            loop {
                let k = r.read(&mut buf)?;
                if k == 0 {
                    return Ok(());
                }
                hasher.update(&buf[..k]);
                w.write_all(&buf[..k])?;
            }
        };
        match method {
            0 => copy(&mut { raw }),
            8 => copy(&mut DeflateDecoder::new(raw)),
            m => return Err(bad(&format!("compression method {m}"))),
        }
        .map_err(|e| format!("{name}: {e}"))?;
        w.flush().map_err(|e| e.to_string())?;
        if hasher.finalize() != crc {
            return Err(format!("{name}: checksum mismatch"));
        }
        let mode = (attr >> 16) & 0o777;
        if mode != 0 {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&out, std::fs::Permissions::from_mode(mode | 0o600)).ok();
        }
        n += 1;
    }
    Ok(n)
}

/// Artifact names as GitHub allows them.
pub fn valid_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 255 {
        return Err("an artifact name is 1 to 255 characters".into());
    }
    if let Some(c) = name.chars().find(|c| "\"<>|*?\r\n\\/:".contains(*c)) {
        return Err(format!(
            "the artifact name {name:?} contains {c:?}, which isn't allowed (\" : < > | * ? \\ / CR LF)"
        ));
    }
    Ok(())
}

/// Download-artifact's `pattern`: a glob over artifact names.
pub fn name_matches(pattern: &str, name: &str) -> bool {
    compile(pattern)
        .map(|re| re.is_match(name))
        .unwrap_or(false)
        && !name.contains('/')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(root: &Path, files: &[(&str, &str)]) {
        for (p, c) in files {
            let f = root.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, c).unwrap();
        }
    }

    fn names(v: &[(PathBuf, String)]) -> Vec<&str> {
        v.iter().map(|x| x.1.as_str()).collect()
    }

    #[test]
    fn selecting_files() {
        let job = std::env::temp_dir().join(format!("art-sel-{}", std::process::id()));
        let ws = job.join("workspace");
        tree(
            &ws,
            &[
                ("dist/a.js", "a"),
                ("dist/sub/b.js", "b"),
                ("dist/sub/c.map", "c"),
                ("dist/.hidden", "h"),
                ("logs/x.log", "x"),
                ("README.md", "r"),
            ],
        );
        let (root, f) = select("dist/", &ws, &job, false).unwrap();
        assert_eq!(root, ws.join("dist"));
        assert_eq!(names(&f), vec!["a.js", "sub/b.js", "sub/c.map"]);
        let (_, f) = select("dist/**/*.js", &ws, &job, false).unwrap();
        assert_eq!(names(&f), vec!["a.js", "sub/b.js"]);
        let (_, f) = select("dist\n!dist/**/*.map", &ws, &job, true).unwrap();
        assert_eq!(names(&f), vec![".hidden", "a.js", "sub/b.js"]);
        let (root, f) = select("dist/a.js\nlogs/x.log", &ws, &job, false).unwrap();
        assert_eq!(root, ws);
        assert_eq!(names(&f), vec!["dist/a.js", "logs/x.log"]);
        let (_, f) = select("README.md", &ws, &job, false).unwrap();
        assert_eq!(names(&f), vec!["README.md"]);
        let (_, f) = select("nothing/here", &ws, &job, false).unwrap();
        assert!(f.is_empty());
        assert!(select("../../etc/passwd", &ws, &job, false).is_err());
        assert!(select("!only-excludes", &ws, &job, false).is_err());
        std::fs::remove_dir_all(&job).ok();
    }

    #[test]
    fn zip_round_trip() {
        let dir = std::env::temp_dir().join(format!("art-zip-{}", std::process::id()));
        tree(
            &dir.join("src"),
            &[
                ("a.txt", "hello"),
                ("deep/b.bin", &"x".repeat(300_000)),
                ("empty", ""),
            ],
        );
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                dir.join("src/a.txt"),
                std::fs::Permissions::from_mode(0o755),
            )
            .unwrap();
        }
        let (_, files) = select("src", &dir, &dir, false).unwrap();
        for level in [0, 6] {
            let z = dir.join(format!("a{level}.zip"));
            let (size, digest) = zip(&files, &z, level).unwrap();
            assert!(size > 0 && digest.starts_with("sha256:") && digest.len() == 71);
            let out = dir.join(format!("out{level}"));
            assert_eq!(unzip(&z, &out).unwrap(), 3);
            assert_eq!(std::fs::read_to_string(out.join("a.txt")).unwrap(), "hello");
            assert_eq!(
                std::fs::read(out.join("deep/b.bin")).unwrap().len(),
                300_000
            );
            assert_eq!(std::fs::read(out.join("empty")).unwrap().len(), 0);
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(out.join("a.txt"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o755
            );
            if level == 6 {
                assert!(size < 10_000, "deflate compresses {size}");
            }
        }
        // The system's unzip reads it too, where installed.
        if let Ok(o) = std::process::Command::new("unzip")
            .arg("-t")
            .arg(dir.join("a6.zip"))
            .output()
        {
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stdout));
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn refuses_escaping_entries() {
        let dir = std::env::temp_dir().join(format!("art-evil-{}", std::process::id()));
        tree(&dir, &[("x", "evil")]);
        let z = dir.join("evil.zip");
        zip(&[(dir.join("x"), "../escape".into())], &z, 6).unwrap();
        assert!(unzip(&z, &dir.join("out")).unwrap_err().contains("outside"));
        assert!(!dir.join("escape").exists());
        std::fs::write(dir.join("junk.zip"), b"not a zip").unwrap();
        assert!(unzip(&dir.join("junk.zip"), &dir.join("out2")).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn artifact_names() {
        assert!(valid_name("build-output").is_ok());
        assert!(valid_name("a/b").is_err());
        assert!(valid_name("").is_err());
        assert!(valid_name(&"x".repeat(256)).is_err());
        assert!(name_matches("build-*", "build-linux"));
        assert!(!name_matches("build-*", "test-linux"));
        assert!(name_matches("*", "anything"));
    }
}
