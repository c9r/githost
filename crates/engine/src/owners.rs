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
pub fn glob(p: &str, s: &str, b: &mut Budget) -> bool {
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

/// Paths named in a set's or the unowned `sample`, at most.
pub const SAMPLE: usize = 3;

/// One distinct owner set: the first line that decided a path for it, its owners, how many of
/// the paths looked at it decides, and the first `SAMPLE` of them (in diff order).
#[derive(Debug, Clone, PartialEq)]
pub struct Set {
    pub pattern: String,
    pub owners: Vec<String>,
    pub paths: usize,
    pub sample: Vec<String>,
}

/// What one pass decided: the sets, the paths no line gives an owner (no line matches, or the
/// last one that matches names no owners) with their first `SAMPLE`, and how many paths were
/// looked at.
#[derive(Debug, Default, PartialEq)]
pub struct Decided {
    pub sets: Vec<Set>,
    pub unowned: usize,
    pub unowned_sample: Vec<String>,
    pub looked: usize,
}

/// The deciding rule for each path, reduced to the distinct non-empty owner sets with the paths
/// each decides, and the paths with no owner. Stops when `b` runs out (`b.spent()`: the result
/// is partial, and the path being matched then is in no count).
pub fn owner_sets<'a>(rules: &[Rule], paths: impl Iterator<Item = &'a str>, b: &mut Budget) -> Decided {
    let mut d = Decided::default();
    for p in paths {
        if b.spent() {
            break;
        }
        d.looked += 1;
        let r = rules.iter().rev().find(|r| r.matches(p, b));
        if b.spent() {
            break; // the match found may not be the last one
        }
        let Some(r) = r.filter(|r| !r.owners.is_empty()) else {
            d.unowned += 1;
            if d.unowned_sample.len() < SAMPLE {
                d.unowned_sample.push(p.to_owned());
            }
            continue;
        };
        let mut owners = r.owners.clone();
        owners.sort();
        owners.dedup();
        let i = match d.sets.iter().position(|s| s.owners == owners) {
            Some(i) => i,
            None => {
                d.sets.push(Set { pattern: r.pattern.clone(), owners, paths: 0, sample: Vec::new() });
                d.sets.len() - 1
            }
        };
        let s = &mut d.sets[i];
        s.paths += 1;
        if s.sample.len() < SAMPLE {
            s.sample.push(p.to_owned());
        }
    }
    d
}

/// `{file, sets: [{pattern, owners, paths, sample}], unowned, unowned_sample, paths, truncated}`
/// for merging `head` into `base`: the
/// CODEOWNERS at `base`, and every path changed between merge-base(base, head) and `head`.
/// `file: null` (and no sets) when the base has no CODEOWNERS.
pub fn for_merge(g: &gix::Repository, base: ObjectId, head: ObjectId, changed: Option<&[String]>) -> Res<Value> {
    let root = g.find_commit(base)?.tree()?;
    let mut found = None;
    for loc in LOCATIONS {
        if let Some(e) = root.lookup_entry_by_path(loc)?
            && e.mode().is_blob() {
                found = Some((loc, e.object_id()));
                break;
            }
    }
    let Some((file, id)) = found else { return Ok(json!({"file": null, "sets": [], "unowned": 0, "unowned_sample": [], "paths": 0, "truncated": false})) };
    let data = g.find_blob(id)?.data.clone();
    if data.len() > MAX_FILE {
        return Ok(json!({"file": file, "sets": [], "unowned": 0, "unowned_sample": [], "paths": 0, "truncated": false, "error": "it is over 3 MB"}));
    }
    let rules = parse(&String::from_utf8_lossy(&data));
    let owned;
    let paths: &[String] = match changed {
        Some(p) => p,
        None => {
            owned = changed_paths(g, base, head, MAX_PATHS)?;
            &owned
        }
    };
    let (d, truncated) = decide(&rules, paths.iter().map(String::as_str), MAX_PATHS, MAX_STEPS);
    let sets: Vec<Value> = d.sets.into_iter().map(|s| json!({"pattern": s.pattern, "owners": s.owners, "paths": s.paths, "sample": s.sample})).collect();
    Ok(json!({"file": file, "sets": sets, "unowned": d.unowned, "unowned_sample": d.unowned_sample, "paths": d.looked, "truncated": truncated}))
}

