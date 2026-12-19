//! The issue index (docs/API.md "The board"): the front matter of every issue file, for boards.
//!
//! An issue is any `*.md` under `<project>/<issues>/`, where `issues:` in `.githost/config` names
//! the folder relative to each project; its project is the deepest project whose folder holds it.
//! The Repo DO keeps the index in SQL (apps/gateway/src/repo/record.ts) and asks for it with the
//! record pass, so it costs no extra engine call:
//! - **A diff** when the index was built from the default branch's previous tip with the same
//!   places (`sig`: the `issues:` folder and the project set): the issue files old → new changed,
//!   at most MAX_FILES, each with its front matter and the keys that changed (`changed_keys`, for
//!   watches: a reorder changes only the order key). Over the bound, or out of budget: a rebuild.
//! - **A page of a rebuild** otherwise: every issue file at the tip, in path order after `cursor`,
//!   at most MAX_FILES, and the cursor for the next page (null on the last).
//!
//! A project's issues are read at its branch's tip (`Sources`: `project/{name}`) when it has one,
//! as its status is; the root's issues at the default branch's. A README in a folder is the
//! folder's description (`issue_readme`), never an issue.
//!
//! Comments (shape C, program notebooks/issues-index.md): a `*.md` directly in `<dir>/<slug>/`
//! is a comment on `<dir>/<slug>.md` exactly when that issue file exists at the same tip
//! (`comment_of`), a README included; otherwise it is an issue in a subfolder, as before. A
//! comment carries its issue's path, its body, and the commit that added it (`added_by`, null when
//! the walks don't find it: its author is then unknown, never guessed); an issue its `added_by` too. Adding or removing an issue
//! file whose folder holds files this push didn't add or remove with it turns them from issues into
//! comments or back: a rebuild. Issues carry their body too, the conversation's opening entry.
//!
//! Every tree read counts against the record's budgets (`Rec::entries`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use gix::ObjectId;
use gix::bstr::ByteSlice;
use serde_json::{Map, Value, json};

use super::{Rec, Res, hidden, truncate};

/// Issue files a diff reports, and a rebuild page lists, at most.
pub(super) const MAX_FILES: usize = 500; // the gateway's repo/record-notify.ts DIFF_FILES
/// Keys kept from one file's front matter, and a value's length (characters; a longer one ends in
/// "…"). 200 keys is past any board's fields (a schema names a few), and the whole front matter
/// stays within the file's 1 MiB (BLOB_MAX), well under a Durable Object row's 2 MB. A file with
/// more keys keeps its first 200: front matter is for fields, and prose belongs in the body.
const FRONT_KEYS: usize = 200;
const VALUE_CHARS: usize = 500;
/// A file's body kept (bytes, after the front matter).
const BODY_BYTES: usize = 16 * 1024;
/// Commits a pass walks to find the commits that added and changed its files: in the push's range,
/// then in history (all pending files at once), each within its own tree and entry budgets.
const WALK_RANGE: usize = 500;
const WALK_HISTORY: usize = 2000;
const WALK_TREES: usize = 20_000;
const WALK_ENTRIES: usize = 400_000;
/// `found`'s walk: every commit to this many, for at most SEEK_FILES files the passes' walks missed.
const DEEP_HISTORY: usize = 100_000;
const DEEP_TREES: usize = 200_000;
const DEEP_ENTRIES: usize = 4_000_000;
/// Files `found` seeks at once.
pub(super) const SEEK_FILES: usize = 50;
/// A subject's history: the front-matter keys whose changes it records, and the entries one pass
/// reports for one subject at most (the gateway keeps the last 50 across passes).
const HISTORY_KEYS: [&str; 4] = ["state", "assignees", "labels", "rank"];
const HISTORY_PER_SUBJECT: usize = 50;

/// Where a project's issues are read when it has a branch (`project/{name}`): project → (branch
/// name, tip). Projects without one, and the root, are read at the default branch.
pub(super) type Sources = BTreeMap<String, (String, ObjectId)>;

/// How index files are read: change it when a file reads differently (2: empty front-matter lists
/// kept; 3: schema files; 4: a branched project's issues are its branch and main, unioned; 5:
/// issues and comments carry their blob id, an edit's base).
const READING: &str = "5\0";

/// The issue folders an index is built for, and which projects read their issues from a branch: a
/// change makes the next pass a rebuild.
pub(super) fn sig(places: &[String], projects: &[String], sources: &Sources) -> String {
    // FNV-1a, 64 bits: a fingerprint, not a secret. READING goes in first, so changing how files
    // are read rebuilds every index once.
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in READING.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    let names = places.iter().flat_map(|d| d.bytes().chain([0]));
    // Without branches, the fingerprint is what it was before them.
    let branched = sources.iter().flat_map(|(p, (b, _))| p.bytes().chain(*b"=").chain(b.bytes()).chain([0]));
    for b in names.chain(projects.iter().flat_map(|p| p.bytes().chain([0]))).chain(branched) {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// One index file a diff reports: path, project, new and old blob, and for a comment its issue;
/// for a branched project's issue folder, where the new one is read from.
struct Changed {
    path: String,
    project: String,
    new: Option<ObjectId>,
    old: Option<ObjectId>,
    from: From,
    issue: Option<String>,
}

/// Where a file of a branched project's issue folder is read from (`union`): the project's
/// branch, `main`, or the branch where both changed it since they last met (`diverged`).
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
enum From {
    #[default]
    Main,
    Branch,
    Diverged,
}

/// A branched project's issue folder as read: each file's path, blob, and the side it comes from.
type Folder = BTreeMap<String, (ObjectId, From)>;

/// Three-way, by path, against the version where the two last met (`base`; a missing file is a
/// version too): the side that changed it since wins, and where both did and differ, the
/// branch's, marked diverged. A file the branch deleted while main changed it shows main's,
/// marked diverged: a deletion has no card to carry the mark.
fn union(main: &BTreeMap<String, ObjectId>, branch: &BTreeMap<String, ObjectId>, base: &BTreeMap<String, ObjectId>) -> Folder {
    let mut out = Folder::new();
    for path in main.keys().chain(branch.keys()) {
        let (m, b, o) = (main.get(path), branch.get(path), base.get(path));
        let pick = if m == b {
            m.map(|id| (*id, From::Branch))
        } else if m == o {
            b.map(|id| (*id, From::Branch))
        } else if b == o {
            m.map(|id| (*id, From::Main))
        } else {
            b.or(m).map(|id| (*id, From::Diverged))
        };
        if let Some(v) = pick {
            out.insert(path.clone(), v);
        }
    }
    out
}

/// The issue `path` comments on, if it is a comment: a `*.md` directly in `<dir>/<slug>/` where
/// `<dir>/<slug>.md` (not a README) exists, as `exists` says. Only for issue places' files.
fn comment_of(path: &str, mut exists: impl FnMut(&str) -> Res<bool>) -> Res<Option<String>> {
    let Some((dir, _)) = path.rsplit_once('/') else { return Ok(None) };
    let issue = format!("{dir}.md");
    if is_readme(&issue) || !exists(&issue)? {
        return Ok(None);
    }
    Ok(Some(issue))
}

/// The folder an issue of `project` lives in.
fn folder(project: &str, issues: &str) -> String {
    if project.is_empty() { issues.to_string() } else { format!("{project}/{issues}") }
}

/// An issue folder's schema file names (program product notebooks/conversations-2026-12-13.md,
/// "Issue schemas and the board"), directly in the folder: the gateway picks the first present.
pub(super) const SCHEMA_NAMES: [&str; 3] = ["schema.yaml", "schema.yml", "schema.json"];
/// A schema file's text kept, at most (bytes; past it the gateway reads it as malformed).
const SCHEMA_BYTES: usize = 64 * 1024;

/// The project whose issues folder holds `path` (the deepest), if `path` is an index file: a
/// `*.md` at any depth, or a schema file directly in the folder.
pub(super) fn project_of<'a>(path: &str, issues: &str, projects: &'a [String]) -> Option<&'a str> {
    if hidden(path) {
        return None;
    }
    let md = path.ends_with(".md");
    projects
        .iter()
        .filter(|p| {
            let f = folder(p, issues);
            path.strip_prefix(&f).and_then(|r| r.strip_prefix('/')).is_some_and(|rest| md || SCHEMA_NAMES.contains(&rest))
        })
        .max_by_key(|p| p.len())
        .map(String::as_str)
}

