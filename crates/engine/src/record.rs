//! The record summary (docs/API.md "Record"): what a program's repository says about itself, in
//! one answer the Repo DO stores and serves without calling the engine again. Computed after ref
//! updates (the Repo DO's alarm, coalesced), never on a read.
//!
//! `{head: ref|null, tips: [[name, oid]], prev: [[name, oid]]}` → `{githost, config, built_from,
//! ref, status, projects, notes, branches, branches_total, activity, for_you}`. Only a repository
//! with a `.githost/` folder on its default branch has a record: without one the answer is
//! `{githost: false}`. Its places come from `.githost/config` (config.rs): `status:` (a file, or
//! files tried in order) and `projects:` (folders). A missing key, or a config that doesn't parse,
//! leaves that section out (null): no defaults, no guessing. `tips` are the branches
//! (`refs/heads/*`); `prev` the tips the last summary was built from, so `for_you` scans only
//! what changed since. Commits are `{sha, subject, at, author: {name, email}, merge?}`; the
//! gateway maps authors to accounts.
//!
//! Every walk is bounded by a constant below, whatever the repository's size: the summary is a
//! view of recent work, and past a cap an answer is partial (`capped`, `truncated`, a null
//! `last`), never slow.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};

use gix::ObjectId;
use gix::bstr::{BString, ByteSlice};
use serde_json::{Value, json};

use super::{Res, config};

/// Branches listed, at most (the default first, then the most recently committed).
const MAX_BRANCHES: usize = 100;
/// Tips read at all; more are left out of everything.
const MAX_TIPS: usize = 10_000;
/// Ahead and behind stop counting here, per side: lower bounds past it (`capped`).
const MAX_COUNT: usize = 1_000;
/// Commits the default branch's walk reads (status, projects, notes).
const SCAN: usize = 3_000;
/// Projects listed (most recently changed first).
const PROJECTS: usize = 12;
/// A project's authors come from its last this-many commits, and at most PROJECT_AUTHORS of them.
const PROJECT_COMMITS: usize = 20;
const PROJECT_AUTHORS: usize = 5;
/// Notes come from the default branch's last this-many non-merge commits, at most NOTES paths.
const NOTE_COMMITS: usize = 20;
const NOTES: usize = 20;
/// Activity rows, and the commits the cross-branch walk reads for them.
const ACTIVITY: usize = 30;
const ACTIVITY_SCAN: usize = 2_000;
/// The status document's markdown, at most (`truncated` past it).
const STATUS_BYTES: usize = 64 * 1024;
/// A matched line or heading, at most (characters).
const LINE_CHARS: usize = 500;
/// A status line, at most (characters).
const STATUS_LINE: usize = 200;
/// Tree reads by all diffs together.
const TREE_BUDGET: usize = 20_000;
/// Files a commit's diff lists, at most.
const DIFF_FILES: usize = 300;
/// for_you: commits scanned per branch and in all, files per commit, matches per file and in all.
const SCAN_PER_BRANCH: usize = 20;
const SCAN_COMMITS: usize = 100;
const SCAN_FILES: usize = 20;
const MATCHES_PER_FILE: usize = 5;
const MATCHES: usize = 100;
/// Blobs larger than this aren't read for headings, status lines or matches.
const BLOB_MAX: u64 = 1 << 20;
/// Branches the record leaves out, as the Activity feed does (the merge queue's working refs).
const QUEUE: &str = "refs/heads/gh-readonly-queue/";
/// The phrases that ask the owner (design-director's list, exactly; lower case, typographic
/// apostrophes folded). Not "reserved" or "the owner's decision": here those describe, not ask.
const PHRASES: [&str; 5] = ["owner's call", "needs the owner", "waiting on the owner", "for the owner to decide", "reserved for the owner"];

