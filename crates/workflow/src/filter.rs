//! `on:` filters: GitHub's filter-pattern globs and the push / pull_request trigger rules.

use super::{PrFilter, RefFilter, Triggers};
use regex::Regex;

/// One filter pattern: `*` (not `/`), `**` (anything), `?` (zero or one of the preceding
/// character), `+` (one or more of it), `[a-z]` classes, `\` escapes, and a leading `!` negating.
#[derive(Debug, Clone)]
pub struct Glob {
    pub negated: bool,
    re: Regex,
}

impl Glob {
    pub fn new(pattern: &str) -> Result<Glob, String> {
        let (negated, p) = match pattern.strip_prefix('!') {
            Some(rest) => (true, rest),
            None => (false, pattern),
        };
        if p.is_empty() {
            return Err(format!("empty pattern {pattern:?}"));
        }
        let c: Vec<char> = p.chars().collect();
        let mut re = String::from("^");
        let mut i = 0;
        // Whether the last thing emitted is one atom a quantifier may follow.
        let mut atom = false;
        while i < c.len() {
            match c[i] {
                '\\' => {
                    let Some(&n) = c.get(i + 1) else { return Err(format!("pattern {pattern:?} ends with '\\'")) };
                    re.push_str(&regex::escape(&n.to_string()));
                    i += 2;
                    atom = true;
                    continue;
                }
                '*' if c.get(i + 1) == Some(&'*') => {
                    re.push_str(".*");
                    i += 2;
                    atom = false;
                    continue;
                }
                '*' => {
                    re.push_str("[^/]*");
                    atom = false;
                }
                '?' | '+' => {
                    if !atom {
                        return Err(format!("in pattern {pattern:?}, '{}' must follow a character (it repeats the one before it); escape it as '\\{}'", c[i], c[i]));
                    }
                    re.push(c[i]);
                    atom = false;
                }
                '[' => {
                    let Some(end) = c[i + 1..].iter().position(|&x| x == ']') else { return Err(format!("unclosed '[' in pattern {pattern:?}")) };
                    let body: String = c[i + 1..i + 1 + end].iter().collect();
                    if body.is_empty() {
                        return Err(format!("empty [] in pattern {pattern:?}"));
                    }
                    re.push('[');
                    for ch in body.chars() {
                        if matches!(ch, '\\' | '[' | ']' | '&' | '~' | '^') {
                            re.push('\\');
                        }
                        re.push(ch);
                    }
                    re.push(']');
                    i += end + 2;
                    atom = true;
                    continue;
                }
                ch => {
                    re.push_str(&regex::escape(&ch.to_string()));
                    atom = true;
                }
            }
            i += 1;
        }
        re.push('$');
        Ok(Glob { negated, re: Regex::new(&re).map_err(|e| format!("pattern {pattern:?}: {e}"))? })
    }

    pub fn is_match(&self, s: &str) -> bool {
        self.re.is_match(s)
    }
}

/// Patterns in order: the last one that matches decides (a `!` match excludes).
pub fn matches_any(patterns: &[String], s: &str) -> bool {
    let mut hit = false;
    for p in patterns {
        if let Ok(g) = Glob::new(p)
            && g.is_match(s)
        {
            hit = !g.negated;
        }
    }
    hit
}

/// What happened, as far as `on:` filters care.
#[derive(Debug, Clone, Default)]
pub struct Event<'a> {
    /// push, pull_request or workflow_dispatch.
    pub name: &'a str,
    /// The pushed ref (push) or the base branch's ref (pull_request).
    pub git_ref: &'a str,
    /// Files changed; `None` when unknown, in which case path filters pass.
    pub changed: Option<&'a [String]>,
    /// pull_request activity type (opened, synchronize, ...).
    pub action: Option<&'a str>,
}

