//! Code owners (GitHub's CODEOWNERS): which owners a pull request's changes need a review from.
//!
//! The file is the first of `.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS` at the base.
//! Each line is a pattern and its owners (`@user`, `@org/team`; e-mail owners are ignored: an
//! account here is a login); the last line that matches a path decides its owners, and a line
//! with no owners leaves its paths unowned. Patterns follow GitHub's subset of gitignore: `*`,
//! `**`, `?`, a leading or inner `/` anchors to the root, a trailing `/` means a directory and
//! everything in it, a pattern without `/` matches at any depth; `!` and `[ ]` aren't supported
//! (such lines are skipped, as GitHub skips them).
//!
//! What crosses back to the gateway is the distinct owner sets of the lines that decide some
//! changed path, never the paths, so the answer stays exact however large the diff is.

use gix::ObjectId;
use serde_json::{Value, json};

use super::Res;

/// Where GitHub looks, in its order.
pub const LOCATIONS: [&str; 3] = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
/// GitHub ignores a CODEOWNERS file over 3 MB.
const MAX_FILE: usize = 3 << 20;
/// Owner sets returned at most; past this, `truncated`.
pub const MAX_SETS: usize = 50;
/// Changed paths looked at at most; past this, `truncated` (the gate then blocks).
pub const MAX_PATHS: usize = 100_000;
/// Glob steps (pattern-position × path-position visits) for one pull request at most; `*` and
/// `**` backtrack, so a long file of starred patterns against a large diff is bounded here, and
/// running out is `truncated` too: the answer may be incomplete, so it never satisfies the gate.
pub const MAX_STEPS: u64 = 10_000_000;

/// Work left for one computation; `left == 0` means it ran out and the result is partial.
pub struct Budget {
    pub left: u64,
}

impl Budget {
    pub fn new(steps: u64) -> Self {
        Budget { left: steps }
    }
    pub fn spent(&self) -> bool {
        self.left == 0
    }
}

#[derive(Debug, Clone)]
pub struct Rule {
    pub pattern: String,
    anchored: bool,
    dir_only: bool,
    glob: String,
    pub owners: Vec<String>,
}

/// The rules of a CODEOWNERS file, in file order (invalid lines skipped).
pub fn parse(text: &str) -> Vec<Rule> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = strip_comment(raw);
        let mut words = line.split_whitespace();
        let Some(pat) = words.next() else { continue };
        let pat = pat.replace("\\#", "#");
        if pat.starts_with('!') || pat.contains('[') || pat.contains(']') {
            continue;
        }
        let owners: Vec<String> = words
            .filter(|w| w.starts_with('@') && w.len() > 1)
            .map(|w| w[1..].to_ascii_lowercase())
            .collect();
        let dir_only = pat.ends_with('/');
        let trimmed = pat.trim_end_matches('/');
        let anchored = pat.starts_with('/') || trimmed.trim_start_matches('/').contains('/');
        let glob = trimmed.trim_start_matches('/').to_owned();
        if glob.is_empty() && !pat.starts_with('/') {
            continue;
        }
        out.push(Rule { pattern: pat.clone(), anchored, dir_only, glob, owners });
    }
    out
}

/// A line without its comment: `#` starts one unless escaped (`\#`).
fn strip_comment(s: &str) -> &str {
    let b = s.as_bytes();
    for i in 0..b.len() {
        if b[i] == b'#' && (i == 0 || b[i - 1] != b'\\') {
            return &s[..i];
        }
    }
    s
}

impl Rule {
    /// Does this rule match `path` (a file, no leading slash)?
    pub fn matches(&self, path: &str, b: &mut Budget) -> bool {
        // "/" alone, or "*" / "**": everything.
        if self.glob.is_empty() {
            return true;
        }
        let starts: Vec<usize> = if self.anchored {
            vec![0]
        } else {
            std::iter::once(0).chain(path.match_indices('/').map(|(i, _)| i + 1)).collect()
        };
        for s in starts {
            let sub = &path[s..];
            // The pattern names the file itself, or a directory the file is in; GitHub's
            // `docs/*` is one level only (it doesn't take docs/a/ as a directory).
            if b.spent() {
                return false;
            }
            if !self.dir_only && glob(&self.glob, sub, b) {
                return true;
            }
            if self.glob.ends_with("/*") || self.glob == "*" {
                continue;
            }
            for (i, _) in sub.match_indices('/') {
                if glob(&self.glob, &sub[..i], b) {
                    return true;
                }
            }
        }
        false
    }
}