pub fn record(g: &gix::Repository, o: &Value) -> Res<Value> {
    let pairs = |k: &str| -> Vec<(String, ObjectId)> {
        o.get(k)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|t| {
                let name = t.get(0)?.as_str()?;
                let id = ObjectId::from_hex(t.get(1)?.as_str()?.as_bytes()).ok()?;
                (name.starts_with("refs/heads/") && !name.starts_with(QUEUE)).then(|| (name.to_string(), id))
            })
            .take(MAX_TIPS)
            .collect()
    };
    let head_name = o.get("head").and_then(Value::as_str).map(str::to_string);
    let mut r = Rec { g, commits: HashMap::new(), budget: TREE_BUDGET };
    // Tips with their commit times; ones that don't read as commits are left out.
    let mut tips: Vec<(String, ObjectId, i64)> = Vec::new();
    for (name, id) in pairs("tips") {
        if let Ok(c) = g.find_commit(id) {
            tips.push((name, id, c.time().map(|t| t.seconds).unwrap_or(0)));
        }
    }
    let is_head = |n: &str| head_name.as_deref() == Some(n);
    tips.sort_by(|a, b| is_head(&b.0).cmp(&is_head(&a.0)).then(b.2.cmp(&a.2)).then(a.0.cmp(&b.0)));
    let head = tips.iter().find(|t| is_head(&t.0)).map(|t| t.1);
    let Some(head) = head else {
        return Ok(json!({"built_from": null, "ref": head_name, "status": null, "projects": [], "notes": [], "branches": [],
            "branches_total": tips.len(), "activity": r.activity(&tips, None, &HashSet::new())?, "for_you": []}));
    };

    // The places, from .githost/config at the default branch's tip.
    let root = r.tree_of(head)?;
    let Some((mode, githost_tree)) = r.entry(Some(root), ".githost")? else { return Ok(json!({"githost": false, "built_from": head.to_string()})) };
    if !mode.is_tree() {
        return Ok(json!({"githost": false, "built_from": head.to_string()}));
    }
    let parsed = match r.blob_at(head, ".githost/config")? {
        Some(b) => config::parse(&String::from_utf8_lossy(&b)),
        None => json!({"keys": {}, "builtins": {}, "warnings": []}),
    };
    let paths = |key: &str| -> Option<Vec<String>> { config::list(&parsed, key).map(|l| l.into_iter().map(|p| p.trim_matches('/').to_string()).filter(|p| !p.is_empty()).collect()) };
    // `status:` and `plan:` are file names (or lists, tried in order), at the root and in each project folder.
    let status_names = paths("status");
    let plan_names = paths("plan");
    let dirs = paths("projects");
    let status_path = r.first_file(head, "", status_names.as_deref().unwrap_or_default())?;
    let places = Places { status: status_path, status_names: status_names.clone().unwrap_or_default(), dirs: dirs.clone().unwrap_or_default() };
    let plan_names = plan_names.unwrap_or_default();
    let walk = r.default_walk(head, &places)?;
    let status = match &places.status {
        Some(p) => r.status(head, p, walk.status_last)?,
        None => Value::Null,
    };
    let tip_of: HashMap<&str, ObjectId> = tips.iter().map(|t| (t.0.as_str(), t.1)).collect();
    let mut projects = Vec::new();
    for p in walk.projects.iter().take(PROJECTS) {
        let branch_name = format!("refs/heads/project/{}", p.name);
        let branch = match tip_of.get(branch_name.as_str()) {
            Some(&tip) => {
                let (ahead, behind, capped) = r.ahead_behind(tip, head)?;
                let line = match r.first_file(tip, &p.path, &places.status_names)? { Some(f) => r.status_line(tip, &f)?, None => None };
                json!({"name": format!("project/{}", p.name), "sha": tip.to_string(), "ahead": ahead, "behind": behind, "capped": capped,
                    "last": r.commit(tip)?, "status_line": line})
            }
            None => Value::Null,
        };
        let authors: Vec<Value> = p.authors.iter().map(|(n, e)| json!({"name": n, "email": e})).collect();
        let line = match r.first_file(head, &p.path, &places.status_names)? { Some(f) => r.status_line(head, &f)?, None => None };
        projects.push(json!({"name": p.name, "path": p.path, "status_line": line, "plan": r.plan(head, &p.path, &plan_names)?,
            "last": match p.last { Some(id) => r.commit(id)?, None => Value::Null }, "authors": authors, "branch": branch}));
    }
    let mut branches = Vec::new();
    for (name, tip, _) in tips.iter().take(MAX_BRANCHES) {
        let (ahead, behind, capped) = r.ahead_behind(*tip, head)?;
        branches.push(json!({"name": name.trim_start_matches("refs/heads/"), "sha": tip.to_string(), "ahead": ahead, "behind": behind,
            "capped": capped, "last": r.commit(*tip)?}));
    }
    let prev: HashMap<String, ObjectId> = pairs("prev").into_iter().collect();
    let (for_you, for_you_gone) = r.for_you(&tips, head, head_name.as_deref().unwrap_or(""), &prev, &places)?;
    let activity = r.activity(&tips, head_name.as_deref(), &walk.on_default)?;
    let mut notes = Vec::new();
    for (path, id) in walk.notes {
        notes.push(json!({"path": path, "project": places.project_of(&path), "heading": r.heading(head, &path)?, "last": r.commit(id)?}));
    }
    let plan = r.plan(head, "", &plan_names)?;
    let config = json!({"tree": githost_tree.to_string(), "parsed": parsed, "status": status_names, "projects": dirs});
    Ok(json!({"githost": true, "config": config, "built_from": head.to_string(), "ref": head_name, "status": status, "plan": plan,
        "projects": if dirs.is_some() { json!(projects) } else { Value::Null }, "notes": notes,
        "branches": branches, "branches_total": tips.len(), "activity": activity, "for_you": for_you, "for_you_gone": for_you_gone}))
}

/// Where the record's files are (.githost/config), with folders' slashes trimmed.
struct Places {
    /// The status document: the first `status:` path that is a file at the tip.
    status: Option<String>,
    /// `status:` names: each project's status file is the first of them it has.
    status_names: Vec<String>,
    /// `projects:` folders.
    dirs: Vec<String>,
}

impl Places {
    /// `<dir>/<name>/…` → name, for a `projects:` folder.
    fn project_of<'p>(&self, path: &'p str) -> Option<&'p str> {
        self.dirs.iter().find_map(|d| {
            let rest = path.strip_prefix(d.as_str())?.strip_prefix('/')?;
            let (name, rest) = rest.split_once('/')?;
            (!rest.is_empty()).then_some(name)
        })
    }

    /// A status file: the status document, or any file with a `status:` name (projects' and others').
    fn is_status(&self, path: &str) -> bool {
        let base = path.rsplit('/').next().unwrap_or(path);
        self.status.as_deref() == Some(path) || self.status_names.iter().any(|n| n == path || n == base)
    }
}

/// A line wholly in emphasis or parentheses: `*…*`, `_…_`, `**…**`, `(…)`, `*(…)*`.
fn byline(l: &str) -> bool {
    let inner = l.trim_matches(|c| c == '*' || c == '_');
    let emphasized = inner.len() < l.len() && l.len() - inner.len() >= 2 && l.starts_with(['*', '_']) && l.ends_with(['*', '_']);
    let parens = inner.starts_with('(') && inner.ends_with(')');
    !inner.is_empty() && (emphasized || parens)
}