fn refs_pass(f: &RefFilter, git_ref: &str, allow_tags: bool) -> bool {
    if let Some(branch) = git_ref.strip_prefix("refs/heads/") {
        let branch_filters = f.branches.is_some() || f.branches_ignore.is_some();
        let tag_filters = f.tags.is_some() || f.tags_ignore.is_some();
        if tag_filters && !branch_filters {
            return false;
        }
        if let Some(b) = &f.branches {
            return matches_any(b, branch);
        }
        if let Some(b) = &f.branches_ignore {
            return !matches_any(b, branch);
        }
        true
    } else if let Some(tag) = git_ref.strip_prefix("refs/tags/") {
        if !allow_tags {
            return false;
        }
        let branch_filters = f.branches.is_some() || f.branches_ignore.is_some();
        let tag_filters = f.tags.is_some() || f.tags_ignore.is_some();
        if branch_filters && !tag_filters {
            return false;
        }
        if let Some(t) = &f.tags {
            return matches_any(t, tag);
        }
        if let Some(t) = &f.tags_ignore {
            return !matches_any(t, tag);
        }
        true
    } else {
        false
    }
}

fn paths_pass(f: &RefFilter, changed: Option<&[String]>) -> bool {
    let Some(files) = changed else { return true };
    if let Some(p) = &f.paths {
        return files.iter().any(|file| matches_any(p, file));
    }
    if let Some(p) = &f.paths_ignore {
        return files.iter().any(|file| !matches_any(p, file));
    }
    true
}

/// Whether the workflow's `on:` triggers for this event.
pub fn triggers(t: &Triggers, ev: &Event<'_>) -> bool {
    match ev.name {
        "push" => match &t.push {
            Some(f) => refs_pass(f, ev.git_ref, true) && (ev.git_ref.starts_with("refs/tags/") || paths_pass(f, ev.changed)),
            None => false,
        },
        "pull_request" | "pull_request_target" => match if ev.name == "pull_request" { &t.pull_request } else { &t.pull_request_target } {
            Some(PrFilter { types, refs }) => {
                let action = ev.action.unwrap_or("synchronize");
                let type_ok = match types {
                    Some(ts) => ts.iter().any(|t| t == action),
                    None => matches!(action, "opened" | "synchronize" | "reopened"),
                };
                let base = if ev.git_ref.starts_with("refs/") { ev.git_ref.to_string() } else { format!("refs/heads/{}", ev.git_ref) };
                type_ok && refs_pass(refs, &base, false) && paths_pass(refs, ev.changed)
            }
            None => false,
        },
        // GitHub runs workflows only for checks_requested; branch filters match the base branch.
        "merge_group" => match &t.merge_group {
            Some(PrFilter { refs, .. }) => {
                let base = if ev.git_ref.starts_with("refs/") { ev.git_ref.to_string() } else { format!("refs/heads/{}", ev.git_ref) };
                ev.action.is_none_or(|a| a == "checks_requested") && refs_pass(refs, &base, false)
            }
            None => false,
        },
        "workflow_dispatch" => t.workflow_dispatch.is_some(),
        // Every type by default, as on GitHub; an event without one starts nothing.
        "release" => match (&t.release, ev.action) {
            (Some(Some(types)), Some(a)) => types.iter().any(|t| t == a),
            (Some(None), Some(_)) => true,
            _ => false,
        },
        _ => false,
    }
}