/// `*` (not across `/`), `**` (across), `?` (one character, not `/`). Each step spends one of
/// `b`; once it's spent, every match fails (the caller reports the result as truncated).
fn glob(p: &str, s: &str, b: &mut Budget) -> bool {
    fn go(p: &[u8], s: &[u8], b: &mut Budget) -> bool {
        if b.left == 0 {
            return false;
        }
        b.left -= 1;
        if p.is_empty() {
            return s.is_empty();
        }
        if p.starts_with(b"**/") {
            // Zero or more whole directories.
            let rest = &p[3..];
            return go(rest, s, b) || s.iter().enumerate().any(|(i, &c)| c == b'/' && go(rest, &s[i + 1..], b));
        }
        if p.starts_with(b"**") {
            // Anything, across directories ("a/**" is everything under a/).
            let rest = &p[2..];
            return (0..=s.len()).any(|i| go(rest, &s[i..], b));
        }
        match p[0] {
            b'*' => (0..=s.len()).take_while(|&i| i == 0 || s[i - 1] != b'/').any(|i| go(&p[1..], &s[i..], b)),
            b'?' => !s.is_empty() && s[0] != b'/' && go(&p[1..], &s[1..], b),
            c => !s.is_empty() && s[0] == c && go(&p[1..], &s[1..], b),
        }
    }
    go(p.as_bytes(), s.as_bytes(), b)
}

/// The deciding rule for each path, reduced to the distinct non-empty owner sets, and how many
/// paths were looked at. Stops when `b` runs out (`b.spent()`: the sets are partial).
pub fn owner_sets<'a>(rules: &[Rule], paths: impl Iterator<Item = &'a str>, b: &mut Budget) -> (Vec<(String, Vec<String>)>, usize) {
    let mut sets: Vec<(String, Vec<String>)> = Vec::new();
    let mut n = 0;
    for p in paths {
        if b.spent() {
            break;
        }
        n += 1;
        let Some(r) = rules.iter().rev().find(|r| r.matches(p, b)) else { continue };
        if b.spent() {
            break; // the match found may not be the last one
        }
        if r.owners.is_empty() {
            continue;
        }
        let mut owners = r.owners.clone();
        owners.sort();
        owners.dedup();
        if !sets.iter().any(|(_, o)| *o == owners) {
            sets.push((r.pattern.clone(), owners));
        }
    }
    (sets, n)
}

/// `{file, sets: [{pattern, owners}], paths, truncated}` for merging `head` into `base`: the
/// CODEOWNERS at `base`, and every path changed between merge-base(base, head) and `head`.
/// `file: null` (and no sets) when the base has no CODEOWNERS.
pub fn for_merge(g: &gix::Repository, base: ObjectId, head: ObjectId) -> Res<Value> {
    let root = g.find_commit(base)?.tree()?;
    let mut found = None;
    for loc in LOCATIONS {
        if let Some(e) = root.lookup_entry_by_path(loc)? {
            if e.mode().is_blob() {
                found = Some((loc, e.object_id()));
                break;
            }
        }
    }
    let Some((file, id)) = found else { return Ok(json!({"file": null, "sets": [], "paths": 0, "truncated": false})) };
    let data = g.find_blob(id)?.data.clone();
    if data.len() > MAX_FILE {
        return Ok(json!({"file": file, "sets": [], "paths": 0, "truncated": false, "error": "CODEOWNERS is over 3 MB: ignored"}));
    }
    let rules = parse(&String::from_utf8_lossy(&data));
    let from = g.merge_base(base, head).ok().flatten().map(|m| m.detach());
    let old = match from {
        Some(c) => Some(g.find_commit(c)?.tree()?),
        None => None,
    };
    let new = g.find_commit(head)?.tree()?;
    let mut paths: Vec<String> = Vec::new();
    use gix::object::tree::diff::ChangeDetached as C;
    for c in g.diff_tree_to_tree(old.as_ref(), Some(&new), None)? {
        if paths.len() > MAX_PATHS {
            break; // one over is enough to know it's truncated
        }
        if c.entry_mode().is_tree() {
            continue;
        }
        match c {
            C::Rewrite { source_location, location, .. } => {
                paths.push(source_location.to_string());
                paths.push(location.to_string());
            }
            C::Addition { location, .. } | C::Deletion { location, .. } | C::Modification { location, .. } => paths.push(location.to_string()),
        }
    }
    let (sets, n, truncated) = decide(&rules, paths.iter().map(String::as_str), MAX_PATHS, MAX_STEPS);
    let sets: Vec<Value> = sets.into_iter().map(|(p, o)| json!({"pattern": p, "owners": o})).collect();
    Ok(json!({"file": file, "sets": sets, "paths": n, "truncated": truncated}))
}