fn truncate(s: &str, n: usize) -> String {
    match s.char_indices().nth(n) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

type Entry = (BString, gix::objs::tree::EntryMode, ObjectId);
/// A file two trees differ in: (path, new blob, old blob).
type Changed = (String, Option<ObjectId>, Option<ObjectId>);

struct Project {
    name: String,
    /// `<dir>/<name>`.
    path: String,
    last: Option<ObjectId>,
    /// The walk's order of `last` (newest first, ties as the walk read them).
    rank: usize,
    hits: usize,
    authors: Vec<(String, String)>,
}

struct DefaultWalk {
    status_last: Option<ObjectId>,
    projects: Vec<Project>,
    notes: Vec<(String, ObjectId)>,
    /// Commits the walk read: the default branch's recent history, for activity's labels.
    on_default: HashSet<ObjectId>,
}

struct Rec<'a> {
    g: &'a gix::Repository,
    commits: HashMap<ObjectId, Value>,
    budget: usize,
}

impl Rec<'_> {
    /// `{sha, subject, at, author: {name, email}, merge?}`, read once per commit.
    fn commit(&mut self, id: ObjectId) -> Res<Value> {
        if let Some(v) = self.commits.get(&id) {
            return Ok(v.clone());
        }
        let c = self.g.find_commit(id)?;
        let d = c.decode()?;
        let a = d.author()?;
        let subject = d.message.lines().next().unwrap_or_default().to_str_lossy();
        let mut v = json!({"sha": id.to_string(), "subject": truncate(subject.trim(), LINE_CHARS),
            "at": a.time().map(|t| t.seconds).unwrap_or(0) * 1000,
            "author": {"name": a.name.to_str_lossy(), "email": a.email.to_str_lossy()}});
        if d.parents().count() > 1 {
            v["merge"] = json!(true);
        }
        self.commits.insert(id, v.clone());
        Ok(v)
    }

    fn tree_of(&self, commit: ObjectId) -> Res<ObjectId> {
        Ok(self.g.find_commit(commit)?.tree_id()?.detach())
    }

    /// A tree's entries, or None once the budget is spent.
    fn entries(&mut self, id: ObjectId) -> Res<Option<Vec<Entry>>> {
        if self.budget == 0 {
            return Ok(None);
        }
        self.budget -= 1;
        let t = self.g.find_tree(id)?;
        let d = t.decode()?;
        Ok(Some(d.entries.iter().map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned())).collect()))
    }

    /// The entry named `name` directly in `tree`.
    fn entry(&mut self, tree: Option<ObjectId>, name: &str) -> Res<Option<(gix::objs::tree::EntryMode, ObjectId)>> {
        let Some(t) = tree else { return Ok(None) };
        Ok(self.entries(t)?.and_then(|es| es.into_iter().find(|e| e.0 == name).map(|e| (e.1, e.2))))
    }

    /// The entry at a slash-separated path under `tree` (each level a budgeted tree read).
    fn entry_path(&mut self, tree: Option<ObjectId>, path: &str) -> Res<Option<(gix::objs::tree::EntryMode, ObjectId)>> {
        let mut at = tree;
        let mut found = None;
        for part in path.split('/') {
            let Some(e) = self.entry(at, part)? else { return Ok(None) };
            found = Some(e);
            at = e.0.is_tree().then_some(e.1);
        }
        Ok(found)
    }

    /// The blob at `path` in a commit's tree, if it is one and not too large.
    fn blob_at(&self, commit: ObjectId, path: &str) -> Res<Option<Vec<u8>>> {
        let c = self.g.find_commit(commit)?;
        let Some(e) = c.tree()?.lookup_entry_by_path(path)? else { return Ok(None) };
        if e.mode().is_tree() || e.mode().is_commit() {
            return Ok(None);
        }
        self.blob(e.object_id())
    }

    fn blob(&self, id: ObjectId) -> Res<Option<Vec<u8>>> {
        let h = self.g.find_header(id)?;
        if h.size() > BLOB_MAX {
            return Ok(None);
        }
        Ok(Some(self.g.find_blob(id)?.detach().data))
    }

    /// The first of `names` that is a file in `dir` ("" for the root) at a commit: its path.
    fn first_file(&self, commit: ObjectId, dir: &str, names: &[String]) -> Res<Option<String>> {
        for n in names {
            let path = if dir.is_empty() { n.clone() } else { format!("{dir}/{n}") };
            if self.blob_at(commit, &path)?.is_some() {
                return Ok(Some(path));
            }
        }
        Ok(None)
    }

    /// The plan in `dir` (the first `plan:` name it has): `{path, heading}`, or null.
    fn plan(&self, commit: ObjectId, dir: &str, names: &[String]) -> Res<Value> {
        Ok(match self.first_file(commit, dir, names)? {
            Some(path) => json!({"heading": self.heading(commit, &path)?, "path": path}),
            None => Value::Null,
        })
    }

    /// The first line of a document that says something: not empty, a heading, a rule, or a byline
    /// (a line wholly in emphasis or parentheses, like `*design-director, 2026-12-11*`). ≤ STATUS_LINE.
    fn status_line(&self, commit: ObjectId, path: &str) -> Res<Option<String>> {
        let Some(b) = self.blob_at(commit, path)? else { return Ok(None) };
        let text = String::from_utf8_lossy(&b);
        Ok(text.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with('#') && *l != "---" && !byline(l)).map(|l| truncate(l, STATUS_LINE)))
    }

    /// A document's first heading, else its first line, else its file name.
    fn heading(&self, commit: ObjectId, path: &str) -> Res<String> {
        let name = || path.rsplit('/').next().unwrap_or(path).to_string();
        let Some(b) = self.blob_at(commit, path)? else { return Ok(name()) };
        let text = String::from_utf8_lossy(&b);
        let lines = || text.lines().map(str::trim).filter(|l| !l.is_empty());
        let h = lines().find(|l| l.starts_with('#')).map(|l| l.trim_start_matches('#').trim().to_string()).filter(|l| !l.is_empty());
        Ok(truncate(&h.or_else(|| lines().next().map(str::to_string)).unwrap_or_else(name), LINE_CHARS))
    }

    /// The status document at the default branch's tip, with `last` the walk's last change to it.
    fn status(&mut self, head: ObjectId, path: &str, last: Option<ObjectId>) -> Res<Value> {
        {
            let Some(b) = self.blob_at(head, path)? else { return Ok(Value::Null) };
            let truncated = b.len() > STATUS_BYTES;
            let mut end = b.len().min(STATUS_BYTES);
            // Cut at a character boundary.
            while end > 0 && end < b.len() && (b[end] & 0xC0) == 0x80 {
                end -= 1;
            }
            let last = match last {
                Some(id) => self.commit(id)?,
                None => Value::Null,
            };
            Ok(json!({"path": path, "markdown": String::from_utf8_lossy(&b[..end]), "truncated": truncated, "last": last}))
        }
    }

    /// Ahead and behind `base`, each counted to MAX_COUNT.
    fn ahead_behind(&self, tip: ObjectId, base: ObjectId) -> Res<(usize, usize, bool)> {
        if tip == base {
            return Ok((0, 0, false));
        }
        let count = |from: ObjectId, hide: ObjectId| -> Res<(usize, bool)> {
            let mut n = 0;
            for info in self.g.rev_walk([from]).with_hidden([hide]).all()? {
                info?;
                if n >= MAX_COUNT {
                    return Ok((n, true));
                }
                n += 1;
            }
            Ok((n, false))
        };
        let (a, ac) = count(tip, base)?;
        let (b, bc) = count(base, tip)?;
        Ok((a, b, ac || bc))
    }

    /// The default branch's recent history, newest first by commit time, all parents, at most
    /// SCAN commits. Merge commits are skipped for attribution: the work is the merged commits',
    /// whoever merged (on a mirror, the sync identity).
    fn default_walk(&mut self, head: ObjectId, places: &Places) -> Res<DefaultWalk> {
        let head_tree = Some(self.tree_of(head)?);
        // Projects: the folders in each `projects:` folder, keyed by path.
        let mut projects: HashMap<String, Project> = HashMap::new();
        for d in &places.dirs {
            if let Some((m, id)) = self.entry_path(head_tree, d)?
                && m.is_tree()
            {
                for e in self.entries(id)?.unwrap_or_default().into_iter().filter(|e| e.1.is_tree()) {
                    let name = e.0.to_str_lossy().into_owned();
                    let path = format!("{d}/{name}");
                    projects.entry(path.clone()).or_insert(Project { name, path, last: None, rank: usize::MAX, hits: 0, authors: Vec::new() });
                }
            }
        }
        let mut out = DefaultWalk { status_last: None, projects: Vec::new(), notes: Vec::new(), on_default: HashSet::new() };
        let mut seen_notes: HashSet<String> = HashSet::new();
        let mut note_commits = 0;
        let mut read = 0;
        let mut queue: BinaryHeap<(i64, Reverse<u64>, ObjectId)> = BinaryHeap::new();
        let mut seq = 0u64;
        queue.push((0, Reverse(0), head));
        out.on_default.insert(head);
        // At most SCAN commits are queued (on_default), so at most SCAN are read.
        while let Some((_, _, id)) = queue.pop() {
            let c = self.g.find_commit(id)?;
            let parents: Vec<ObjectId> = c.parent_ids().map(|p| p.detach()).collect();
            for p in &parents {
                if out.on_default.len() < SCAN && out.on_default.insert(*p) {
                    seq += 1;
                    let t = self.g.find_commit(*p).ok().and_then(|c| c.time().ok()).map(|t| t.seconds).unwrap_or(0);
                    queue.push((t, Reverse(seq), *p));
                }
            }
            if parents.len() > 1 {
                continue;
            }
            let done = (out.status_last.is_some() || places.status.is_none()) && note_commits >= NOTE_COMMITS && projects.values().all(|p| p.hits >= PROJECT_COMMITS);
            if done {
                break;
            }
            let tree = Some(c.tree_id()?.detach());
            let parent_tree = match parents.first() {
                Some(p) => Some(self.tree_of(*p)?),
                None => None,
            };
            if tree == parent_tree {
                continue;
            }
            read += 1;
            let author = || -> Res<(String, String)> {
                let d = c.decode()?;
                let a = d.author()?;
                Ok((a.name.to_str_lossy().into_owned(), a.email.to_str_lossy().into_owned()))
            };
            if let Some(sp) = &places.status
                && out.status_last.is_none()
                && self.entry_path(tree, sp)? != self.entry_path(parent_tree, sp)?
            {
                out.status_last = Some(id);
            }
            for d in &places.dirs {
                if !projects.values().any(|p| p.hits < PROJECT_COMMITS) {
                    break;
                }
                let new = self.entry_path(tree, d)?.filter(|e| e.0.is_tree()).map(|e| e.1);
                let old = self.entry_path(parent_tree, d)?.filter(|e| e.0.is_tree()).map(|e| e.1);
                if new != old {
                    let ne = match new { Some(t) => self.entries(t)?.unwrap_or_default(), None => Vec::new() };
                    let oe = match old { Some(t) => self.entries(t)?.unwrap_or_default(), None => Vec::new() };
                    let who = author()?;
                    let prefix = format!("{d}/");
                    for (path, p) in projects.iter_mut() {
                        let Some(name) = path.strip_prefix(&prefix) else { continue };
                        if p.hits >= PROJECT_COMMITS {
                            continue;
                        }
                        let find = |es: &[Entry]| es.iter().find(|e| e.0 == name).map(|e| (e.1, e.2));
                        if find(&ne) == find(&oe) {
                            continue;
                        }
                        p.hits += 1;
                        if p.last.is_none() {
                            p.last = Some(id);
                            p.rank = read;
                        }
                        if p.authors.len() < PROJECT_AUTHORS && !p.authors.iter().any(|a| a.1.eq_ignore_ascii_case(&who.1)) {
                            p.authors.push(who.clone());
                        }
                    }
                }
            }
            if note_commits < NOTE_COMMITS {
                note_commits += 1;
                for (path, new, _) in self.diff(tree, parent_tree)? {
                    if out.notes.len() >= NOTES {
                        break;
                    }
                    if new.is_some() && path.ends_with(".md") && !places.is_status(&path) && seen_notes.insert(path.clone()) {
                        out.notes.push((path, id));
                    }
                }
            }
        }
        let mut ps: Vec<Project> = projects.into_values().collect();
        ps.sort_by(|a, b| a.rank.cmp(&b.rank).then(a.path.cmp(&b.path)));
        out.projects = ps;
        Ok(out)
    }

    /// The files two trees differ in: (path, new blob, old blob), at most DIFF_FILES.
    fn diff(&mut self, new: Option<ObjectId>, old: Option<ObjectId>) -> Res<Vec<Changed>> {
        let mut out = Vec::new();
        self.diff_into(new, old, &mut BString::default(), &mut out)?;
        Ok(out)
    }

    fn diff_into(&mut self, new: Option<ObjectId>, old: Option<ObjectId>, prefix: &mut BString, out: &mut Vec<Changed>) -> Res<()> {
        if new == old || out.len() >= DIFF_FILES {
            return Ok(());
        }
        let n = match new { Some(t) => self.entries(t)?, None => Some(Vec::new()) };
        let o = match old { Some(t) => self.entries(t)?, None => Some(Vec::new()) };
        let (Some(n), Some(o)) = (n, o) else { return Ok(()) };
        let mut names: Vec<&BString> = n.iter().chain(o.iter()).map(|e| &e.0).collect();
        names.sort();
        names.dedup();
        let find = |t: &[Entry], name: &BString| t.iter().find(|e| &e.0 == name).map(|e| (e.1, e.2));
        for name in names {
            if out.len() >= DIFF_FILES {
                break;
            }
            let (ne, oe) = (find(&n, name), find(&o, name));
            if ne == oe {
                continue;
            }
            let at = prefix.len();
            if !prefix.is_empty() {
                prefix.push(b'/');
            }
            prefix.extend_from_slice(name);
            let file = |e: Option<(gix::objs::tree::EntryMode, ObjectId)>| e.filter(|(m, _)| !m.is_tree() && !m.is_commit()).map(|(_, id)| id);
            let dir = |e: Option<(gix::objs::tree::EntryMode, ObjectId)>| e.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
            let (nf, of) = (file(ne), file(oe));
            if (nf.is_some() || of.is_some()) && nf != of {
                out.push((prefix.to_str_lossy().into_owned(), nf, of));
            }
            let (nd, od) = (dir(ne), dir(oe));
            if nd.is_some() || od.is_some() {
                self.diff_into(nd, od, prefix, out)?;
            }
            prefix.truncate(at);
        }
        Ok(())
    }

    /// The latest commits across all branches, newest first. A commit on the default branch's
    /// recent history is labeled with it; any other with the first branch whose walk reached it.
    fn activity(&mut self, tips: &[(String, ObjectId, i64)], head: Option<&str>, on_default: &HashSet<ObjectId>) -> Res<Vec<Value>> {
        let mut queue: BinaryHeap<(i64, Reverse<u64>, ObjectId)> = BinaryHeap::new();
        let mut label: HashMap<ObjectId, usize> = HashMap::new();
        let mut seq = 0u64;
        let head_i = tips.iter().position(|t| Some(t.0.as_str()) == head);
        for (i, t) in tips.iter().enumerate() {
            if let std::collections::hash_map::Entry::Vacant(v) = label.entry(t.1) {
                v.insert(i);
                seq += 1;
                queue.push((t.2, Reverse(seq), t.1));
            }
        }
        let mut out = Vec::new();
        let mut read = 0;
        while let Some((_, _, id)) = queue.pop() {
            if out.len() >= ACTIVITY || read >= ACTIVITY_SCAN {
                break;
            }
            read += 1;
            let c = self.g.find_commit(id)?;
            let i = match head_i {
                Some(h) if on_default.contains(&id) => h,
                _ => label[&id],
            };
            for p in c.parent_ids() {
                let p = p.detach();
                if let std::collections::hash_map::Entry::Vacant(v) = label.entry(p) {
                    v.insert(i);
                    seq += 1;
                    let t = self.g.find_commit(p).ok().and_then(|c| c.time().ok()).map(|t| t.seconds).unwrap_or(0);
                    queue.push((t, Reverse(seq), p));
                }
            }
            let mut v = self.commit(id)?;
            v["branch"] = json!(tips[i].0.trim_start_matches("refs/heads/"));
            out.push(v);
        }
        Ok(out)
    }

    /// Lines added to *.md files since the last summary, on every branch, that name a login
    /// (`@login`) or say one of PHRASES (`asks`), and those lines removed since: `(found, gone)`.
    /// A branch's new commits are those since its previous tip, or for a branch new to the summary
    /// those not on the default branch (the default branch itself, new to the summary: its last
    /// SCAN_PER_BRANCH commits). Merges are skipped. Each is judged by the branch's tip: a line is
    /// found if the tip still has it (at the tip's line number), and gone once a scanned commit
    /// removed it and the tip hasn't it, so a settled ask leaves the list.
    fn for_you(&mut self, tips: &[(String, ObjectId, i64)], head: ObjectId, head_name: &str, prev: &HashMap<String, ObjectId>, places: &Places) -> Res<(Vec<Value>, Vec<Value>)> {
        let (mut out, mut gone) = (Vec::new(), Vec::new());
        let mut scanned = 0;
        let mut done: HashSet<ObjectId> = HashSet::new();
        for (name, tip, _) in tips {
            if scanned >= SCAN_COMMITS || out.len() >= MATCHES {
                break;
            }
            let hide = match prev.get(name) {
                Some(p) if p == tip => continue,
                Some(p) if self.g.find_commit(*p).is_ok() => vec![*p],
                _ if name == head_name => vec![],
                _ => vec![head],
            };
            let branch = name.trim_start_matches("refs/heads/");
            // The tip's lines of each path (trimmed), read once per branch.
            let mut at_tip: HashMap<String, Vec<String>> = HashMap::new();
            let mut seen: HashSet<(String, String)> = HashSet::new();
            for (n, info) in self.g.rev_walk([*tip]).with_hidden(hide).all()?.enumerate() {
                let id = info?.id;
                if n >= SCAN_PER_BRANCH || scanned >= SCAN_COMMITS || out.len() >= MATCHES {
                    break;
                }
                if !done.insert(id) {
                    continue;
                }
                let c = self.g.find_commit(id)?;
                let parents: Vec<ObjectId> = c.parent_ids().map(|p| p.detach()).collect();
                if parents.len() > 1 {
                    continue;
                }
                scanned += 1;
                let tree = Some(c.tree_id()?.detach());
                let parent_tree = match parents.first() {
                    Some(p) => Some(self.tree_of(*p)?),
                    None => None,
                };
                let files: Vec<_> = self.diff(tree, parent_tree)?.into_iter().filter(|f| f.0.ends_with(".md")).take(SCAN_FILES).collect();
                for (path, new, old) in files {
                    let read = |b: Option<ObjectId>| b.and_then(|b| self.blob(b).ok().flatten()).unwrap_or_default();
                    let (new, old) = (read(new), read(old));
                    let (new_text, old_text) = (String::from_utf8_lossy(&new), String::from_utf8_lossy(&old));
                    let (new_asks, old_asks) = (asks(&new_text), asks(&old_text));
                    if new_asks.is_empty() && old_asks.is_empty() {
                        continue;
                    }
                    if !at_tip.contains_key(&path) {
                        let t = self.blob_at(*tip, &path)?.unwrap_or_default();
                        at_tip.insert(path.clone(), String::from_utf8_lossy(&t).lines().map(|l| l.trim().to_string()).collect());
                    }
                    let tip_lines = &at_tip[&path];
                    let before: HashSet<&str> = old_text.lines().map(str::trim).collect();
                    let after: HashSet<&str> = new_text.lines().map(str::trim).collect();
                    let mut in_file = 0;
                    for (_, l) in new_asks {
                        if in_file >= MATCHES_PER_FILE || out.len() >= MATCHES {
                            break;
                        }
                        let Some(i) = tip_lines.iter().position(|t| t == l) else { continue };
                        if before.contains(l) || !seen.insert((path.clone(), l.to_string())) {
                            continue;
                        }
                        in_file += 1;
                        out.push(json!({"path": path, "branch": branch, "project": places.project_of(&path), "line": i + 1,
                            "text": truncate(l, LINE_CHARS), "logins": mentions(l), "phrase": phrase(l), "last": self.commit(id)?}));
                    }
                    for (_, l) in old_asks {
                        if gone.len() >= MATCHES {
                            break;
                        }
                        if !after.contains(l) && !tip_lines.iter().any(|t| t == l) {
                            gone.push(json!({"path": path, "branch": branch, "text": truncate(l, LINE_CHARS)}));
                        }
                    }
                }
            }
        }
        Ok((out, gone))
    }
}