/// Whether evaluating the triggers needs the list of changed files.
pub fn needs_paths(t: &Triggers, event: &str) -> bool {
    let f = match event {
        "push" => t.push.as_ref(),
        "pull_request" => t.pull_request.as_ref().map(|p| &p.refs),
        "pull_request_target" => t.pull_request_target.as_ref().map(|p| &p.refs),
        _ => None,
    };
    f.is_some_and(|f| f.paths.is_some() || f.paths_ignore.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn g(p: &str, s: &str) -> bool {
        let g = Glob::new(p).unwrap();
        g.is_match(s)
    }

    #[test]
    fn globs() {
        assert!(g("feature/*", "feature/my-branch"));
        assert!(!g("feature/*", "feature/your/branch"));
        assert!(g("feature/**", "feature/your/branch"));
        assert!(g("main", "main"));
        assert!(!g("main", "mainline"));
        assert!(g("v2*", "v2.0.0"));
        assert!(g("v[12].[0-9]+.[0-9]+", "v1.10.1"));
        assert!(!g("v[12].[0-9]+.[0-9]+", "v3.1.1"));
        assert!(g("*.jsx?", "page.js"));
        assert!(g("*.jsx?", "page.jsx"));
        assert!(!g("*.jsx?", "dir/page.jsx"));
        assert!(g("**.js", "a/b/c.js"));
        assert!(g("docs/**", "docs/a/b.md"));
        assert!(g("**/docs/**", "a/docs/b.md"));
        assert!(g("*", "README.md"));
        assert!(!g("*", "src/a.rs"));
        assert!(g("**", "src/a.rs"));
        assert!(g("\\*.md", "*.md"));
        assert!(!g("\\*.md", "a.md"));
        assert!(g("releases/**-alpha", "releases/beta/3-alpha"));
        assert!(Glob::new("?x").is_err());
        assert!(Glob::new("a[").is_err());
        assert!(Glob::new("!").is_err());
        assert!(Glob::new("!main").unwrap().negated);
    }

    #[test]
    fn negation_order() {
        let p: Vec<String> = ["releases/**", "!releases/**-alpha"].iter().map(|s| s.to_string()).collect();
        assert!(matches_any(&p, "releases/10"));
        assert!(!matches_any(&p, "releases/10-alpha"));
        let p: Vec<String> = ["sub-project/**", "!sub-project/docs/**", "sub-project/docs/keep.md"].iter().map(|s| s.to_string()).collect();
        assert!(matches_any(&p, "sub-project/docs/keep.md"));
        assert!(!matches_any(&p, "sub-project/docs/other.md"));
    }

    fn strs(v: &[&str]) -> Option<Vec<String>> {
        Some(v.iter().map(|s| s.to_string()).collect())
    }

    #[test]
    fn push_rules() {
        let mut t = Triggers { push: Some(RefFilter::default()), ..Default::default() };
        let ev = |r: &'static str| Event { name: "push", git_ref: r, ..Default::default() };
        assert!(triggers(&t, &ev("refs/heads/main")));
        assert!(triggers(&t, &ev("refs/tags/v1")));
        assert!(!triggers(&t, &Event { name: "pull_request", git_ref: "main", ..Default::default() }));
        t.push = Some(RefFilter { branches: strs(&["main"]), ..Default::default() });
        assert!(triggers(&t, &ev("refs/heads/main")));
        assert!(!triggers(&t, &ev("refs/heads/dev")));
        assert!(!triggers(&t, &ev("refs/tags/v1")), "branches only: tags don't trigger");
        t.push = Some(RefFilter { tags: strs(&["v*"]), ..Default::default() });
        assert!(triggers(&t, &ev("refs/tags/v1")));
        assert!(!triggers(&t, &ev("refs/heads/main")), "tags only: branches don't trigger");
        t.push = Some(RefFilter { branches_ignore: strs(&["wip/**"]), ..Default::default() });
        assert!(triggers(&t, &ev("refs/heads/main")));
        assert!(!triggers(&t, &ev("refs/heads/wip/x/y")));
        t.push = Some(RefFilter { paths: strs(&["src/**"]), ..Default::default() });
        let files = vec!["README.md".to_string()];
        assert!(!triggers(&t, &Event { name: "push", git_ref: "refs/heads/main", changed: Some(&files), ..Default::default() }));
        assert!(triggers(&t, &Event { name: "push", git_ref: "refs/tags/v1", changed: Some(&files), ..Default::default() }), "paths aren't evaluated for tags");
        let files2 = vec!["README.md".to_string(), "src/a.rs".to_string()];
        assert!(triggers(&t, &Event { name: "push", git_ref: "refs/heads/main", changed: Some(&files2), ..Default::default() }));
        t.push = Some(RefFilter { paths_ignore: strs(&["docs/**", "*.md"]), ..Default::default() });
        assert!(!triggers(&t, &Event { name: "push", git_ref: "refs/heads/main", changed: Some(&files), ..Default::default() }));
        assert!(triggers(&t, &Event { name: "push", git_ref: "refs/heads/main", changed: Some(&files2), ..Default::default() }));
        assert!(needs_paths(&t, "push"));
        assert!(!needs_paths(&t, "pull_request"));
    }

    #[test]
    fn pull_request_rules() {
        let mut t = Triggers { pull_request: Some(PrFilter::default()), ..Default::default() };
        let ev = |base: &'static str, action: Option<&'static str>| Event { name: "pull_request", git_ref: base, action, ..Default::default() };
        assert!(triggers(&t, &ev("main", None)));
        assert!(triggers(&t, &ev("main", Some("opened"))));
        assert!(!triggers(&t, &ev("main", Some("closed"))));
        t.pull_request = Some(PrFilter { types: strs(&["closed"]), refs: RefFilter { branches: strs(&["main"]), ..Default::default() } });
        assert!(triggers(&t, &ev("refs/heads/main", Some("closed"))));
        assert!(!triggers(&t, &ev("dev", Some("closed"))));
        assert!(!triggers(&t, &ev("main", Some("opened"))));
        let d = Triggers { workflow_dispatch: Some(Default::default()), ..Default::default() };
        assert!(triggers(&d, &Event { name: "workflow_dispatch", ..Default::default() }));
        assert!(!triggers(&d, &ev("main", None)));
    }

    #[test]
    fn pull_request_target_rules() {
        let t = Triggers { pull_request_target: Some(PrFilter { types: None, refs: RefFilter { branches: strs(&["main"]), ..Default::default() } }), ..Default::default() };
        let ev = |name: &'static str, base: &'static str, action: Option<&'static str>| Event { name, git_ref: base, action, ..Default::default() };
        assert!(triggers(&t, &ev("pull_request_target", "main", Some("opened"))));
        assert!(!triggers(&t, &ev("pull_request_target", "main", Some("closed"))));
        assert!(!triggers(&t, &ev("pull_request_target", "dev", None)));
        // Each event answers to its own key only.
        assert!(!triggers(&t, &ev("pull_request", "main", None)));
        let p = Triggers { pull_request: Some(PrFilter::default()), ..Default::default() };
        assert!(!triggers(&p, &ev("pull_request_target", "main", None)));
    }

    #[test]
    fn merge_group_rules() {
        let mut t = Triggers { merge_group: Some(PrFilter::default()), ..Default::default() };
        let ev = |base: &'static str| Event { name: "merge_group", git_ref: base, ..Default::default() };
        assert!(triggers(&t, &ev("refs/heads/main")));
        assert!(!triggers(&t, &Event { name: "merge_group", git_ref: "refs/heads/main", action: Some("destroyed"), ..Default::default() }));
        t.merge_group = Some(PrFilter { types: None, refs: RefFilter { branches: strs(&["main"]), ..Default::default() } });
        assert!(triggers(&t, &ev("refs/heads/main")));
        assert!(!triggers(&t, &ev("refs/heads/dev")));
        assert!(!triggers(&Triggers { pull_request: Some(PrFilter::default()), ..Default::default() }, &ev("refs/heads/main")));
    }

    #[test]
    fn release_rules() {
        let ev = |action: Option<&'static str>| Event { name: "release", git_ref: "refs/tags/v1", action, ..Default::default() };
        let every = Triggers { release: Some(None), ..Default::default() };
        assert!(triggers(&every, &ev(Some("published"))));
        assert!(triggers(&every, &ev(Some("deleted"))));
        assert!(!triggers(&every, &ev(None)));
        let some = Triggers { release: Some(strs(&["released"])), ..Default::default() };
        assert!(triggers(&some, &ev(Some("released"))));
        assert!(!triggers(&some, &ev(Some("published"))));
        assert!(!triggers(&Triggers { push: Some(RefFilter::default()), ..Default::default() }, &ev(Some("published"))));
    }
}
