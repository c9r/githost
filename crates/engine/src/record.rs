//! The record summary (docs/api/record.md "Record"): what a program's repository says about itself, in
//! one answer the Repo DO stores and serves without calling the engine again. Computed after ref
//! updates (the Repo DO's alarm, coalesced), never on a read.
//!
//! `{head: ref|null, tips: [[name, oid]]}` → `{githost, config, built_from,
//! ref, status, projects, notes, branches, branches_total, activity, for_you}`. Only a repository
//! with a `.githost/` folder on its default branch has a record: without one the answer is
//! `{githost: false}`. Its places come from `.githost/config` (config.rs): `status:` (a file, or
//! files tried in order) and `projects:` (folders). A missing key, or a config that doesn't parse,
//! leaves that section out (null): no defaults, no guessing. `tips` are the branches
//! (`refs/heads/*`). Commits are `{sha, subject, at, author: {name, email}, merge?}`; the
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
/// for_you: lines read under one file's "For the owner" heading, and in all.
const FOR_OWNER_PER_FILE: usize = 20;
const FOR_OWNER: usize = 50;
/// Blobs larger than this aren't read for headings, status lines or matches.
const BLOB_MAX: u64 = 1 << 20;
/// Branches the record leaves out, as the Activity feed does (the merge queue's working refs).
const QUEUE: &str = "refs/heads/gh-readonly-queue/";
/// The heading whose lines are the owner's (lead's convention; any level, any case).
/// The headings whose lines are asks: "For you", and "For the owner" as files from before say.
const FOR_YOU_HEADINGS: [&str; 2] = ["for you", "for the owner"];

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
    let default_name = head_name.as_deref().unwrap_or("").trim_start_matches("refs/heads/").to_string();
    // The owner's lines: the root's status and plan files at the tip.
    let mut for_you: Vec<Value> = Vec::new();
    let status_last = status.get("last").cloned().unwrap_or(Value::Null);
    for (path, last) in [(places.status.clone(), status_last), (r.first_file(head, "", &plan_names)?, Value::Null)] {
        if let Some(path) = path {
            r.for_owner(&mut for_you, head, &path, &default_name, None, &last)?;
        }
    }
    // Projects: last and people from non-merge commits touching the folder, on the default branch
    // and on project/<name>; the most recently active first.
    let mut projects: Vec<(i64, Value)> = Vec::new();
    for p in &walk.projects {
        let branch_name = format!("refs/heads/project/{}", p.name);
        let mut last = match p.last { Some(id) => r.commit(id)?, None => Value::Null };
        let mut authors = p.authors.clone();
        // The project's files are read where its status is fresh: its branch, when it has one.
        let mut at = (head, default_name.clone(), last.clone());
        let branch = match tip_of.get(branch_name.as_str()) {
            Some(&tip) => {
                let (ahead, behind, capped) = r.ahead_behind(tip, head)?;
                let own = r.branch_work(tip, head, &p.path)?;
                // The branch's own work, unless the default branch has newer (ties: the branch's).
                if let Some(id) = own.last_here
                    && r.commit(id)?["at"].as_i64() >= last["at"].as_i64()
                {
                    last = r.commit(id)?;
                }
                for a in own.authors.into_iter().rev() {
                    authors.retain(|x| !x.1.eq_ignore_ascii_case(&a.1));
                    authors.insert(0, a);
                }
                authors.truncate(PROJECT_AUTHORS);
                let blast = r.commit(own.last.unwrap_or(tip))?;
                let line = match r.first_file(tip, &p.path, &places.status_names)? { Some(f) => r.status_line(tip, &f)?, None => None };
                at = (tip, format!("project/{}", p.name), blast.clone());
                json!({"name": format!("project/{}", p.name), "sha": tip.to_string(), "ahead": ahead, "behind": behind, "capped": capped,
                    "last": blast, "status_line": line})
            }
            None => Value::Null,
        };
        let (fc, fb, fl) = at;
        for names in [&places.status_names, &plan_names] {
            if let Some(f) = r.first_file(fc, &p.path, names)? {
                r.for_owner(&mut for_you, fc, &f, &fb, Some(&p.name), &fl)?;
            }
        }
        let authors: Vec<Value> = authors.iter().map(|(n, e)| json!({"name": n, "email": e})).collect();
        let line = match r.first_file(head, &p.path, &places.status_names)? { Some(f) => r.status_line(head, &f)?, None => None };
        let when = last["at"].as_i64().unwrap_or(i64::MIN);
        projects.push((when, json!({"name": p.name, "path": p.path, "status_line": line, "plan": r.plan(head, &p.path, &plan_names)?,
            "last": last, "authors": authors, "branch": branch})));
    }
    projects.sort_by(|a, b| b.0.cmp(&a.0).then(a.1["path"].as_str().cmp(&b.1["path"].as_str())));
    let projects: Vec<Value> = projects.into_iter().take(PROJECTS).map(|p| p.1).collect();
    let mut branches = Vec::new();
    for (name, tip, _) in tips.iter().take(MAX_BRANCHES) {
        let (ahead, behind, capped) = r.ahead_behind(*tip, head)?;
        branches.push(json!({"name": name.trim_start_matches("refs/heads/"), "sha": tip.to_string(), "ahead": ahead, "behind": behind,
            "capped": capped, "last": r.commit(*tip)?}));
    }
    let activity = r.activity(&tips, head_name.as_deref(), &walk.on_default)?;
    let mut notes = Vec::new();
    for (path, id) in walk.notes {
        notes.push(json!({"path": path, "project": places.project_of(&path), "heading": r.heading(head, &path)?, "last": r.commit(id)?}));
    }
    let plan = r.plan(head, "", &plan_names)?;
    let config = json!({"tree": githost_tree.to_string(), "parsed": parsed, "status": status_names, "projects": dirs});
    Ok(json!({"githost": true, "config": config, "built_from": head.to_string(), "ref": head_name, "status": status, "plan": plan,
        "projects": if dirs.is_some() { json!(projects) } else { Value::Null }, "notes": notes,
        "branches": branches, "branches_total": tips.len(), "activity": activity, "for_you": for_you}))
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