/// The lines of a document that ask someone (name a login or say an owner phrase): (index, trimmed
/// line). Code blocks and quotes aren't asks (`@Override`; the owner's own words, quoted).
fn asks(text: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut fenced = false;
    for (i, line) in text.lines().enumerate() {
        let l = line.trim();
        if l.starts_with("```") || l.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced || l.is_empty() || l.starts_with('>') {
            continue;
        }
        if !mentions(l).is_empty() || phrase(l).is_some() {
            out.push((i, l));
        }
    }
    out
}

/// The logins a line names as `@login` (GitHub's rules: letters, digits and single hyphens, ≤ 39),
/// lower case, each once. Not inside an email address or a path (`a@b.c`, `@scope/pkg`).
pub(crate) fn mentions(line: &str) -> Vec<String> {
    let b = line.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'@' || (i > 0 && (b[i - 1].is_ascii_alphanumeric() || b"._-/`@".contains(&b[i - 1]))) {
            i += 1;
            continue;
        }
        let start = i + 1;
        let mut end = start;
        while end < b.len() && (b[end].is_ascii_alphanumeric() || b[end] == b'-') && end - start < 39 {
            end += 1;
        }
        let login = line[start..end].trim_end_matches('-');
        let after = b.get(end).copied();
        let path_or_mail = matches!(after, Some(b'/') | Some(b'@')) || (after == Some(b'.') && b.get(end + 1).is_some_and(|c| c.is_ascii_alphanumeric()));
        if !login.is_empty() && b[start].is_ascii_alphanumeric() && !path_or_mail {
            let l = login.to_ascii_lowercase();
            if !out.contains(&l) {
                out.push(l);
            }
        }
        i = end.max(i + 1);
    }
    out
}