/// Whether `path` is a schema file (by name; project_of says whether it sits in an issue folder).
fn is_schema(path: &str) -> bool {
    SCHEMA_NAMES.contains(&path.rsplit('/').next().unwrap_or(path))
}

/// The project of an index file under any of `places`: the deepest project wins.
pub(super) fn place_of<'a>(path: &str, places: &[String], projects: &'a [String]) -> Option<&'a str> {
    places.iter().filter_map(|d| project_of(path, d, projects)).max_by_key(|p| p.len())
}

impl Rec<'_> {
    /// The index's answer for this pass: a diff from `from`, or a page of a rebuild.
    #[allow(clippy::too_many_arguments)]
    /// The index of a repository whose places hold nothing yet (record.rs `has_parts`): a finished
    /// rebuild of no files, so the Repo DO keeps where it was built from, and the push that adds
    /// the first issue file is a diff, told of like any other, not a rebuild that tells no one.
    pub(super) fn empty_index(&mut self, head: ObjectId, places: &[String], projects: &[String], sources: &Sources) -> Res<Value> {
        let read: Map<String, Value> = sources.values().map(|(b, t)| (b.clone(), json!(t.to_string()))).collect();
        let at = self.g.find_commit(head)?.time().map(|t| t.seconds).unwrap_or(0) * 1000;
        Ok(json!({"mode": "page", "sig": sig(places, projects, sources), "built_from": head.to_string(), "sources": read, "at": at, "files": [], "next": null, "truncated": false}))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn issues(&mut self, head: ObjectId, places: &[String], projects: &[String], sources: &Sources, from: Option<ObjectId>, prev_sig: Option<&str>, prev_sources: &HashMap<String, ObjectId>, cursor: Option<&str>) -> Res<Value> {
        let now_sig = sig(places, projects, sources);
        // The branch tips this answer read, for the next pass's diff.
        let read: Map<String, Value> = sources.values().map(|(b, t)| (b.clone(), json!(t.to_string()))).collect();
        let branch_of = |project: &str| sources.get(project).map(|(b, _)| b.clone());
        // Where a branched project's file is read from: its branch (named on the file), or main
        // (no branch), and whether both changed it since they met.
        let mark = |f: &mut Value, branch: Option<String>, from: Option<From>| {
            match (branch, from) {
                (Some(_), Some(From::Main)) | (None, _) => {}
                (Some(b), _) => f["branch"] = json!(b),
            }
            if from == Some(From::Diverged) {
                f["diverged"] = json!(true);
            }
        };
        let at = self.g.find_commit(head)?.time().map(|t| t.seconds).unwrap_or(0) * 1000;
        if let (Some(old), Some(s), None) = (from, prev_sig, cursor)
            && s == now_sig
            && let Some(files) = self.issue_diff(head, old, places, projects, sources, prev_sources)?
        {
            let mut out = Vec::new();
            let mut ids = HashMap::new();
            for Changed { path, project, new, old, issue, from } in files {
                if let Some(id) = new {
                    ids.insert(path.clone(), id);
                }
                let old_front = old.map(|id| self.front(id)).transpose()?;
                let mut f = match new {
                    Some(id) => self.file(&path, &project, id, issue.as_deref())?,
                    None => json!({"path": path, "project": project, "kind": "issue", "deleted": true}),
                };
                let mut keys = changed_keys(f["front"].as_object(), old_front.as_ref().map(|f| &f.1));
                // `#body` (no front-matter key starts with `#`): the text after the front matter
                // changed too, so a watch can tell a reorder (only the order key) from an edit.
                if let (Some(n), Some(o)) = (new, old)
                    && n != o
                    && self.body_differs(n, o)?
                {
                    keys.insert(0, BODY_KEY.to_string());
                }
                f["changed_keys"] = json!(keys);
                if old.is_none() {
                    f["new"] = json!(true);
                }
                if new.is_some() {
                    mark(&mut f, branch_of(&project), Some(from));
                }
                out.push(f);
            }
            // Issues a commit in the pass changed and a later one changed back: listed unchanged, so
            // their history is read and each commit's events are raised (undone).
            let listed: HashSet<String> = out.iter().filter_map(|f| f["path"].as_str().map(str::to_string)).collect();
            let room = MAX_FILES.saturating_sub(out.len());
            for (path, project, id, from) in self.undone(head, old, places, projects, sources, prev_sources, &listed, room)? {
                ids.insert(path.clone(), id);
                let mut f = self.file(&path, &project, id, None)?;
                f["changed_keys"] = json!([]);
                mark(&mut f, branch_of(&project), Some(from));
                out.push(f);
            }
            // The commit that added each new issue and comment: its author and time.
            let added: HashSet<String> = out.iter().filter(|f| (f["kind"] == "comment" || f["kind"] == "issue") && f.get("deleted").is_none() && f["new"] == true).filter_map(|f| f["path"].as_str().map(str::to_string)).collect();
            // And who changed each one last: an issue's or comment's time is its last change, not
            // the push's tip.
            let changed: HashSet<String> = out.iter().filter(|f| (f["kind"] == "issue" || f["kind"] == "comment") && f.get("deleted").is_none()).filter_map(|f| f["path"].as_str().map(str::to_string)).collect();
            for f in out.iter_mut() {
                if let Some(o) = f.as_object_mut() {
                    o.remove("new");
                }
            }
            // From every tip read, past the last pass's: a branch's file was changed on the branch.
            let tips: Vec<ObjectId> = [head].into_iter().chain(sources.values().map(|(_, t)| *t)).collect();
            let hidden: Vec<ObjectId> = [old].into_iter().chain(prev_sources.values().copied()).collect();
            self.commits_of(&tips, &hidden, &mut out, &Seek { added, changed, ids, deep: false })?;
            let history = self.history(head, old, sources, prev_sources, &out)?;
            // Last, with what's left of the budget: the index's own reads come first.
            let notes = self.notes(head, old, places, projects)?;
            return Ok(json!({"mode": "diff", "sig": now_sig, "built_from": head.to_string(), "sources": read, "at": at, "files": out, "history": history, "notes": notes}));
        }
        // A page of a rebuild: every issue file at its source's tip (the default branch, or its
        // project's branch), in path order.
        let tree = self.tree_of(head)?;
        let mut all: Vec<(String, String, ObjectId)> = Vec::new();
        let mut truncated = false;
        // A branched project's issue files: where each is read from (union).
        let mut froms: HashMap<String, From> = HashMap::new();
        for d in places {
            for p in projects {
                let dir = folder(p, d);
                let mut listed = Vec::new();
                match sources.get(p) {
                    Some((_, tip)) => match self.folder_of(&dir, head, *tip)? {
                        Some((f, _)) => {
                            for (path, (id, from)) in f {
                                froms.insert(path.clone(), from);
                                listed.push((path, String::new(), id));
                            }
                        }
                        None => truncated = true,
                    },
                    None => match self.entry_path(Some(tree), &dir)? {
                        Some((m, id)) if m.is_tree() => truncated |= !self.list_md(id, &dir, &mut listed)?,
                        _ => {}
                    },
                }
                // Each file's project: the deepest whose folder holds it, read where that project's are.
                for (path, _, id) in listed {
                    if place_of(&path, places, projects) == Some(p.as_str()) {
                        all.push((path, p.clone(), id));
                    }
                }
            }
        }
        all.sort_by(|a, b| a.0.cmp(&b.0));
        all.dedup_by(|a, b| a.0 == b.0);
        // Comments: files beside an issue file of the same place and project, read at the same tip.
        let issues_here: HashSet<(String, String)> = all.iter().map(|f| (f.0.clone(), f.1.clone())).collect();
        let mut on: HashMap<String, String> = HashMap::new();
        for (path, project, _) in &all {
            if path.ends_with(".md")
                && let Some(issue) = comment_of(path, |c| Ok(issues_here.contains(&(c.to_string(), project.clone()))))?
            {
                on.insert(path.clone(), issue);
            }
        }
        let rest: Vec<_> = all.into_iter().filter(|f| cursor.is_none_or(|c| f.0.as_str() > c)).collect();
        let more = rest.len() > MAX_FILES;
        let mut out = Vec::new();
        let mut ids = HashMap::new();
        for (path, project, id) in rest.into_iter().take(MAX_FILES) {
            ids.insert(path.clone(), id);
            let mut f = self.file(&path, &project, id, on.get(&path).map(String::as_str))?;
            mark(&mut f, branch_of(&project), froms.get(&path).copied());
            out.push(f);
        }
        let next = if more { out.last().map(|f| f["path"].clone()) } else { None };
        // A rebuild knows nothing of who added each issue and comment: find their adding commits
        // in history.
        let added: HashSet<String> = out.iter().filter(|f| f["kind"] == "comment" || f["kind"] == "issue").filter_map(|f| f["path"].as_str().map(str::to_string)).collect();
        // And each issue's and comment's last change: its time, which a rebuild must not take
        // from the tip (null when the bounded walk doesn't reach it: unknown, never the tip's).
        let changed: HashSet<String> = out.iter().filter(|f| f["kind"] == "comment" || f["kind"] == "issue").filter_map(|f| f["path"].as_str().map(str::to_string)).collect();
        let tips: Vec<ObjectId> = [head].into_iter().chain(sources.values().map(|(_, t)| *t)).collect();
        self.commits_of(&tips, &[], &mut out, &Seek { added, changed, ids, ..Seek::default() })?;
        Ok(json!({"mode": "page", "sig": now_sig, "built_from": head.to_string(), "sources": read, "at": at, "files": out, "next": next, "truncated": truncated}))
    }

    /// Who added each of `seek`'s files and the commit that made the version it has (its blob,
    /// when given), from all of history from `head` and with budgets of its own: files a pass's
    /// bounded walk missed (a rebuild of a long history), sought a few at a time so the record
    /// fills them in over its passes. `{path: {added_by, changed_by}}`, each null when not found.
    pub(super) fn found(&mut self, head: ObjectId, seek: &[(String, Option<ObjectId>)]) -> Res<Value> {
        let mut out: Vec<Value> = seek.iter().take(SEEK_FILES).map(|(p, _)| json!({"path": p, "kind": "issue"})).collect();
        let added: HashSet<String> = seek.iter().take(SEEK_FILES).map(|(p, _)| p.clone()).collect();
        let ids: HashMap<String, ObjectId> = seek.iter().take(SEEK_FILES).filter_map(|(p, id)| Some((p.clone(), (*id)?))).collect();
        let changed: HashSet<String> = ids.keys().cloned().collect();
        self.commits_of(&[head], &[], &mut out, &Seek { added, changed, ids, deep: true })?;
        let mut m = Map::new();
        for f in out {
            let Some(p) = f["path"].as_str() else { continue };
            m.insert(p.to_string(), json!({"added_by": f.get("added_by").cloned().unwrap_or(Value::Null), "changed_by": f.get("changed_by").cloned().unwrap_or(Value::Null)}));
        }
        Ok(Value::Object(m))
    }

    /// The issue files that differ between the last pass and this one, folder by folder, each
    /// folder at its source (the default branch, or its project's branch), each comment with its
    /// issue. None when there are more than MAX_FILES, the budget ran out, a branch's previous tip
    /// is unknown, or an issue file came or went beside files that didn't: rebuild.
    fn issue_diff(&mut self, head: ObjectId, old: ObjectId, places: &[String], projects: &[String], sources: &Sources, prev_sources: &HashMap<String, ObjectId>) -> Res<Option<Vec<Changed>>> {
        let (ht, hot) = (self.tree_of(head)?, self.tree_of(old)?);
        let mut out: Vec<Changed> = Vec::new();
        for (p, d) in projects.iter().flat_map(|p| places.iter().map(move |d| (p, d))) {
            let dir = folder(p, d);
            if let Some((b, tip)) = sources.get(p) {
                let Some(was) = prev_sources.get(b) else { return Ok(None) };
                match self.branched_diff(&dir, p, places, projects, (head, *tip), (old, *was))? {
                    Some(mut files) => out.append(&mut files),
                    None => return Ok(None),
                }
                if out.len() > MAX_FILES || self.budget == 0 || self.entry_budget == 0 {
                    return Ok(None);
                }
                continue;
            }
            let (nt, ot) = (ht, hot);
            let sub = |e: Option<(gix::objs::tree::EntryMode, ObjectId)>| e.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
            let (n, o) = (sub(self.entry_path(Some(nt), &dir)?), sub(self.entry_path(Some(ot), &dir)?));
            if n == o {
                continue;
            }
            let first = out.len();
            for (rel, nb, ob) in self.diff(n, o)? {
                let path = format!("{dir}/{rel}");
                if place_of(&path, places, projects) == Some(p.as_str()) && !out.iter().any(|o| o.path == path) {
                    out.push(Changed { path, project: p.clone(), new: nb, old: ob, issue: None, from: From::Main });
                }
            }
            // A present file's kind at the new tip: a comment when its issue file is there.
            for o in &mut out[first..] {
                if o.new.is_some() && o.path.ends_with(".md") {
                    o.issue = comment_of(&o.path, |c| Ok(self.entry_path(Some(nt), c)?.is_some_and(|(m, _)| m.is_blob())))?;
                }
            }
            // An issue file that came or went: its folder's files change kind unless each came or
            // went with it.
            for i in first..out.len() {
                let (path, came) = (out[i].path.clone(), out[i].old.is_none());
                if out[i].new.is_some() == out[i].old.is_some() || is_readme(&path) || !path.ends_with(".md") {
                    continue;
                }
                let folder = path.trim_end_matches(".md");
                let Some((m, id)) = self.entry_path(Some(if came { nt } else { ot }), folder)? else { continue };
                if !m.is_tree() {
                    continue;
                }
                let Some(es) = self.entries(id)? else { return Ok(None) };
                for (name, mode, _) in es {
                    let name = name.to_str_lossy();
                    if !mode.is_blob() || !name.ends_with(".md") || name.starts_with('.') {
                        continue;
                    }
                    let child = format!("{folder}/{name}");
                    let with = out.iter().any(|o| o.path == child && (if came { o.old.is_none() } else { o.new.is_none() }));
                    if !with {
                        return Ok(None);
                    }
                }
            }
            // diff() stops at DIFF_FILES and at the budget: either may have hidden files.
            if out.len() > MAX_FILES || self.budget == 0 || self.entry_budget == 0 || out.len() >= super::DIFF_FILES {
                return Ok(None);
            }
        }
        Ok(Some(out))
    }

    /// Issue files that a commit in the pass changed but that its ends hold alike: a change a later
    /// commit in the same pass undid (a label off and then on, closed and reopened). The diff
    /// between the ends leaves them out, so without this their commits would never be read and the
    /// record would raise no event for either change (githost/githost#304). Each comes back as
    /// (path, project, the blob read, where it's read from), for the pass to list with no changed
    /// keys. Each source's range is walked as `history` walks it, within WALK_RANGE commits and the
    /// walks' budgets, each commit's issue folders against its first parent's; at most `room` files.
    #[allow(clippy::too_many_arguments)]
    fn undone(&mut self, head: ObjectId, old: ObjectId, places: &[String], projects: &[String], sources: &Sources, prev_sources: &HashMap<String, ObjectId>, listed: &HashSet<String>, room: usize) -> Res<Vec<(String, String, ObjectId, From)>> {
        // Per range (its new tip, its old one): the folders read there, each with its project.
        let mut ranges: BTreeMap<(ObjectId, ObjectId), Vec<(String, String)>> = BTreeMap::new();
        for (p, d) in projects.iter().flat_map(|p| places.iter().map(move |d| (p, d))) {
            let range = match sources.get(p) {
                Some((b, tip)) => match prev_sources.get(b) {
                    Some(was) => (*tip, *was),
                    None => continue,
                },
                None => (head, old),
            };
            ranges.entry(range).or_default().push((folder(p, d), p.clone()));
        }
        let mut touched: BTreeMap<String, String> = BTreeMap::new();
        let sub = |e: Option<(gix::objs::tree::EntryMode, ObjectId)>| e.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
        for ((new, was), dirs) in &ranges {
            self.limits(WALK_TREES, WALK_ENTRIES);
            let walk = self.g.rev_walk([*new]).with_hidden([*was]).all()?;
            for info in walk.take(WALK_RANGE) {
                if self.budget == 0 || self.entry_budget == 0 || touched.len() >= room {
                    break;
                }
                let info = info?;
                let tree = Some(self.tree_of(info.id)?);
                let parent = match info.parent_ids.first() {
                    Some(p) => Some(self.tree_of(*p)?),
                    None => None,
                };
                for (dir, p) in dirs {
                    let (at, then) = (sub(self.entry_path(tree, dir)?), sub(self.entry_path(parent, dir)?));
                    if at == then {
                        continue;
                    }
                    for (rel, _, _) in self.diff(at, then)? {
                        let path = format!("{dir}/{rel}");
                        if path.ends_with(".md") && !is_readme(&path) && !listed.contains(&path) && place_of(&path, places, projects) == Some(p.as_str()) {
                            touched.entry(path).or_insert_with(|| p.clone());
                        }
                    }
                }
            }
        }
        let mut out = Vec::new();
        let head_tree = Some(self.tree_of(head)?);
        let mut folders: HashMap<String, Option<Folder>> = HashMap::new();
        for (path, p) in touched {
            // Read where the pass reads it: main's tip, or a branched project's union.
            let read = match sources.get(&p) {
                Some((_, tip)) => {
                    let Some(top) = places.iter().map(|d| folder(&p, d)).find(|f| path.starts_with(&format!("{f}/"))) else { continue };
                    if !folders.contains_key(&top) {
                        let f = self.folder_of(&top, head, *tip)?.map(|(f, _)| f);
                        folders.insert(top.clone(), f);
                    }
                    folders.get(&top).and_then(|f| f.as_ref()).and_then(|f| f.get(&path).copied())
                }
                None => self.id_at(head_tree, &path)?.map(|id| (id, From::Main)),
            };
            // Gone at the end (filed and dropped in one pass): nothing to tell of it here.
            let Some((id, from)) = read else { continue };
            // An issue, not a comment: a comment's events come with its issue's history.
            if comment_of(&path, |c| Ok(self.entry_path(head_tree, c)?.is_some_and(|(m, _)| m.is_blob())))?.is_some() {
                continue;
            }
            out.push((path, p, id, from));
        }
        Ok(out)
    }

    /// A branched project's issue folder between two passes: its union now (`now`: main's tip and
    /// the branch's) against its union then. Skipped, at the cost of the merge bases, when the
    /// folder is the same tree on both sides and at the base as before. A file that changed only
    /// where it's read from is reported too, so its card says so. None: rebuild (the budget ran
    /// out, or an issue file came or went without its comments).
    fn branched_diff(&mut self, dir: &str, p: &str, places: &[String], projects: &[String], now: (ObjectId, ObjectId), then: (ObjectId, ObjectId)) -> Res<Option<Vec<Changed>>> {
        let Some((nf, nids)) = self.folder_of(dir, now.0, now.1)? else { return Ok(None) };
        let Some((of, oids)) = self.folder_of(dir, then.0, then.1)? else { return Ok(None) };
        let mut out: Vec<Changed> = Vec::new();
        if nids == oids {
            return Ok(Some(out));
        }
        for path in nf.keys().chain(of.keys().filter(|k| !nf.contains_key(*k))) {
            let (n, o) = (nf.get(path), of.get(path));
            if n == o {
                continue;
            }
            if place_of(path, places, projects) == Some(p) {
                let issue = match n {
                    Some(_) if path.ends_with(".md") => comment_of(path, |c| Ok(nf.contains_key(c)))?,
                    _ => None,
                };
                out.push(Changed { path: path.clone(), project: p.to_string(), new: n.map(|v| v.0), old: o.map(|v| v.0), issue, from: n.map_or(From::Main, |v| v.1) });
            }
        }
        // An issue file that came or went: its comments must come or go with it, else their kind
        // changes without their being listed: rebuild.
        for c in &out {
            if c.new.is_some() == c.old.is_some() || is_readme(&c.path) || !c.path.ends_with(".md") {
                continue;
            }
            let came = c.old.is_none();
            let prefix = format!("{}/", c.path.trim_end_matches(".md"));
            let side = if came { &nf } else { &of };
            for child in side.keys().filter(|k| k.strip_prefix(prefix.as_str()).is_some_and(|rest| !rest.contains('/') && rest.ends_with(".md") && !rest.starts_with('.'))) {
                if !out.iter().any(|o| &o.path == child && (if came { o.old.is_none() } else { o.new.is_none() })) {
                    return Ok(None);
                }
            }
        }
        Ok(Some(out))
    }

    /// Where `head` and a branch's `tip` last met: of the commits both reach, one that no other
    /// such commit reaches, found with the date-free marks ahead and behind use (`reach`,
    /// `beyond`, ≤ MARK_COUNT and MAX_COUNT). None when the walks don't meet within their caps.
    fn base_of(&mut self, head: ObjectId, tip: ObjectId) -> Res<Option<ObjectId>> {
        if head == tip {
            return Ok(Some(head));
        }
        let marked = self.reach(head)?;
        let (_, meet, _) = self.beyond(tip, &marked, super::MAX_COUNT)?;
        // A meeting commit another one reaches (through the marks) is an older common ancestor.
        let mut older: HashSet<ObjectId> = HashSet::new();
        for m in &meet {
            let mut stack: Vec<ObjectId> = marked.parents.get(m).cloned().unwrap_or_default();
            while let Some(id) = stack.pop() {
                if older.insert(id)
                    && let Some(ps) = marked.parents.get(&id)
                {
                    stack.extend(ps.iter().copied());
                }
            }
        }
        let best = marked.order.iter().find(|id| meet.contains(*id) && !older.contains(*id)).copied();
        Ok(best.or_else(|| meet.first().copied()))
    }

    /// The index files under `dir` in a commit's tree (`*.md`, and a schema file), by path; None
    /// when the budget ran out first.
    fn files_at(&mut self, commit: Option<ObjectId>, dir: &str) -> Res<Option<BTreeMap<String, ObjectId>>> {
        let Some(c) = commit else { return Ok(Some(BTreeMap::new())) };
        let tree = self.tree_of(c)?;
        let mut listed = Vec::new();
        if let Some((m, id)) = self.entry_path(Some(tree), dir)?
            && m.is_tree()
            && !self.list_md(id, dir, &mut listed)?
        {
            return Ok(None);
        }
        Ok(Some(listed.into_iter().map(|(p, _, id)| (p, id)).collect()))
    }

    /// A branched project's issue folder as read: main's and the branch's, unioned against where
    /// they last met (`union`). Three listings and one merge base; None when the budget ran out.
    /// Also the folder's tree id on each side and at the base, which a diff compares to skip it.
    fn folder_of(&mut self, dir: &str, head: ObjectId, tip: ObjectId) -> Res<Option<(Folder, [Option<ObjectId>; 3])>> {
        let base = self.base_of(head, tip)?;
        let mut ids = [None; 3];
        let mut lists = Vec::new();
        for (i, c) in [Some(head), Some(tip), base].into_iter().enumerate() {
            if let Some(c) = c {
                let tree = self.tree_of(c)?;
                ids[i] = self.entry_path(Some(tree), dir)?.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
            }
            let Some(l) = self.files_at(c, dir)? else { return Ok(None) };
            lists.push(l);
        }
        let (Some(o), Some(b), Some(m)) = (lists.pop(), lists.pop(), lists.pop()) else { return Ok(None) };
        Ok(Some((union(&m, &b, &o), ids)))
    }

    /// Markdown written outside the issue folders between the index's tip and this
    /// one, on the default branch, for a push's tallies: how many files were added or changed, the
    /// first NOTE_PATHS by path, and `truncated` when the walk stopped early (DIFF_FILES, or the
    /// budget the index's own reads left). `.githost/` is configuration, never a note.
    fn notes(&mut self, head: ObjectId, old: ObjectId, places: &[String], projects: &[String]) -> Res<Value> {
        let (n, o) = (self.tree_of(head)?, self.tree_of(old)?);
        let changed = self.diff(Some(n), Some(o))?;
        let truncated = changed.len() >= super::DIFF_FILES || self.budget == 0 || self.entry_budget == 0;
        let folders: Vec<String> = projects.iter().flat_map(|p| places.iter().map(move |d| format!("{}/", folder(p, d)))).collect();
        let mut paths: Vec<String> = changed
            .into_iter()
            .filter(|(p, new, _)| new.is_some() && p.to_ascii_lowercase().ends_with(".md") && !p.starts_with(".githost/") && !folders.iter().any(|f| p.starts_with(f.as_str())))
            .map(|(p, _, _)| p)
            .collect();
        paths.sort();
        let count = paths.len();
        paths.truncate(NOTE_PATHS);
        Ok(json!({"count": count, "paths": paths, "truncated": truncated}))
    }

    /// Every `*.md` under a tree, recursively, as (path, project placeholder, blob). False when the
    /// budget ran out first.
    fn list_md(&mut self, tree: ObjectId, dir: &str, out: &mut Vec<(String, String, ObjectId)>) -> Res<bool> {
        let Some(es) = self.entries(tree)? else { return Ok(false) };
        for (name, mode, id) in es {
            if name.starts_with(b".") {
                continue;
            }
            let path = format!("{dir}/{}", name.to_str_lossy());
            if mode.is_tree() {
                if !self.list_md(id, &path, out)? {
                    return Ok(false);
                }
            } else if mode.is_blob() && (path.ends_with(".md") || is_schema(&path)) {
                // A schema file below the folder's top is no index file: project_of leaves it out.
                // The project is filled in by the caller (project_of).
                out.push((path, String::new(), id));
            }
        }
        Ok(true)
    }

    /// One index file: path, project, kind, title, front matter, and its body (after the front
    /// matter, ≤ BODY_BYTES); an issue and a comment also their blob id (`oid`: what an edit names
    /// as its base, so one made since is refused rather than overwritten); a comment (`issue`: the
    /// issue it is on) its issue's path.
    fn file(&self, path: &str, project: &str, id: ObjectId, issue: Option<&str>) -> Res<Value> {
        // An issue folder's schema file: its text, whole up to SCHEMA_BYTES, for the gateway to parse.
        if is_schema(path) && !path.ends_with(".md") {
            let (text, truncated) = match self.blob(id)? {
                Some(b) if b.len() <= SCHEMA_BYTES => (String::from_utf8_lossy(&b).into_owned(), false),
                _ => (String::new(), true),
            };
            return Ok(json!({"path": path, "project": project, "kind": "issue_schema", "title": "", "front": {}, "body": text, "body_truncated": truncated}));
        }
        let (heading, front) = self.front(id)?;
        let t = title(&front, heading, path);
        // In a comment folder everything is a comment, a README included.
        if let Some(issue) = issue {
            let (body, truncated) = self.body(id)?;
            return Ok(json!({"path": path, "project": project, "kind": "comment", "issue": issue, "title": t, "front": front, "oid": id.to_string(), "body": body, "body_truncated": truncated}));
        }
        let (body, truncated) = self.body(id)?;
        // A README describes its folder: never a card; its body is the description.
        if is_readme(path) {
            return Ok(json!({"path": path, "project": project, "kind": "issue_readme", "title": t, "front": front, "body": body, "body_truncated": truncated}));
        }
        Ok(json!({"path": path, "project": project, "kind": "issue", "title": t, "front": front, "oid": id.to_string(), "body": body, "body_truncated": truncated}))
    }

    /// A file's text after its front matter, at most BODY_BYTES, and whether it was cut.
    fn body(&self, id: ObjectId) -> Res<(String, bool)> {
        Ok(match self.blob(id)? {
            Some(b) => {
                let text = String::from_utf8_lossy(&b).into_owned();
                let body = front_matter(&text).1.to_string();
                let cut = body.len() > BODY_BYTES;
                (if cut { body[..body.floor_char_boundary(BODY_BYTES)].to_string() } else { body }, cut)
            }
            None => (String::new(), true),
        })
    }

    /// Finds, for the issues and comments in `out`, the commits that matter to the record, each as
    /// `{sha, subject, at, author}`:
    /// - `added_by`, on the paths in `added`: the commit where the file exists and in none of its
    ///   parents; null when not found.
    /// - `changed_by`, on the paths in `changed`: the commit that made the file the version read
    ///   (`ids`; it is there and in none of its parents); null when not found. A branched
    ///   project's file may be read from either side, so not simply the newest change.
    ///
    /// First the push's range (`tips` less `hidden`), then history from the tips (the default
    /// branch's and each branched project's), every pending file at once, at most the same number
    /// of commits however many tips; a folder whose tree is a parent's is skipped without reading
    /// its files.
    fn commits_of(&mut self, tips: &[ObjectId], hidden: &[ObjectId], out: &mut [Value], seek: &Seek) -> Res<()> {
        #[derive(Default)]
        struct Want {
            added: bool,
            changed: bool,
        }
        let sought = |f: &Value| (f["kind"] == "comment" || f["kind"] == "issue") && f.get("deleted").is_none();
        let mut want: HashMap<String, Want> = HashMap::new();
        for f in out.iter().filter(|f| sought(f)) {
            let path = f["path"].as_str().unwrap_or_default().to_string();
            let w = Want { added: seek.added.contains(&path), changed: seek.changed.contains(&path) };
            if w.added || w.changed {
                want.insert(path, w);
            }
        }
        let mut found: HashMap<(String, &str), Value> = HashMap::new();
        let range = (!hidden.is_empty()).then_some((hidden, WALK_RANGE));
        let history = if seek.deep { DEEP_HISTORY } else { WALK_HISTORY };
        let passes = range.into_iter().chain([(&[][..], history)]);
        for (hidden, limit) in passes {
            if want.is_empty() {
                break;
            }
            if seek.deep {
                self.limits(DEEP_TREES, DEEP_ENTRIES);
            } else {
                self.limits(WALK_TREES, WALK_ENTRIES);
            }
            let walk = self.g.rev_walk(tips.iter().copied()).with_hidden(hidden.iter().copied()).all()?;
            for info in walk.take(limit) {
                let info = info?;
                if want.is_empty() || self.budget == 0 || self.entry_budget == 0 {
                    break;
                }
                let tree = Some(self.tree_of(info.id)?);
                let parents: Vec<Option<ObjectId>> = info.parent_ids.iter().map(|p| self.tree_of(*p).map(Some)).collect::<Res<_>>()?;
                let dirs: HashSet<String> = want.keys().map(|p| p.rsplit_once('/').map_or(String::new(), |(d, _)| d.to_string())).collect();
                for dir in dirs {
                    let here = self.id_at(tree, &dir)?;
                    let mut same = false;
                    for pt in &parents {
                        if self.id_at(*pt, &dir)? == here {
                            same = true;
                        }
                    }
                    if here.is_none() || same {
                        continue;
                    }
                    let paths: Vec<String> = want.keys().filter(|p| p.rsplit_once('/').map_or("", |(d, _)| d) == dir).cloned().collect();
                    for path in paths {
                        let Some(id) = self.id_at(tree, &path)? else { continue };
                        let mut before: Vec<ObjectId> = Vec::new();
                        for pt in &parents {
                            if let Some(pid) = self.id_at(*pt, &path)? {
                                before.push(pid);
                            }
                        }
                        if before.contains(&id) {
                            continue;
                        }
                        let Some(w) = want.get_mut(&path) else { continue };
                        if w.added && before.is_empty() {
                            found.insert((path.clone(), "added_by"), self.commit(info.id)?);
                            w.added = false;
                        }
                        if w.changed && seek.ids.get(&path).is_none_or(|read| *read == id) {
                            found.insert((path.clone(), "changed_by"), self.commit(info.id)?);
                            w.changed = false;
                        }
                        if !w.added && !w.changed {
                            want.remove(&path);
                        }
                    }
                }
            }
        }
        for f in out.iter_mut().filter(|f| sought(f)) {
            let Some(p) = f["path"].as_str().map(str::to_string) else { continue };
            for (key, set) in [("added_by", &seek.added), ("changed_by", &seek.changed)] {
                if set.contains(&p) {
                    f[key] = found.remove(&(p.clone(), key)).unwrap_or(Value::Null);
                }
            }
        }
        Ok(())
    }

    /// Each changed issue's history in this push: the commits in the push's range that changed its
    /// file or its comments, newest first, each `{subject, sha, author, at, changed, body,
    /// comments}`. `changed` holds HISTORY_KEYS whose values differ from the first parent's, as
    /// `{key: {old, new}}` (null where absent); `body` is true when the text after the front matter
    /// changed; `comments`, the comment files the commit added or changed. A commit is listed for
    /// a file it changed against every parent (a merge that took one side's file unchanged is
    /// not). `created`: the commit added the issue file. Each source's range is walked: the
    /// default branch's, and a project branch's for the issues read there. Within WALK_RANGE
    /// commits and the walks' budgets, and HISTORY_PER_SUBJECT entries a subject: `cut` lists
    /// the subjects whose oldest entries in this push may be missing, so the record can say so.
    fn history(&mut self, head: ObjectId, old: ObjectId, sources: &Sources, prev_sources: &HashMap<String, ObjectId>, out: &[Value]) -> Res<Value> {
        // Per range (the branch's new tip, its old one): path -> (subject, is a comment).
        let mut ranges: BTreeMap<(String, String), HashMap<String, (String, bool)>> = BTreeMap::new();
        for f in out {
            if f.get("deleted").is_some() {
                continue;
            }
            let (Some(path), kind) = (f["path"].as_str(), f["kind"].as_str()) else { continue };
            let (subject, comment) = match kind {
                Some("issue") => (path.to_string(), false),
                Some("comment") => match f["issue"].as_str() {
                    Some(i) => (i.to_string(), true),
                    None => continue,
                },
                _ => continue,
            };
            let range = match f["branch"].as_str() {
                Some(b) => {
                    let new = sources.values().find(|(sb, _)| sb == b).map(|(_, t)| *t);
                    match (new, prev_sources.get(b)) {
                        (Some(n), Some(o)) => (n.to_string(), o.to_string()),
                        _ => continue,
                    }
                }
                None => (head.to_string(), old.to_string()),
            };
            ranges.entry(range).or_default().insert(path.to_string(), (subject, comment));
        }
        let mut entries: Vec<Value> = Vec::new();
        let mut per_subject: HashMap<String, usize> = HashMap::new();
        let mut cut: BTreeSet<String> = BTreeSet::new();
        for ((new, old), want) in ranges {
            let (new, old) = (ObjectId::from_hex(new.as_bytes())?, ObjectId::from_hex(old.as_bytes())?);
            self.limits(WALK_TREES, WALK_ENTRIES);
            let dirs: HashSet<String> = want.keys().map(|p| p.rsplit_once('/').map_or(String::new(), |(d, _)| d.to_string())).collect();
            let mut walk = self.g.rev_walk([new]).with_hidden([old]).all()?;
            let mut walked = 0;
            let complete = loop {
                let Some(info) = walk.next() else { break true };
                if walked == WALK_RANGE || self.budget == 0 || self.entry_budget == 0 {
                    break false;
                }
                walked += 1;
                let info = info?;
                let tree = Some(self.tree_of(info.id)?);
                let parents: Vec<Option<ObjectId>> = info.parent_ids.iter().map(|p| self.tree_of(*p).map(Some)).collect::<Res<_>>()?;
                // This commit's entry for each subject, in the order first seen.
                let mut here: Vec<Step> = Vec::new();
                for dir in &dirs {
                    let at = self.id_at(tree, dir)?;
                    let mut same = false;
                    for pt in &parents {
                        if self.id_at(*pt, dir)? == at {
                            same = true;
                        }
                    }
                    if at.is_none() || same {
                        continue;
                    }
                    let mut paths: Vec<&String> = want.keys().filter(|p| p.rsplit_once('/').map_or("", |(d, _)| d) == dir.as_str()).collect();
                    paths.sort();
                    for path in paths {
                        let Some(id) = self.id_at(tree, path)? else { continue };
                        let mut before: Vec<ObjectId> = Vec::new();
                        for pt in &parents {
                            if let Some(pid) = self.id_at(*pt, path)? {
                                before.push(pid);
                            }
                        }
                        if before.contains(&id) {
                            continue;
                        }
                        let Some((subject, comment)) = want.get(path) else { continue };
                        if per_subject.get(subject).copied().unwrap_or(0) >= HISTORY_PER_SUBJECT {
                            cut.insert(subject.clone());
                            continue;
                        }
                        let i = match here.iter().position(|e| &e.subject == subject) {
                            Some(i) => i,
                            None => {
                                here.push(Step { subject: subject.clone(), ..Step::default() });
                                here.len() - 1
                            }
                        };
                        let Some(e) = here.get_mut(i) else { continue };
                        if *comment {
                            e.comments.push(path.clone());
                            continue;
                        }
                        // Against the first parent's file: what this commit changed on its line.
                        let was = before.first().copied();
                        let (_, now) = self.front(id)?;
                        let then = match was {
                            Some(w) => self.front(w)?.1,
                            None => Map::new(),
                        };
                        for k in HISTORY_KEYS {
                            let (n, o) = (now.get(k).cloned().unwrap_or(Value::Null), then.get(k).cloned().unwrap_or(Value::Null));
                            if n != o {
                                e.changed.insert(k.to_string(), json!({"old": o, "new": n}));
                            }
                        }
                        e.body = match was {
                            Some(w) => self.body_differs(id, w)?,
                            None => true,
                        };
                        e.created = was.is_none();
                    }
                }
                if here.is_empty() {
                    continue;
                }
                let c = self.commit(info.id)?;
                for Step { subject, changed, body, comments, created } in here {
                    *per_subject.entry(subject.clone()).or_default() += 1;
                    entries.push(json!({"subject": subject, "sha": c["sha"], "author": c["author"], "at": c["at"], "changed": changed, "body": body, "comments": comments, "created": created}));
                }
            };
            if !complete {
                cut.extend(want.values().map(|(s, _)| s.clone()));
            }
        }
        Ok(json!({"entries": entries, "cut": cut}))
    }

    /// The object id at a path under a tree ("" is the tree itself).
    fn id_at(&mut self, tree: Option<ObjectId>, path: &str) -> Res<Option<ObjectId>> {
        if path.is_empty() {
            return Ok(tree);
        }
        Ok(self.entry_path(tree, path)?.map(|(_, id)| id))
    }

    /// A file's first heading and front matter.
    /// Whether two blobs' text after their front matter differs, read whole.
    fn body_differs(&self, a: ObjectId, b: ObjectId) -> Res<bool> {
        let (Some(x), Some(y)) = (self.blob(a)?, self.blob(b)?) else { return Ok(true) };
        let (x, y) = (String::from_utf8_lossy(&x), String::from_utf8_lossy(&y));
        Ok(front_matter(&x).1 != front_matter(&y).1)
    }

    fn front(&self, id: ObjectId) -> Res<(Option<String>, Map<String, Value>)> {
        let Some(b) = self.blob(id)? else { return Ok((None, Map::new())) };
        // The whole file (≤ BLOB_MAX, already read): front matter past any fixed slice would have no
        // closing `---` in it, and the file would lose every key, its state included.
        let text = String::from_utf8_lossy(&b);
        let (front, body) = front_matter(&text);
        let heading = body.lines().map(str::trim).find(|l| l.starts_with('#')).map(|l| l.trim_start_matches('#').trim().to_string()).filter(|h| !h.is_empty());
        Ok((heading, front))
    }
}

