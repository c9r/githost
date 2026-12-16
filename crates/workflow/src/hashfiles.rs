//! `hashFiles(patterns...)`, as GitHub computes it: the files under the workspace that the
//! patterns match, each hashed with SHA-256, and the SHA-256 of those digests one after another,
//! in hex; `""` when nothing matches.
//!
//! Patterns follow `@actions/glob`, which GitHub's runner uses: relative to the workspace (an
//! absolute pattern must be inside it); `*` and `?` within one path segment, `**` as a whole
//! segment for any number of them, `[...]` classes; dotfiles match; a pattern that matches a
//! directory takes every file under it; `!pattern` excludes, and the last pattern that matches a
//! path decides; empty lines and `#` comments are skipped, and one argument may hold several
//! lines. Symbolic links aren't followed (as GitHub's default).
//!
//! One difference: GitHub hashes files in the order its directory walk finds them, which
//! depends on the file system; githost sorts them by path, so the same tree hashes the same
//! everywhere.

use regex::Regex;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// Files hashed at most, so a stray `**` over a huge tree fails clearly instead of running long.
pub const MAX_FILES: usize = 100_000;

struct Pattern {
    negate: bool,
    /// One regex per path segment, or None for `**`.
    segs: Vec<Option<Regex>>,
}

/// The hash, or an error a step's log can show.
pub fn hash_files(workspace: &Path, args: &[String]) -> Result<String, String> {
    let ws = workspace.canonicalize().map_err(|e| format!("hashFiles: the workspace {}: {e}", workspace.display()))?;
    let mut pats = Vec::new();
    for line in args.iter().flat_map(|a| a.lines()) {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        pats.push(parse(&ws, line)?);
    }
    if pats.is_empty() {
        return Ok(String::new());
    }
    let mut files = Vec::new();
    walk(&ws, &ws, &mut files)?;
    files.sort();
    let mut all = Sha256::new();
    let mut any = false;
    for rel in &files {
        let segs: Vec<&str> = rel.split('/').collect();
        let mut keep = false;
        for p in &pats {
            // The path itself, or a directory above it (a match takes its descendants).
            if (1..=segs.len()).any(|n| matches(&p.segs, &segs[..n])) {
                keep = !p.negate;
            }
        }
        if keep {
            let bytes = std::fs::read(ws.join(rel)).map_err(|e| format!("hashFiles: {rel}: {e}"))?;
            all.update(Sha256::digest(&bytes));
            any = true;
        }
    }
    Ok(if any { hex(&all.finalize()) } else { String::new() })
}

fn parse(ws: &Path, line: &str) -> Result<Pattern, String> {
    let (negate, mut pat) = match line.strip_prefix('!') {
        Some(rest) => (true, rest.trim_start().to_string()),
        None => (false, line.to_string()),
    };
    if Path::new(&pat).is_absolute() {
        let rel = Path::new(&pat).strip_prefix(ws).map_err(|_| format!("hashFiles: {pat} is outside the workspace"))?;
        pat = rel.to_string_lossy().into_owned();
    }
    let pat = pat.trim_start_matches("./");
    let mut segs = Vec::new();
    for s in pat.split('/').filter(|s| !s.is_empty() && *s != ".") {
        if s == ".." {
            return Err(format!("hashFiles: {line}: patterns stay inside the workspace"));
        }
        segs.push(if s == "**" { None } else { Some(segment(s).map_err(|e| format!("hashFiles: {line}: {e}"))?) });
    }
    if segs.is_empty() {
        segs.push(None); // the workspace itself: every file
    }
    Ok(Pattern { negate, segs })
}

/// One segment's glob as an anchored regex: `*`, `?`, `[...]` (with `!` or `^` negating).
fn segment(s: &str) -> Result<Regex, String> {
    let c: Vec<char> = s.chars().collect();
    let mut re = String::from("^");
    let mut i = 0;
    while i < c.len() {
        match c[i] {
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            '[' => match c[i + 1..].iter().position(|&x| x == ']').map(|p| p + i + 1) {
                Some(end) if end > i + 1 => {
                    let mut body: String = c[i + 1..end].iter().collect();
                    if let Some(rest) = body.strip_prefix('!') {
                        body = format!("^{rest}");
                    }
                    re.push('[');
                    re.push_str(&body.replace('\\', "\\\\"));
                    re.push(']');
                    i = end;
                }
                _ => re.push_str("\\["),
            },
            '\\' if i + 1 < c.len() => {
                i += 1;
                re.push_str(&regex::escape(&c[i].to_string()));
            }
            ch => re.push_str(&regex::escape(&ch.to_string())),
        }
        i += 1;
    }
    re.push('$');
    Regex::new(&re).map_err(|e| e.to_string())
}