/// The owner phrase a line says, if any.
pub(crate) fn phrase(line: &str) -> Option<&'static str> {
    let l = line.to_lowercase().replace(['\u{2019}', '\u{2018}'], "'");
    PHRASES.iter().copied().find(|p| match l.find(p) {
        // As words: not "the co-owner's call" or "waiting on the owners".
        Some(i) => {
            let before = l[..i].chars().next_back();
            let after = l[i + p.len()..].chars().next();
            let word = |c: char| c.is_alphanumeric() || c == '-';
            !before.is_some_and(word) && !after.is_some_and(word)
        }
        None => false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::merge::tests::Repo;

    fn open(r: &Repo) -> gix::Repository {
        gix::open(&r.dir).unwrap()
    }
    fn run(r: &Repo, head: &str, prev: &[(&str, &str)]) -> Value {
        let g = open(r);
        let tips: Vec<Value> = r
            .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
            .lines()
            .map(|l| {
                let (n, o) = l.split_once(' ').unwrap();
                json!([n, o])
            })
            .collect();
        let prev: Vec<Value> = prev.iter().map(|(n, o)| json!([n, o])).collect();
        record(&g, &json!({"head": head, "tips": tips, "prev": prev})).unwrap()
    }

    #[test]
    fn mentions_and_phrases() {
        assert_eq!(mentions("ask @Alice and @bob-2, not a@b.com or @types/node or @x.y"), vec!["alice", "bob-2"]);
        assert_eq!(mentions("(@carol). @dave."), vec!["carol", "dave"]);
        assert_eq!(phrase("That is the Owner\u{2019}s call."), Some("owner's call"));
        assert_eq!(phrase("This is reserved for the owner."), Some("reserved for the owner"));
        assert_eq!(phrase("Reserved calls"), None);
        assert_eq!(phrase("(The owner's decision, 2026-12-12.)"), None);
        assert_eq!(phrase("a view for the owner"), None);
        assert_eq!(phrase("the co-owner's call"), None);
        assert_eq!(asks("x\n```\n@Override\n```\n> It's the owner's call.\n@ann hi\n"), vec![(5, "@ann hi")]);
    }

    #[test]
    fn summarizes_status_projects_notes_branches_and_activity() {
        let r = Repo::new("record-summary");
        r.write(".githost/config", "status: STATUS.md\nprojects: [projects/]\n");
        r.write("STATUS.md", "# Program\n\nAll green.\n");
        r.write("projects/web/STATUS.md", "# Web\n\nShipping the page.\n");
        r.commit("projects/api/STATUS.md", "# API\n\nRoutes done.\n", "start");
        r.git(&["checkout", "-q", "-b", "project/web"]);
        r.commit("projects/web/STATUS.md", "# Web\n\nBranch news, @Owner please look.\n", "web news");
        r.git(&["checkout", "-q", "main"]);
        r.commit("projects/api/notes/design.md", "# The design\n\nIt's the owner's call.\n\n```java\n@Override // reserved\n```\n", "api design");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["githost"], true);
        assert_eq!(v["config"]["status"], json!(["STATUS.md"]));
        assert_eq!(v["config"]["projects"], json!(["projects"]));
        assert_eq!(v["status"]["path"], "STATUS.md");
        assert_eq!(v["status"]["markdown"], "# Program\n\nAll green.\n");
        assert_eq!(v["status"]["last"]["subject"], "start");
        let ps = v["projects"].as_array().unwrap();
        assert_eq!(ps[0]["name"], "api");
        assert_eq!(ps[0]["status_line"], "Routes done.");
        assert_eq!(ps[0]["last"]["subject"], "api design");
        assert_eq!(ps[1]["name"], "web");
        assert_eq!(ps[1]["branch"]["name"], "project/web");
        assert_eq!(ps[1]["branch"]["ahead"], 1);
        assert_eq!(ps[1]["branch"]["behind"], 1);
        assert_eq!(ps[1]["branch"]["status_line"], "Branch news, @Owner please look.");
        assert_eq!(ps[1]["authors"][0]["email"], "alice@example");
        let notes = v["notes"].as_array().unwrap();
        assert_eq!(notes.len(), 1, "status files are left out: {notes:?}");
        assert_eq!(notes[0]["path"], "projects/api/notes/design.md");
        assert_eq!(notes[0]["heading"], "The design");
        assert_eq!(notes[0]["project"], "api");
        assert_eq!(v["branches"][0]["name"], "main");
        assert_eq!(v["branches_total"], 2);
        let act = v["activity"].as_array().unwrap();
        assert_eq!(act.len(), 3);
        assert!(act.iter().any(|a| a["subject"] == "web news" && a["branch"] == "project/web"));
        assert!(act.iter().any(|a| a["subject"] == "start" && a["branch"] == "main"));
        let fy = v["for_you"].as_array().unwrap();
        assert!(fy.iter().any(|f| f["branch"] == "project/web" && f["logins"] == json!(["owner"]) && f["line"] == 3), "{fy:?}");
        assert!(fy.iter().any(|f| f["branch"] == "main" && f["phrase"] == "owner's call" && f["path"] == "projects/api/notes/design.md"), "{fy:?}");
        assert_eq!(fy.len(), 2, "fenced code is skipped: {fy:?}");

        // Nothing moved since: no lines scanned again.
        let tips: Vec<(String, String)> = r
            .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
            .lines()
            .map(|l| l.split_once(' ').map(|(a, b)| (a.to_string(), b.to_string())).unwrap())
            .collect();
        let prev: Vec<(&str, &str)> = tips.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
        assert_eq!(run(&r, "refs/heads/main", &prev)["for_you"], json!([]));

        // The ask is answered: its line goes, and the next summary says so.
        r.git(&["checkout", "-q", "project/web"]);
        r.commit("projects/web/STATUS.md", "# Web\n\nBranch news, reviewed.\n", "web reviewed");
        let v = run(&r, "refs/heads/main", &prev);
        assert_eq!(v["for_you"], json!([]));
        assert_eq!(v["for_you_gone"], json!([{"path": "projects/web/STATUS.md", "branch": "project/web", "text": "Branch news, @Owner please look."}]));
    }

    #[test]
    fn merges_are_activity_but_not_authorship() {
        let r = Repo::new("record-merge");
        r.write(".githost/config", "status: STATUS.md\nprojects: [projects/]\n");
        r.commit("projects/a/STATUS.md", "# A\n\none\n", "one");
        r.git(&["checkout", "-q", "-b", "project/a"]);
        // Commit times are seconds: the walk orders by them.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        r.commit("projects/a/STATUS.md", "# A\n\ntwo\n", "two");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["merge", "-q", "--no-ff", "-m", "Merge project/a", "project/a"]);
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["projects"][0]["last"]["subject"], "two");
        assert_eq!(v["activity"][0]["subject"], "Merge project/a");
        assert_eq!(v["activity"][0]["merge"], true);
    }

    #[test]
    fn places_come_from_the_config_only() {
        let r = Repo::new("record-places");
        r.write("STATUS.md", "# S\n\nstatus\n");
        r.write("work/teams/a/STATUS.md", "# A\n\nteam a\n");
        r.commit("projects/p/STATUS.md", "# P\n\np\n", "one");
        // No .githost/: no record.
        assert_eq!(run(&r, "refs/heads/main", &[])["githost"], false);
        // No keys: no status, no projects, still notes and branches.
        r.commit(".githost/config", "# nothing yet\n", "config");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!((v["githost"].clone(), v["status"].clone(), v["projects"].clone()), (json!(true), Value::Null, Value::Null));
        assert_eq!(v["branches"].as_array().unwrap().len(), 1);
        // Another folder, and a status list whose first file is missing.
        r.commit(".githost/config", "status: [NOW.md, STATUS.md]\nprojects:\n  - work/teams/\n", "config 2");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["status"]["path"], "STATUS.md");
        let ps = v["projects"].as_array().unwrap();
        assert_eq!(ps.len(), 1);
        assert_eq!((ps[0]["name"].clone(), ps[0]["path"].clone(), ps[0]["status_line"].clone()), (json!("a"), json!("work/teams/a"), json!("team a")), "a project's status file is the first status name it has");
        // A config that doesn't parse: the places are absent.
        r.commit(".githost/config", "status: *x\n", "config 3");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!((v["status"].clone(), v["projects"].clone()), (Value::Null, Value::Null));
        assert_eq!(v["config"]["parsed"]["error"], "line 1: a value can't start with * (quote it)");
    }

    #[test]
    fn plans_and_status_lines() {
        let r = Repo::new("record-plans");
        r.write(".githost/config", "status: STATUS.md\nplan: [PLAN.md, ROADMAP.md]\nprojects: [projects/]\n");
        r.write("STATUS.md", "# S\n");
        r.write("PLAN.md", "# The plan\n");
        r.write("projects/a/ROADMAP.md", "# A's road\n");
        r.write("projects/b/STATUS.md", &format!("# B\n\n*design-director, 2026-12-11*\n(lead, earlier)\n{}\n", "x".repeat(300)));
        r.commit("projects/a/STATUS.md", "# A\n\n**Now:** going.\n", "one");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["plan"], json!({"path": "PLAN.md", "heading": "The plan"}));
        let p = |n: &str| v["projects"].as_array().unwrap().iter().find(|p| p["name"] == n).unwrap().clone();
        assert_eq!(p("a")["plan"], json!({"path": "projects/a/ROADMAP.md", "heading": "A's road"}));
        assert_eq!(p("a")["status_line"], "**Now:** going.");
        assert_eq!(p("b")["plan"], Value::Null);
        assert_eq!(p("b")["status_line"], format!("{}…", "x".repeat(200)));
    }

    #[test]
    fn empty_and_headless() {
        let r = Repo::new("record-empty");
        r.commit("a.txt", "a", "a");
        let v = run(&r, "refs/heads/nope", &[]);
        assert_eq!(v["built_from"], Value::Null);
        assert_eq!(v["activity"].as_array().unwrap().len(), 1);
    }
}