/// Owner sets for `paths`, within the caps: at most `max_paths` paths, `steps` glob steps and
/// MAX_SETS sets. Hitting any is `truncated` (with the sets found so far), which the gate treats
/// as unmet: a partial answer never satisfies require_code_owner_reviews.
pub fn decide<'a>(rules: &[Rule], paths: impl Iterator<Item = &'a str>, max_paths: usize, steps: u64) -> (Vec<(String, Vec<String>)>, usize, bool) {
    let mut paths = paths.peekable();
    let mut b = Budget::new(steps);
    let (mut sets, n) = owner_sets(rules, paths.by_ref().take(max_paths), &mut b);
    let truncated = paths.peek().is_some() || b.spent() || sets.len() > MAX_SETS;
    sets.truncate(MAX_SETS);
    (sets, n, truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owners_of(text: &str, path: &str) -> Vec<String> {
        let rules = parse(text);
        rules.iter().rev().find(|r| r.matches(path, &mut Budget::new(MAX_STEPS))).map(|r| r.owners.clone()).unwrap_or_default()
    }

    #[test]
    fn last_match_wins_and_patterns() {
        let f = "# owners\n* @all\n*.js @js-owner\n/build/logs/ @logs\ndocs/* @docs\napps/ @apps\n/scripts/ @scripts @Org/Ops\n**/logs @anylogs\nREADME.md\nfoo@example.com\n";
        assert_eq!(owners_of(f, "src/main.rs"), ["all"]);
        assert_eq!(owners_of(f, "src/app.js"), ["js-owner"]);
        assert_eq!(owners_of(f, "build/logs/a.txt"), ["anylogs"]); // the later **/logs wins
        assert_eq!(owners_of(f, "docs/getting-started.md"), ["docs"]);
        assert_eq!(owners_of(f, "docs/build-app/troubleshooting.md"), ["all"]); // docs/* is one level
        assert_eq!(owners_of(f, "apps/x/y.txt"), ["apps"]);
        assert_eq!(owners_of(f, "nested/apps/z"), ["apps"]); // no inner slash: any depth
        assert_eq!(owners_of(f, "scripts/run.sh"), ["scripts", "org/ops"]);
        assert_eq!(owners_of(f, "x/scripts/run.sh"), ["all"]); // anchored
        assert_eq!(owners_of(f, "deep/a/logs/b"), ["anylogs"]);
        assert!(owners_of(f, "README.md").is_empty()); // no owners: unowned
        assert!(owners_of(f, "sub/README.md").is_empty());
    }

    #[test]
    fn skipped_lines_comments_and_escapes() {
        let f = "!secret @a\n[ab].txt @b\n\\#notes @hash # trailing comment\n";
        assert_eq!(parse(f).len(), 1);
        assert_eq!(owners_of(f, "#notes"), ["hash"]);
        assert!(owners_of(f, "secret").is_empty());
    }

    #[test]
    fn globs() {
        assert!(glob("*.rs", "main.rs", &mut Budget::new(MAX_STEPS)));
        assert!(!glob("*.rs", "src/main.rs", &mut Budget::new(MAX_STEPS)));
        assert!(glob("src/**/*.rs", "src/main.rs", &mut Budget::new(MAX_STEPS)));
        assert!(glob("src/**/*.rs", "src/a/b/main.rs", &mut Budget::new(MAX_STEPS)));
        assert!(glob("**", "a/b/c", &mut Budget::new(MAX_STEPS)));
        assert!(glob("a/?.txt", "a/b.txt", &mut Budget::new(MAX_STEPS)));
        assert!(!glob("a/?.txt", "a/bc.txt", &mut Budget::new(MAX_STEPS)));
    }

    #[test]
    fn sets_are_distinct_and_unowned_paths_skipped() {
        let rules = parse("* @a\n*.md @b @c\n/vendor/\n");
        let (sets, n) = owner_sets(&rules, ["x.rs", "y.rs", "a.md", "vendor/lib.c"].into_iter(), &mut Budget::new(MAX_STEPS));
        assert_eq!(n, 4);
        assert_eq!(sets.iter().map(|(_, o)| o.clone()).collect::<Vec<_>>(), vec![vec!["a".to_string()], vec!["b".to_string(), "c".to_string()]]);
    }

    #[test]
    fn step_budget_stops_backtracking_and_says_so() {
        // Many stars against a long path that never matches: exponential without the cap.
        let rules = parse(&format!("{} @a\n", "*a".repeat(30) + "b"));
        let long = "a".repeat(200);
        let mut b = Budget::new(100_000);
        let (sets, n) = owner_sets(&rules, std::iter::once(long.as_str()), &mut b);
        assert!(b.spent());
        assert!(sets.is_empty());
        assert_eq!(n, 1);
        // Plenty of budget: an ordinary match spends little and isn't partial.
        let mut b = Budget::new(MAX_STEPS);
        let (sets, _) = owner_sets(&parse("*.rs @a\n"), ["src/x.rs"].into_iter(), &mut b);
        assert!(!b.spent());
        assert_eq!(sets.len(), 1);
    }

    #[test]
    fn path_cap_truncates() {
        let rules = parse("* @a\n");
        let paths: Vec<String> = (0..10).map(|i| format!("f{i}")).collect();
        let (sets, n, truncated) = decide(&rules, paths.iter().map(String::as_str), 9, MAX_STEPS);
        assert_eq!((sets.len(), n, truncated), (1, 9, true));
        let (_, n, truncated) = decide(&rules, paths.iter().map(String::as_str), 10, MAX_STEPS);
        assert_eq!((n, truncated), (10, false));
        // Too many sets is truncated too.
        let text: String = (0..=MAX_SETS).map(|i| format!("f{i} @o{i}\n")).collect();
        let paths: Vec<String> = (0..=MAX_SETS).map(|i| format!("f{i}")).collect();
        let (sets, _, truncated) = decide(&parse(&text), paths.iter().map(String::as_str), MAX_PATHS, MAX_STEPS);
        assert_eq!((sets.len(), truncated), (MAX_SETS, true));
    }
}