/// Every path changed between merge-base(base, head) and `head`, in path order: what a pull request
/// of `head` into `base` changes (a rename counts both its paths). Stops one past `max`, so a
/// caller sees `len() > max` when there are more. The pull request's own paths, for code owners and
/// for overlap (the gateway's branch_paths once a pull request states its base).
pub fn changed_paths(g: &gix::Repository, base: ObjectId, head: ObjectId, max: usize) -> Res<Vec<String>> {
    Ok(changed_paths_from(g, base, head, max)?.0)
}

/// changed_paths, with the merge base they're from (None: the two share no commit, and the paths
/// are every file of `head`).
pub fn changed_paths_from(g: &gix::Repository, base: ObjectId, head: ObjectId, max: usize) -> Res<(Vec<String>, Option<ObjectId>)> {
    // Through compare's caps: past them, compare's message as the error.
    let from = super::code::merge_base(g, base, head).map_err(|v| v["error"].as_str().unwrap_or("Timeout").to_owned())?;
    Ok((paths_between(g, from, head, max)?, from))
}

/// Every path that differs between two commits, in path order, stopping as changed_paths does. From
/// None, every path of `head`.
pub(crate) fn paths_between(g: &gix::Repository, from: Option<ObjectId>, head: ObjectId, max: usize) -> Res<Vec<String>> {
    let old = match from {
        Some(c) => Some(g.find_commit(c)?.tree()?),
        None => None,
    };
    let new = g.find_commit(head)?.tree()?;
    let mut paths: Vec<String> = Vec::new();
    use gix::object::tree::diff::ChangeDetached as C;
    for c in g.diff_tree_to_tree(old.as_ref(), Some(&new), None)? {
        if paths.len() > max {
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
    // In path order, so each sample is the first paths of its area as a reader would list them
    // (the diff walks trees breadth-first).
    paths.sort_unstable();
    Ok(paths)
}

/// Owner sets for `paths`, within the caps: at most `max_paths` paths, `steps` glob steps and
/// MAX_SETS sets. Hitting any is `truncated` (with the sets found so far), which the gate treats
/// as unmet: a partial answer never satisfies require_code_owner_reviews. The counts are of the
/// paths decided before a cap was hit, so when truncated they're lower bounds, and the paths of
/// the sets past MAX_SETS are in no count shown.
pub fn decide<'a>(rules: &[Rule], paths: impl Iterator<Item = &'a str>, max_paths: usize, steps: u64) -> (Decided, bool) {
    let mut paths = paths.peekable();
    let mut b = Budget::new(steps);
    let mut d = owner_sets(rules, paths.by_ref().take(max_paths), &mut b);
    let truncated = paths.peek().is_some() || b.spent() || d.sets.len() > MAX_SETS;
    d.sets.truncate(MAX_SETS);
    (d, truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owners_of(text: &str, path: &str) -> Vec<String> {
        let rules = parse(text);
        rules.iter().rev().find(|r| r.matches(path, &mut Budget::new(MAX_STEPS))).map(|r| r.owners.clone()).unwrap_or_default()
    }

    #[test]
    fn changed_paths_say_when_there_is_no_merge_base() {
        let r = crate::merge::tests::Repo::new("owners-unrelated");
        let base = r.commit("a.md", "a", "base");
        let b = r.commit("b.md", "b", "b");
        r.git(&["checkout", "-q", "--orphan", "other"]);
        let other = r.commit("c.md", "c", "another history");
        let g = r.open();
        assert_eq!(changed_paths_from(&g, base, b, MAX_PATHS).unwrap(), (vec!["b.md".to_owned()], Some(base)));
        // No commit in common: every file of the head, and no base to say they're its change.
        let (paths, from) = changed_paths_from(&g, base, other, MAX_PATHS).unwrap();
        assert_eq!(from, None);
        assert_eq!(paths, ["a.md", "b.md", "c.md"]);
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
        let d = owner_sets(&rules, ["x.rs", "y.rs", "a.md", "vendor/lib.c"].into_iter(), &mut Budget::new(MAX_STEPS));
        assert_eq!(d.looked, 4);
        assert_eq!(d.sets.iter().map(|s| s.owners.clone()).collect::<Vec<_>>(), vec![vec!["a".to_string()], vec!["b".to_string(), "c".to_string()]]);
        assert_eq!((d.unowned, d.unowned_sample.as_slice()), (1, ["vendor/lib.c".to_string()].as_slice()));
    }

    #[test]
    fn step_budget_stops_backtracking_and_says_so() {
        // Many stars against a long path that never matches: exponential without the cap.
        let rules = parse(&format!("{} @a\n", "*a".repeat(30) + "b"));
        let long = "a".repeat(200);
        let mut b = Budget::new(100_000);
        let d = owner_sets(&rules, std::iter::once(long.as_str()), &mut b);
        assert!(b.spent());
        assert!(d.sets.is_empty());
        assert_eq!(d.looked, 1);
        assert_eq!(d.unowned, 0); // undecided, so in no count
        // Plenty of budget: an ordinary match spends little and isn't partial.
        let mut b = Budget::new(MAX_STEPS);
        let d = owner_sets(&parse("*.rs @a\n"), ["src/x.rs"].into_iter(), &mut b);
        assert!(!b.spent());
        assert_eq!(d.sets.len(), 1);
    }

    #[test]
    fn path_cap_truncates() {
        let rules = parse("* @a\n");
        let paths: Vec<String> = (0..10).map(|i| format!("f{i}")).collect();
        let (d, truncated) = decide(&rules, paths.iter().map(String::as_str), 9, MAX_STEPS);
        assert_eq!((d.sets.len(), d.looked, d.sets[0].paths, truncated), (1, 9, 9, true));
        let (d, truncated) = decide(&rules, paths.iter().map(String::as_str), 10, MAX_STEPS);
        assert_eq!((d.looked, d.sets[0].paths, truncated), (10, 10, false));
        // Too many sets is truncated too.
        let text: String = (0..=MAX_SETS).map(|i| format!("f{i} @o{i}\n")).collect();
        let paths: Vec<String> = (0..=MAX_SETS).map(|i| format!("f{i}")).collect();
        let (d, truncated) = decide(&parse(&text), paths.iter().map(String::as_str), MAX_PATHS, MAX_STEPS);
        assert_eq!((d.sets.len(), truncated), (MAX_SETS, true));
    }

    #[test]
    fn counts_and_samples() {
        // Two lines with the same owners are one set (the first line names it); a line with no
        // owners and a path no line matches are both unowned.
        let rules = parse("/src/ @planner @rhea\n*.css @rhea @planner\n/docs/ @docs\n/docs/vendor/\n");
        let paths = ["src/a.ts", "src/b.ts", "web/x.css", "src/c.ts", "src/d.ts", "docs/x.md", "docs/vendor/y", "README.md", "LICENSE", "Makefile"];
        let (d, truncated) = decide(&rules, paths.into_iter(), MAX_PATHS, MAX_STEPS);
        assert!(!truncated);
        let s = |p: &[&str]| p.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(d.sets, vec![
            Set { pattern: "/src/".into(), owners: s(&["planner", "rhea"]), paths: 5, sample: s(&["src/a.ts", "src/b.ts", "web/x.css"]) },
            Set { pattern: "/docs/".into(), owners: s(&["docs"]), paths: 1, sample: s(&["docs/x.md"]) },
        ]);
        assert_eq!((d.unowned, d.unowned_sample), (4, s(&["docs/vendor/y", "README.md", "LICENSE"])));
        assert_eq!(d.looked, 10);
    }
}