/// Paths a push's notes name at most (the rest are counted).
const NOTE_PATHS: usize = 5;

/// Whether an index file is its folder's README (`README.md`, any case).
fn is_readme(path: &str) -> bool {
    path.rsplit('/').next().is_some_and(|n| n.eq_ignore_ascii_case("readme.md"))
}

/// One commit's entry in an issue's history, as `history` builds it.
#[derive(Default)]
struct Step {
    subject: String,
    changed: Map<String, Value>,
    body: bool,
    comments: Vec<String>,
    created: bool,
}

/// The paths whose commits `commits_of` looks for.
#[derive(Default)]
struct Seek {
    added: HashSet<String>,
    changed: HashSet<String>,
    /// The version of each file read, which `changed_by` must have made.
    ids: HashMap<String, ObjectId>,
    /// All of history, with budgets of its own (`found`): files whose commits a pass's walk missed.
    deep: bool,
}

/// `title`, else the first heading, else the file name without `.md`.
fn title(front: &Map<String, Value>, heading: Option<String>, path: &str) -> String {
    let name = || path.rsplit('/').next().unwrap_or(path).trim_end_matches(".md").to_string();
    let t = front.get("title").and_then(Value::as_str).map(str::to_string).or(heading).unwrap_or_else(name);
    truncate(&t, VALUE_CHARS)
}