/// A path under a dot-directory (`.claude/skills/x.md`), or a dot-file: never shown on the record
/// (the owner's private files live there).
fn hidden(path: &str) -> bool {
    path.split('/').any(|c| c.starts_with('.'))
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

struct BranchWork {
    /// The branch's newest non-merge commit of its own.
    last: Option<ObjectId>,
    /// Its newest commit touching the project's folder.
    last_here: Option<ObjectId>,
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

    /// Ahead and behind `base` in non-merge commits (a merge of main into a branch is no work of
    /// the branch's), each counted to MAX_COUNT commits walked.
    fn ahead_behind(&self, tip: ObjectId, base: ObjectId) -> Res<(usize, usize, bool)> {
        if tip == base {
            return Ok((0, 0, false));
        }
        let count = |from: ObjectId, hide: ObjectId| -> Res<(usize, bool)> {
            let (mut n, mut walked) = (0, 0);
            for info in self.g.rev_walk([from]).with_hidden([hide]).all()? {
                let info = info?;
                if walked >= MAX_COUNT {
                    return Ok((n, true));
                }
                walked += 1;
                if info.parent_ids.len() <= 1 {
                    n += 1;
                }
            }
            Ok((n, false))
        };
        let (a, ac) = count(tip, base)?;
        let (b, bc) = count(base, tip)?;
        Ok((a, b, ac || bc))
    }

    /// A project branch's own work (`tip` not in `base`, non-merge commits, ≤ MAX_COUNT walked):
    /// its newest commit, its newest commit touching `dir`, and the authors of those touching it
    /// (newest first, ≤ PROJECT_AUTHORS).
    fn branch_work(&mut self, tip: ObjectId, base: ObjectId, dir: &str) -> Res<BranchWork> {
        let mut out = BranchWork { last: None, last_here: None, authors: Vec::new() };
        let ids: Vec<(ObjectId, usize)> = self
            .g
            .rev_walk([tip])
            .with_hidden([base])
            .all()?
            .take(MAX_COUNT)
            .map(|i| i.map(|i| (i.id, i.parent_ids.len())))
            .collect::<Result<_, _>>()?;
        for (id, parents) in ids {
            if parents > 1 {
                continue;
            }
            out.last.get_or_insert(id);
            if out.authors.len() >= PROJECT_AUTHORS && out.last_here.is_some() {
                break;
            }
            let c = self.g.find_commit(id)?;
            let tree = Some(c.tree_id()?.detach());
            let parent_tree = match c.parent_ids().next() {
                Some(p) => Some(self.tree_of(p.detach())?),
                None => None,
            };
            if self.entry_path(tree, dir)? == self.entry_path(parent_tree, dir)? {
                continue;
            }
            out.last_here.get_or_insert(id);
            let d = c.decode()?;
            let a = d.author()?;
            let who = (a.name.to_str_lossy().into_owned(), a.email.to_str_lossy().into_owned());
            if out.authors.len() < PROJECT_AUTHORS && !out.authors.iter().any(|x| x.1.eq_ignore_ascii_case(&who.1)) {
                out.authors.push(who);
            }
        }
        Ok(out)
    }

    /// The lines under a "For the owner" heading in `path` at `commit`, appended to `out` (each
    /// once by path and text, ≤ FOR_OWNER in all).
    fn for_owner(&mut self, out: &mut Vec<Value>, commit: ObjectId, path: &str, branch: &str, project: Option<&str>, last: &Value) -> Res<()> {
        let Some(b) = self.blob_at(commit, path)? else { return Ok(()) };
        for (line, text) in for_owner_lines(&String::from_utf8_lossy(&b)) {
            if out.len() >= FOR_OWNER {
                break;
            }
            if out.iter().any(|v| v["path"] == path && v["text"] == text.as_str()) {
                continue;
            }
            out.push(json!({"path": path, "branch": branch, "project": project, "line": line, "text": text, "last": last}));
        }
        Ok(())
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
                    if new.is_some() && path.ends_with(".md") && !hidden(&path) && !places.is_status(&path) && seen_notes.insert(path.clone()) {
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

    /// Whether a non-merge commit changes only dot-entries at the root (`.claude/`, `.githost/`):
    /// one tree read per side.
    fn only_hidden(&mut self, c: &gix::Commit<'_>) -> Res<bool> {
        let tree = c.tree_id()?.detach();
        let parent = match c.parent_ids().next() {
            Some(p) => Some(self.tree_of(p.detach())?),
            None => None,
        };
        if Some(tree) == parent {
            return Ok(false);
        }
        let n = self.entries(tree)?.unwrap_or_default();
        let o = match parent { Some(t) => self.entries(t)?.unwrap_or_default(), None => Vec::new() };
        let changed = |a: &[Entry], b: &[Entry]| a.iter().filter(|e| !b.contains(e)).map(|e| e.0.clone()).collect::<Vec<_>>();
        let names: Vec<BString> = changed(&n, &o).into_iter().chain(changed(&o, &n)).collect();
        Ok(!names.is_empty() && names.iter().all(|x| x.starts_with(b".")))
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
            // Work only in dot-directories (.claude/ and the like) is never shown.
            if c.parent_ids().count() <= 1 && self.only_hidden(&c)? {
                continue;
            }
            let mut v = self.commit(id)?;
            v["branch"] = json!(tips[i].0.trim_start_matches("refs/heads/"));
            out.push(v);
        }
        Ok(out)
    }

}

/// The lines under a heading "For the owner" (any level, any case, an optional colon), up to the
/// next heading of the same or a higher level: (1-based line, text), list markers dropped, blank
/// lines and fenced code skipped, ≤ FOR_OWNER_PER_FILE, each ≤ LINE_CHARS.
fn for_owner_lines(text: &str) -> Vec<(usize, String)> {
    let level = |l: &str| -> Option<usize> {
        let n = l.bytes().take_while(|b| *b == b'#').count();
        (1..=6).contains(&n).then_some(n).filter(|_| l[n..].starts_with(' ') || l.len() == n)
    };
    let mut out = Vec::new();
    let mut under: Option<usize> = None;
    let mut fenced = false;
    for (i, raw) in text.lines().enumerate() {
        let l = raw.trim();
        if l.starts_with("```") || l.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        if let Some(n) = level(l) {
            let title = l[n..].trim().trim_end_matches('#').trim().trim_end_matches(':').trim().to_lowercase();
            if under.is_some_and(|u| n <= u) {
                under = None;
            }
            if FOR_YOU_HEADINGS.contains(&title.as_str()) {
                under = Some(n);
            }
            continue;
        }
        if under.is_none() || l.is_empty() {
            continue;
        }
        let item = l.strip_prefix("- ").or_else(|| l.strip_prefix("* ")).or_else(|| l.strip_prefix("+ ")).unwrap_or(l);
        let item = match item.split_once(". ") {
            Some((n, rest)) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => rest,
            _ => item,
        };
        out.push((i + 1, truncate(item.trim(), LINE_CHARS)));
        if out.len() >= FOR_OWNER_PER_FILE {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::merge::tests::Repo;

    fn open(r: &Repo) -> gix::Repository {
        gix::open(&r.dir).unwrap()
    }
    fn run(r: &Repo, head: &str, _prev: &[(&str, &str)]) -> Value {
        let g = open(r);
        let tips: Vec<Value> = r
            .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
            .lines()
            .map(|l| {
                let (n, o) = l.split_once(' ').unwrap();
                json!([n, o])
            })
            .collect();
        record(&g, &json!({"head": head, "tips": tips})).unwrap()
    }

    #[test]
    fn for_the_owner_lines() {
        let t = "# S\n\nintro\n\n## For the owner\n\n- Pick a name. @x\n1. Approve spend.\n```\ncode\n```\n### Detail\nstill under\n## Next\nnot this\n# For The Owner:\nlast\n";
        assert_eq!(for_owner_lines(t), vec![(7, "Pick a name. @x".to_string()), (8, "Approve spend.".to_string()), (13, "still under".to_string()), (17, "last".to_string())]);
        assert_eq!(for_owner_lines("# For the owners\nno\n"), vec![]);
        assert_eq!(for_owner_lines("## For you\n- Pick.\n## For your review\nno\n# For You:\nApprove.\n"), vec![(2, "Pick.".to_string()), (6, "Approve.".to_string())]);
    }

    #[test]
    fn summarizes_status_projects_notes_branches_and_activity() {
        let r = Repo::new("record-summary");
        r.write(".githost/config", "status: STATUS.md\nprojects: [projects/]\n");
        r.write("STATUS.md", "# Program\n\nAll green.\n\n## For the owner\n\n- Name the host.\n");
        r.write("projects/web/STATUS.md", "# Web\n\nShipping the page.\n");
        r.commit("projects/api/STATUS.md", "# API\n\nRoutes done.\n", "start");
        r.git(&["checkout", "-q", "-b", "project/web"]);
        // Commit times are seconds: the projects' order is by them.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        r.commit("projects/web/STATUS.md", "# Web\n\nBranch news.\n\n# For the owner\nReview the page.\n", "web news");
        r.git(&["checkout", "-q", "main"]);
        std::thread::sleep(std::time::Duration::from_millis(1100));
        r.commit("projects/api/notes/design.md", "# The design\n\nIt's the owner's call.\n", "api design");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["githost"], true);
        assert_eq!(v["config"]["status"], json!(["STATUS.md"]));
        assert_eq!(v["config"]["projects"], json!(["projects"]));
        assert_eq!(v["status"]["path"], "STATUS.md");
        assert_eq!(v["status"]["markdown"], "# Program\n\nAll green.\n\n## For the owner\n\n- Name the host.\n");
        assert_eq!(v["status"]["last"]["subject"], "start");
        let ps = v["projects"].as_array().unwrap();
        assert_eq!(ps[0]["name"], "api");
        assert_eq!(ps[0]["status_line"], "Routes done.");
        assert_eq!(ps[0]["last"]["subject"], "api design");
        assert_eq!(ps[1]["name"], "web");
        assert_eq!(ps[1]["branch"]["name"], "project/web");
        assert_eq!(ps[1]["branch"]["ahead"], 1);
        assert_eq!(ps[1]["branch"]["behind"], 1);
        assert_eq!(ps[1]["branch"]["status_line"], "Branch news.");
        assert_eq!(ps[1]["last"]["subject"], "web news", "the branch's own work counts");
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
        let fy: Vec<(String, String, String)> = v["for_you"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().into(), f["branch"].as_str().unwrap().into(), f["text"].as_str().unwrap().into())).collect();
        assert_eq!(fy, vec![("STATUS.md".into(), "main".into(), "Name the host.".into()), ("projects/web/STATUS.md".into(), "project/web".into(), "Review the page.".into())]);
        assert_eq!(v["for_you"][0]["last"]["subject"], "start");
    }

    #[test]
    fn merging_main_into_a_project_branch_is_not_its_work() {
        let r = Repo::new("record-merge-main");
        r.write(".githost/config", "status: STATUS.md\nprojects: [projects/]\n");
        r.commit("projects/a/STATUS.md", "# A\n\none\n", "a one");
        r.git(&["checkout", "-q", "-b", "project/a"]);
        let a2 = r.commit("projects/a/STATUS.md", "# A\n\ntwo\n", "a two");
        r.git(&["checkout", "-q", "main"]);
        std::thread::sleep(std::time::Duration::from_millis(1100));
        // Others' work on main, merged into the branch: not the branch's.
        r.git(&["-c", "user.name=bob", "-c", "user.email=bob@example", "commit", "-q", "--allow-empty", "-m", "empty"]);
        r.write("projects/b/STATUS.md", "# B\n\nb\n");
        r.git(&["add", "."]);
        r.git(&["commit", "-q", "--author=bob <bob@example>", "-m", "b work"]);
        r.git(&["checkout", "-q", "project/a"]);
        r.git(&["merge", "-q", "--no-ff", "-m", "merge main", "main"]);
        let v = run(&r, "refs/heads/main", &[]);
        let a = v["projects"].as_array().unwrap().iter().find(|p| p["name"] == "a").unwrap().clone();
        assert_eq!((a["branch"]["ahead"].clone(), a["branch"]["behind"].clone()), (json!(1), json!(0)), "the merge of main isn't ahead");
        assert_eq!(a["branch"]["last"]["sha"], a2.to_string(), "the branch's last is its own work");
        assert_eq!(a["last"]["subject"], "a two");
        assert!(a["authors"].as_array().unwrap().iter().all(|x| x["name"] != "bob"), "{a}");
        // Active first: b's work is newer than a's.
        assert_eq!(v["projects"][0]["name"], "b");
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
    fn dot_directories_never_show() {
        let r = Repo::new("record-hidden");
        r.write(".githost/config", "status: STATUS.md\n");
        r.commit("STATUS.md", "# S\n", "status");
        r.commit(".claude/skills/x.md", "# Private skill\n", "private skill");
        r.commit("docs/.notes/y.md", "# Nested private\n", "nested");
        r.commit("docs/a.md", "# Public\n", "public");
        let v = run(&r, "refs/heads/main", &[]);
        let notes: Vec<&str> = v["notes"].as_array().unwrap().iter().map(|n| n["path"].as_str().unwrap()).collect();
        assert_eq!(notes, vec!["docs/a.md"]);
        let subjects: Vec<&str> = v["activity"].as_array().unwrap().iter().map(|a| a["subject"].as_str().unwrap()).collect();
        assert!(!subjects.contains(&"private skill"), "{subjects:?}");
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

/// `RECORD_REPO=<a clone> cargo test -p githost-engine record_of_a_real_repository -- --ignored --nocapture`:
/// the summary of a real repository's remote branches (origin/*), for looking at by eye.
#[cfg(test)]
mod real {
    #[test]
    #[ignore]
    fn record_of_a_real_repository() {
        let Ok(dir) = std::env::var("RECORD_REPO") else { return };
        let g = gix::open(&dir).unwrap();
        let mut tips = Vec::new();
        for r in g.references().unwrap().remote_branches().unwrap().flatten() {
            let name = r.name().as_bstr().to_string();
            let Some(b) = name.strip_prefix("refs/remotes/origin/") else { continue };
            if b == "HEAD" {
                continue;
            }
            tips.push(serde_json::json!([format!("refs/heads/{b}"), r.id().to_string()]));
        }
        let v = super::record(&g, &serde_json::json!({"head": "refs/heads/main", "tips": tips, "prev": []})).unwrap();
        println!("{}", serde_json::to_string_pretty(&v).unwrap());
    }
}