/// Do the pattern's segments match these path segments exactly (`**` takes zero or more)?
fn matches(pat: &[Option<Regex>], path: &[&str]) -> bool {
    match pat.split_first() {
        None => path.is_empty(),
        Some((None, rest)) => (0..=path.len()).any(|k| matches(rest, &path[k..])),
        Some((Some(re), rest)) => !path.is_empty() && re.is_match(path[0]) && matches(rest, &path[1..]),
    }
}

/// Every regular file under `dir`, as a path relative to `root` with `/`; links aren't followed.
fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<(), String> {
    let rd = std::fs::read_dir(dir).map_err(|e| format!("hashFiles: {}: {e}", dir.display()))?;
    for e in rd {
        let e = e.map_err(|e| format!("hashFiles: {e}"))?;
        let t = e.file_type().map_err(|e| format!("hashFiles: {e}"))?;
        let p: PathBuf = e.path();
        if t.is_dir() {
            walk(root, &p, out)?;
        } else if t.is_file() {
            if out.len() >= MAX_FILES {
                return Err(format!("hashFiles: more than {MAX_FILES} files in the workspace; narrow the patterns' directories"));
            }
            out.push(p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/"));
        }
    }
    Ok(())
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tree(files: &[(&str, &str)]) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hashfiles-{}-{}", std::process::id(), rand()));
        for (p, body) in files {
            let f = d.join(p);
            fs::create_dir_all(f.parent().unwrap()).unwrap();
            fs::write(f, body).unwrap();
        }
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn rand() -> u64 {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos() as u64
    }
    /// GitHub's computation, spelled out: SHA-256 over the files' SHA-256 digests.
    fn expect(bodies: &[&str]) -> String {
        let mut h = Sha256::new();
        for b in bodies {
            h.update(Sha256::digest(b.as_bytes()));
        }
        hex(&h.finalize())
    }
    fn hf(d: &Path, p: &[&str]) -> String {
        hash_files(d, &p.iter().map(|s| s.to_string()).collect::<Vec<_>>()).unwrap()
    }

    #[test]
    fn globs_like_actions_glob() {
        let d = tree(&[
            ("package-lock.json", "root lock"),
            ("a/package-lock.json", "a lock"),
            ("a/b/package-lock.json", "b lock"),
            ("a/b/c.txt", "c"),
            ("src/main.rs", "fn main"),
            ("src/.hidden", "dot"),
            ("Cargo.lock", "cargo"),
        ]);
        // The known value: one file is sha256(sha256(body)).
        assert_eq!(hf(&d, &["Cargo.lock"]), expect(&["cargo"]));
        // `**` at any depth, sorted by path: a/b/…, a/…, root.
        assert_eq!(hf(&d, &["**/package-lock.json"]), expect(&["b lock", "a lock", "root lock"]));
        // `*` stays within a segment.
        assert_eq!(hf(&d, &["*/package-lock.json"]), expect(&["a lock"]));
        // A directory takes its files, dotfiles too; `!` excludes; the last match decides.
        assert_eq!(hf(&d, &["src"]), expect(&["dot", "fn main"]));
        assert_eq!(hf(&d, &["src", "!src/.hidden"]), expect(&["fn main"]));
        assert_eq!(hf(&d, &["**/package-lock.json\n!a/**\na/b/package-lock.json"]), expect(&["b lock", "root lock"]));
        // Several arguments, comments and blank lines; ./ and absolute paths inside the workspace.
        assert_eq!(hf(&d, &["# lock files", "", "./Cargo.lock", &format!("{}/src/main.rs", d.canonicalize().unwrap().display())]), expect(&["cargo", "fn main"]));
        // Classes and ?.
        assert_eq!(hf(&d, &["a/b/[cx].tx?"]), expect(&["c"]));
        assert_eq!(hf(&d, &["a/b/[!c].txt"]), "");
        // Nothing matches: the empty string.
        assert_eq!(hf(&d, &["*.nope"]), "");
        assert_eq!(hf(&d, &[]), "");
        // Outside the workspace: an error.
        assert!(hash_files(&d, &["../x".into()]).is_err());
        assert!(hash_files(&d, &["/etc/passwd".into()]).is_err());
        fs::remove_dir_all(&d).unwrap();
    }
}