/// In `changed_keys`, before the sorted keys: the body changed as well as (or instead of) the front matter.
pub const BODY_KEY: &str = "#body";

/// The keys whose values differ (a file added or deleted: all of its keys), sorted.
fn changed_keys(new: Option<&Map<String, Value>>, old: Option<&Map<String, Value>>) -> Vec<String> {
    let empty = Map::new();
    let (n, o) = (new.unwrap_or(&empty), old.unwrap_or(&empty));
    let mut keys: Vec<String> = n.keys().chain(o.keys()).filter(|k| n.get(*k) != o.get(*k)).cloned().collect();
    keys.sort();
    keys.dedup();
    keys
}

/// A file's front matter (between a first line `---` and the next `---`) and the rest. Read
/// leniently, since issue files are written by hand: top-level `key: value` strings, `[a, b]` and
/// `- item` lists; anything else (nested or inline maps, block scalars) is skipped, never an error.
/// So every value is a string or a list of strings, and a board's column or rank is always text.
pub(super) fn front_matter(text: &str) -> (Map<String, Value>, &str) {
    let mut out = Map::new();
    let Some(rest) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) else { return (out, text) };
    let Some(end) = rest.find("\n---").map(|i| i + 1).or_else(|| rest.starts_with("---").then_some(0)) else { return (out, text) };
    let body_at = rest[end..].find('\n').map_or(rest.len(), |i| end + i + 1);
    let mut list_key: Option<String> = None;
    for line in rest[..end].lines() {
        let l = line.trim_end();
        if l.trim().is_empty() || l.trim_start().starts_with('#') {
            continue;
        }
        if let Some(item) = l.trim_start().strip_prefix("- ").filter(|_| l.starts_with(' ') || l.starts_with('-')) {
            if let Some(Value::Array(a)) = list_key.as_ref().and_then(|k| out.get_mut(k)) {
                a.push(Value::String(truncate(unquote(item.trim()), VALUE_CHARS)));
            }
            continue;
        }
        if l.starts_with(' ') || l.starts_with('\t') {
            // Nested: not ours, and a bare key above it opened a map, not an empty list.
            if let Some(k) = list_key.take().filter(|k| matches!(out.get(k), Some(Value::Array(a)) if a.is_empty())) {
                out.remove(&k);
            }
            continue;
        }
        list_key = None;
        let Some((k, v)) = l.split_once(':') else { continue };
        let (k, v) = (k.trim(), v.trim());
        if k.is_empty() || out.len() >= FRONT_KEYS {
            continue;
        }
        if v.is_empty() {
            // A block list may follow.
            out.insert(k.to_string(), json!([]));
            list_key = Some(k.to_string());
        } else if let Some(inner) = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
            let items: Vec<Value> = inner.split(',').map(|s| unquote(s.trim())).filter(|s| !s.is_empty()).map(|s| Value::String(truncate(s, VALUE_CHARS))).collect();
            out.insert(k.to_string(), Value::Array(items));
        } else if !matches!(v.chars().next(), Some('|' | '>' | '{' | '&' | '*' | '!')) {
            out.insert(k.to_string(), Value::String(truncate(unquote(v), VALUE_CHARS)));
        }
    }
    // A key with no value and no list items under it is kept, as an empty list: front matter is
    // whole, and `assignees:` and `assignees: []` both say "none" the one way.
    (out, &rest[body_at.min(rest.len())..])
}

fn unquote(s: &str) -> &str {
    let b = s.as_bytes();
    if b.len() >= 2 && ((b[0] == b'"' && b[b.len() - 1] == b'"') || (b[0] == b'\'' && b[b.len() - 1] == b'\'')) { &s[1..s.len() - 1] } else { s }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_front_matter_leniently() {
        let t = "---\ntitle: \"Fix: the board\"\nstate: doing\nrank: a0V\nassignees: [ana, 'bo']\nlabels:\n  - ui\n  - a11y\nmeta:\n  nested: skipped\nowner: {name: ana}\nnotes: |\n  block\nempty:\n---\n# Heading\n\nBody.\n";
        let (f, body) = front_matter(t);
        assert_eq!(Value::Object(f), json!({"title": "Fix: the board", "state": "doing", "rank": "a0V", "assignees": ["ana", "bo"], "labels": ["ui", "a11y"], "empty": []}));
        let (f, _) = front_matter("---\nassignees: []\nlabels: [ ]\nstate: todo\n---\n");
        assert_eq!(Value::Object(f), json!({"assignees": [], "labels": [], "state": "todo"}), "empty lists are kept, as written");
        assert_eq!(body, "# Heading\n\nBody.\n");
        assert_eq!(front_matter("# No front matter\n").0.len(), 0);
        assert_eq!(front_matter("---\nstate: x\n").0.len(), 0, "unclosed: not front matter");
    }

    #[test]
    fn changed_keys_and_issue_paths() {
        let a = json!({"state": "todo", "rank": "a0"});
        let b = json!({"state": "todo", "rank": "a1"});
        assert_eq!(changed_keys(b.as_object(), a.as_object()), vec!["rank"]);
        assert_eq!(changed_keys(None, a.as_object()), vec!["rank", "state"]);
        let projects = vec!["".to_string(), "projects/web".to_string()];
        assert_eq!(project_of("issues/x.md", "issues", &projects), Some(""));
        assert_eq!(project_of("projects/web/issues/y/z.md", "issues", &projects), Some("projects/web"));
        assert_eq!(project_of("projects/web/notes/z.md", "issues", &projects), None);
        assert_eq!(project_of("issues/.hidden/z.md", "issues", &projects), None);
        assert_eq!(project_of("issues/x.txt", "issues", &projects), None);
        let issues = ["issues".to_string()];
        let tasks = ["tasks".to_string()];
        let none = Sources::new();
        assert_ne!(sig(&issues, &projects, &none), sig(&issues, &projects[..1], &none));
        assert_ne!(sig(&issues, &projects, &none), sig(&tasks, &projects, &none), "another issue folder: rebuilds");
        let branched: Sources = [("projects/web".to_string(), ("project/web".to_string(), ObjectId::null(gix::hash::Kind::Sha1)))].into();
        assert_ne!(sig(&issues, &projects, &none), sig(&issues, &projects, &branched), "a project gaining a branch: rebuilds");
        assert_eq!(place_of("projects/web/issues/d.md", &issues, &projects), Some("projects/web"));
        assert_eq!(place_of("issues/x.md", &issues, &projects), Some(""));
        assert_eq!(place_of("projects/web/notes/d.md", &issues, &projects), None);
    }
}
