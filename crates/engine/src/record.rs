//! The record summary (docs/api/record.md "Record"): what a program's repository says about itself, in
//! one answer the Repo DO stores and serves without calling the engine again. Computed after ref
//! updates (the Repo DO's alarm, coalesced), never on a read.
//!
//! `{head: ref|null, tips: [[name, oid]]}` → `{githost, config, built_from,
//! ref, status, projects, notes, branches, branches_total, activity, for_you}`. Only a repository
//! with a `.githost/` folder on its default branch has a record: without one the answer is
//! `{githost: false}`. Its places come from `.githost/config` (config.rs): `status:` and `plan:`
//! (a file name, or names tried in order). The root is always a project; below it, any directory
//! holding one is a project, at any depth; `projects: {include, exclude}` globs narrow which count, and the old
//! `projects: [folder/]` is ignored with a warning. A project's branch is `branch:`, by default
//! `project/{name}`. Any other missing key, or a config that doesn't parse, leaves that section
//! out (null), with no guessing. `tips` are the branches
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

use super::{Res, config, markdown};

mod issues;

/// Branches listed, at most (the default first, then the most recently committed).
const MAX_BRANCHES: usize = 100;
/// Tips read at all; more are left out of everything.
const MAX_TIPS: usize = 10_000;
/// The places a repository's files are found in when `.githost/config` doesn't name them (or
/// there's no config): the status and plan file names, and the issue and decision folders.
const CONVENTION: [(&str, &str); 4] = [("status", "STATUS.md"), ("plan", "PLAN.md"), ("issues", "issues"), ("decisions", "decisions")];
/// A project's branch when `.githost/config` names none.
const DEFAULT_BRANCH: &str = "project/{name}";
/// Ahead and behind stop counting here, per side: lower bounds past it (`capped`).
const MAX_COUNT: usize = 1_000;
/// Commits of the default branch's history marked before counting a branch against it (`Reach`).
const MARK_COUNT: usize = 10 * MAX_COUNT;
/// Commits the default branch's walk reads (status, projects, notes).
const SCAN: usize = 3_000;
/// Projects detected and summarized, at most (by path); `projects_truncated` past it.
const MAX_PROJECTS: usize = 500;
/// Tree reads (directories visited) and tree entries read, by detection, by the default branch's
/// walk, and by the walk of other branches' work: each phase stops where either runs out, so a
/// repository with a million files costs no more than these (detection: `projects_truncated`).
const DETECT_TREES: usize = 20_000;
const DETECT_ENTRIES: usize = 400_000;
const WALK_TREES: usize = 60_000;
const WALK_ENTRIES: usize = 1_000_000;
const BRANCH_TREES: usize = 40_000;
const BRANCH_ENTRIES: usize = 600_000;
/// Commits not on the default branch the walk of other branches' work reads, in all.
const BRANCH_SCAN: usize = 2_000;
/// A project's status document, at most, and all projects' together (past it: markdown null).
const PROJECT_STATUS_BYTES: usize = 16 * 1024;
const PROJECT_STATUS_TOTAL: usize = 2 * 1024 * 1024;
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
/// Tree reads and entries by everything else together.
const TREE_BUDGET: usize = 20_000;
const ENTRY_BUDGET: usize = 400_000;
/// Files a commit's diff lists, at most.
const DIFF_FILES: usize = 300;
/// for_you: lines read under one file's "For you" heading, and in all.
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
    // Link templates for rendered status documents (`links`: blob, tree and raw, each with `{ref}`
    // and `{path}`), as the README's: without them, relative links are left as written.
    let links = ["blob", "tree", "raw"].map(|k| o.get("links").and_then(|l| l.get(k)).and_then(Value::as_str).map(str::to_string));
    let mut r = Rec { g, commits: HashMap::new(), reaches: HashMap::new(), budget: TREE_BUDGET, entry_budget: ENTRY_BUDGET, attributed: HashMap::new(), shown: HashMap::new(), links };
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
            "branches_total": tips.len(), "activity": r.activity(&tips, None, &HashSet::new(), None)?, "for_you": []}));
    };

    // The places: by convention, each overridden by `.githost/config` at the default branch's tip
    // when it has one (config.rs). A key that's absent means the convention; `issues: []` turns
    // that part off; a config that doesn't parse leaves everything out, as before.
    let root = r.tree_of(head)?;
    let githost_tree = match r.entry(Some(root), ".githost")? {
        Some((mode, id)) if mode.is_tree() => Some(id),
        _ => None,
    };
    let parsed = match githost_tree {
        Some(_) => match r.blob_at(head, ".githost/config")? {
            Some(b) => config::parse(&String::from_utf8_lossy(&b)),
            None => json!({"keys": {}, "builtins": {}, "warnings": []}),
        },
        None => json!({"keys": {}, "builtins": {}, "warnings": []}),
    };
    let broken = parsed.get("error").is_some();
    let names = |key: &str| -> Vec<String> {
        let given = config::list(&parsed, key).or_else(|| (!broken).then(|| CONVENTION.iter().filter(|(k, _)| *k == key).map(|(_, v)| v.to_string()).collect()));
        given.unwrap_or_default().into_iter().map(|p| p.trim_matches('/').to_string()).filter(|p| !p.is_empty()).collect()
    };
    // `status:` and `plan:` are file names (or lists, tried in order). The root is a project; any
    // directory below holding one is too; `projects: {include, exclude}` are globs from the root.
    let status_names = names("status");
    let plan_names = names("plan");
    let globs = (names("projects.include"), names("projects.exclude"));
    // A project's branch: `project/{name}` unless `branch:` says otherwise ({name} is the project's
    // own directory name, at any depth). A value without `{name}` turns it off; a branch that
    // doesn't exist just leaves the project's `branch` null.
    let branch_pattern = match config::list(&parsed, "branch") {
        None if !broken => Some(DEFAULT_BRANCH.to_string()),
        None => None,
        Some(l) => l.into_iter().next().filter(|b| b.contains("{name}")),
    };
    let markers: Vec<String> = status_names.iter().chain(plan_names.iter()).cloned().collect();
    let default_name = head_name.as_deref().unwrap_or("").trim_start_matches("refs/heads/").to_string();
    // Detection reuses the last pass's projects when no marker file came or went since (`places`,
    // which the Repo DO keeps and sends back): a push costs a diff of what it changed, never a
    // walk of the whole tree.
    let sig = json!([markers, globs.0, globs.1]).to_string();
    r.limits(DETECT_TREES, DETECT_ENTRIES);
    let kept = match o.get("places") {
        Some(m) if m.get("sig").and_then(Value::as_str) == Some(sig.as_str()) => {
            let from = m.get("from").and_then(Value::as_str).and_then(|h| ObjectId::from_hex(h.as_bytes()).ok());
            let projects: Option<Vec<String>> = m.get("projects").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect());
            match (from, projects, m.get("truncated").and_then(Value::as_bool)) {
                (Some(from), Some(p), Some(t)) if r.markers_kept(from, root, &markers)? => Some((p, t)),
                _ => None,
            }
        }
        _ => None,
    };
    r.limits(DETECT_TREES, DETECT_ENTRIES);
    let (detected, projects_truncated) = match kept {
        Some(k) => k,
        None => r.detect(head, &markers, &globs)?,
    };
    let places_memo = json!({"from": head.to_string(), "sig": sig, "projects": detected, "truncated": projects_truncated});
    // The index's places (record/issues.rs): `issues:` and `decisions:`, the first folder of each.
    let index: Vec<(issues::Kind, String)> =
        [(issues::Kind::Issue, "issues"), (issues::Kind::Decision, "decisions")].into_iter().filter_map(|(k, key)| names(key).first().map(|d| (k, d.clone()))).collect();
    let root_status = r.first_file(head, "", &status_names)?;
    // A repository with none of the files (no config, no project below the root, no status, plan,
    // issue or decision folder at the root) has nothing to summarize: its pass stops here, at the
    // cost of the root's entries and the push's diff.
    let mut has_parts = githost_tree.is_some() || detected.len() > 1 || root_status.is_some() || r.first_file(head, "", &plan_names)?.is_some();
    for (_, d) in &index {
        has_parts = has_parts || r.entry_path(Some(root), d)?.is_some_and(|e| e.0.is_tree());
    }
    let config = json!({"tree": githost_tree.map(|t| t.to_string()), "parsed": parsed, "status": status_names, "plan": plan_names});
    // A project's issues are read from its branch when it has one, as its status is.
    let sources: issues::Sources = detected
        .iter()
        .filter(|p| !p.is_empty())
        .filter_map(|p| {
            let b = branch_pattern.as_ref()?.replace("{name}", p.rsplit('/').next().unwrap_or(""));
            let tip = tips.iter().find(|t| t.0 == format!("refs/heads/{b}"))?.1;
            Some((p.clone(), (b, tip)))
        })
        .collect();
    if !has_parts {
        // No issue file yet: an empty index (record/issues.rs empty_index), so the first one is a diff.
        let issues = if index.is_empty() { Value::Null } else { r.empty_index(head, &index, &detected, &sources)? };
        return Ok(json!({"githost": true, "config": config, "places": places_memo, "markdown_version": markdown::VERSION, "built_from": head.to_string(), "ref": head_name, "status": null, "plan": null,
            "issues": issues, "projects": [], "projects_truncated": false, "notes": [], "branches": [], "branches_total": tips.len(), "activity": [], "for_you": []}));
    }
    let places = Places { status: root_status, status_names: status_names.clone(), projects: detected.clone(), index: index.clone() };
    // The issue index (record/issues.rs): asked for with every pass, so it costs no engine call of
    // its own. `summary: false` asks for the index alone (a rebuild's later pages).
    let issues = if index.is_empty() {
        Value::Null
    } else {
        let ask = o.get("issues").cloned().unwrap_or(Value::Null);
        let from = ask.get("from").and_then(Value::as_str).and_then(|h| ObjectId::from_hex(h.as_bytes()).ok());
        let prev_sources: HashMap<String, ObjectId> = ask
            .get("sources")
            .and_then(Value::as_object)
            .map(|m| m.iter().filter_map(|(b, v)| Some((b.clone(), ObjectId::from_hex(v.as_str()?.as_bytes()).ok()?))).collect())
            .unwrap_or_default();
        r.limits(TREE_BUDGET, ENTRY_BUDGET);
        let mut v = r.issues(head, &index, &detected, &sources, from, ask.get("sig").and_then(Value::as_str), &prev_sources, ask.get("cursor").and_then(Value::as_str))?;
        // Files the record has no adding commit for: sought in all of history, a few a pass.
        let seek: Vec<(String, Option<ObjectId>)> = ask
            .get("seek")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| Some((x.get("path")?.as_str()?.to_string(), x.get("oid").and_then(Value::as_str).and_then(|h| ObjectId::from_hex(h.as_bytes()).ok()))))
                    .take(issues::SEEK_FILES)
                    .collect()
            })
            .unwrap_or_default();
        if !seek.is_empty() && v.is_object() {
            v["found"] = r.found(head, &seek)?;
        }
        v
    };
    if o.get("summary") == Some(&Value::Bool(false)) {
        return Ok(json!({"githost": true, "places": places_memo, "built_from": head.to_string(), "issues": issues}));
    }
    let tip_of: HashMap<&str, ObjectId> = tips.iter().map(|t| (t.0.as_str(), t.1)).collect();
    // A project's branch and its tip, when it has one: where its files are read.
    let branch_of = |path: &str| -> Option<(String, ObjectId)> {
        let name = path.rsplit('/').next().unwrap_or("");
        let b = branch_pattern.as_ref().filter(|_| !path.is_empty())?.replace("{name}", name);
        tip_of.get(format!("refs/heads/{b}").as_str()).map(|t| (b, *t))
    };
    // The status documents the walks look for the makers of.
    r.limits(TREE_BUDGET, ENTRY_BUDGET);
    for p in places.projects.iter().filter(|p| !p.is_empty()) {
        let branch = branch_of(p);
        let at = branch.as_ref().map_or(head, |b| b.1);
        if let Some(f) = r.first_file(at, p, &status_names)? {
            let tree = r.tree_of(at)?;
            if let Some((_, blob)) = r.entry_path(Some(tree), &f)? {
                r.shown.insert(f, Shown { blob, on_branch: branch.is_some(), made: None });
            }
        }
    }
    r.limits(WALK_TREES, WALK_ENTRIES);
    let walk = r.default_walk(head, &places)?;
    r.limits(BRANCH_TREES, BRANCH_ENTRIES);
    let elsewhere = r.branch_walk(&tips, head, &places)?;
    r.limits(TREE_BUDGET, ENTRY_BUDGET);
    let status = match &places.status {
        Some(p) => {
            let last = walk.status_last.map(|id| r.commit(id)).transpose()?.unwrap_or(Value::Null);
            r.document(head, p, STATUS_BYTES, last, &default_name)?
        }
        None => Value::Null,
    };
    let mut for_you: Vec<Value> = Vec::new();
    // Every project: its files, and its work: non-merge commits attributed to it (the deepest
    // project holding a changed path), on the default branch and on any other branch.
    let mut projects: Vec<Value> = Vec::new();
    let mut docs_left = PROJECT_STATUS_TOTAL;
    for (pi, p) in walk.projects.iter().enumerate() {
        let name = p.path.rsplit('/').next().unwrap_or("").to_string();
        // Newest first; on a tie, the other branch's (its work is the live one).
        let mut work: Vec<(ObjectId, String)> = elsewhere[pi].iter().map(|(id, bi)| (*id, tips[*bi].0.trim_start_matches("refs/heads/").to_string())).collect();
        work.extend(p.hits.iter().map(|id| (*id, default_name.clone())));
        let mut activity = Vec::new();
        for (id, b) in work {
            let mut v = r.commit(id)?;
            v["branch"] = json!(b);
            v["project"] = json!(r.attributed.get(&id).cloned().unwrap_or_default());
            activity.push(v);
        }
        activity.sort_by_key(|v| std::cmp::Reverse(v["at"].as_i64().unwrap_or(0)));
        activity.truncate(PROJECT_COMMITS);
        let mut last = activity.first().map(|v| {
            let mut v = v.clone();
            if let Some(o) = v.as_object_mut() {
                o.remove("branch");
                o.remove("project");
            }
            v
        });
        if p.path.is_empty() && last.is_none() {
            last = walk.status_last.map(|id| r.commit(id)).transpose()?;
        }
        let last = last.unwrap_or(Value::Null);
        let mut authors: Vec<Value> = Vec::new();
        for a in activity.iter().map(|v| &v["author"]) {
            if authors.len() < PROJECT_AUTHORS && !authors.iter().any(|x| x["email"].as_str().map(str::to_lowercase) == a["email"].as_str().map(str::to_lowercase)) {
                authors.push(a.clone());
            }
        }
        // A project's files are read where its status is fresh: its branch, when it has one.
        // The root's lines date from its status document's last change, not its newest work.
        let root_last = if p.path.is_empty() { walk.status_last.map(|id| r.commit(id)).transpose()? } else { None };
        let mut at = (head, default_name.clone(), root_last.unwrap_or_else(|| last.clone()));
        let branch = match branch_of(&p.path) {
            Some((bname, tip)) => {
                let (ahead, behind, ac, bc) = r.ahead_behind(tip, head)?;
                let own = r.own_last(tip, head)?.unwrap_or(tip);
                let blast = r.commit(own)?;
                let line = match r.first_file(tip, &p.path, &status_names)? {
                    Some(f) => r.status_line(tip, &f)?,
                    None => None,
                };
                at = (tip, bname.clone(), blast.clone());
                json!({"name": bname, "sha": tip.to_string(), "ahead": ahead, "behind": behind, "capped": ac || bc, "ahead_capped": ac, "behind_capped": bc, "last": blast, "status_line": line})
            }
            None => Value::Null,
        };
        let (fc, fb, fl) = at;
        // A project's status is its writer's: the commit that made it, never the project's newest
        // work (a card moved after it isn't a word of it). Null past the walks' bounds.
        let status_file = r.first_file(fc, &p.path, &status_names)?;
        let made = status_file.as_ref().and_then(|f| r.shown.get(f)).and_then(|s| s.made);
        let made = made.map(|id| r.commit(id)).transpose()?;
        let mut lines = Vec::new();
        for (file, last) in [(status_file.clone(), made.as_ref().unwrap_or(&fl)), (r.first_file(fc, &p.path, &plan_names)?, &fl)] {
            if let Some(f) = file {
                r.for_owner(&mut lines, fc, &f, &fb, Some(p.path.as_str()).filter(|x| !x.is_empty()), last)?;
            }
        }
        for l in &lines {
            if for_you.len() < FOR_OWNER {
                for_you.push(l.clone());
            }
        }
        let status_path = r.first_file(head, &p.path, &status_names)?;
        let (line, heading) = match &status_path {
            Some(f) => r.status_head(head, f)?,
            None => (None, None),
        };
        // Its status document, for its page (the root's is `status`), from where its status is fresh.
        let document = match status_file {
            Some(f) if !p.path.is_empty() => {
                let d = r.document(fc, &f, PROJECT_STATUS_BYTES.min(docs_left), made.unwrap_or(Value::Null), &fb)?;
                docs_left -= d["markdown"].as_str().map_or(0, str::len).min(docs_left);
                d
            }
            _ => Value::Null,
        };
        // Its status file's heading: the name it was started with, when it's that (the record's call).
        projects.push(json!({"path": p.path, "name": name, "heading": heading, "parent": places.parent_of(&p.path), "status_path": status_path, "status_line": line,
            "plan": r.plan(head, &p.path, &plan_names)?, "last": last, "authors": authors, "branch": branch, "for_owner": lines, "activity": activity,
            "status": document}));
    }
    let mut branches = Vec::new();
    for (name, tip, _) in tips.iter().take(MAX_BRANCHES) {
        let (ahead, behind, ac, bc) = r.ahead_behind(*tip, head)?;
        branches.push(json!({"name": name.trim_start_matches("refs/heads/"), "sha": tip.to_string(), "ahead": ahead, "behind": behind,
            "capped": ac || bc, "ahead_capped": ac, "behind_capped": bc, "last": r.commit(*tip)?}));
    }
    let activity = r.activity(&tips, head_name.as_deref(), &walk.on_default, Some(&places))?;
    let mut notes = Vec::new();
    for (path, id) in walk.notes {
        notes.push(json!({"path": path, "project": places.project_of(&path), "heading": r.heading(head, &path)?, "last": r.commit(id)?}));
    }
    let plan = r.plan(head, "", &plan_names)?;
    Ok(json!({"githost": true, "config": config, "places": places_memo, "markdown_version": markdown::VERSION, "built_from": head.to_string(), "ref": head_name, "status": status, "plan": plan, "issues": issues,
        "projects": projects, "projects_truncated": projects_truncated, "notes": notes,
        "branches": branches, "branches_total": tips.len(), "activity": activity, "for_you": for_you}))
}

/// Where the record's files are (.githost/config), and the projects detected.
struct Places {
    /// The status document: the first `status:` name that is a file at the root.
    status: Option<String>,
    /// `status:` names: each project's status file is the first of them it has.
    status_names: Vec<String>,
    /// Project directories ("" for the root), sorted.
    projects: Vec<String>,
    /// `issues:` and `decisions:`: the folders in each project whose *.md files are indexed (not notes).
    index: Vec<(issues::Kind, String)>,
}

impl Places {
    /// The deepest project holding `path` (a file or directory), if any: its path.
    fn project_of(&self, path: &str) -> Option<&str> {
        let mut at = path;
        loop {
            at = match at.rfind('/') {
                Some(i) => &at[..i],
                None if at.is_empty() => return None,
                None => "",
            };
            if let Ok(i) = self.projects.binary_search_by(|p| p.as_str().cmp(at)) {
                return Some(&self.projects[i]);
            }
            if at.is_empty() {
                return None;
            }
        }
    }

    /// Attribution: the projects holding a changed path most deeply (indexes), each once.
    fn hit(&self, changed: &[Changed]) -> Vec<usize> {
        let mut out: Vec<usize> = changed.iter().filter(|c| !hidden(&c.0)).filter_map(|c| self.project_of(&c.0)).filter_map(|p| self.projects.binary_search_by(|x| x.as_str().cmp(p)).ok()).collect();
        out.sort_unstable();
        out.dedup();
        out
    }

    /// The deepest project holding every project a commit counts toward (`hit`'s indexes): one
    /// project's work is its own, work across siblings is their nearest common project's. "" (the
    /// root) when it counts toward none.
    fn holding(&self, hit: &[usize]) -> String {
        let mut paths = hit.iter().map(|i| self.projects[*i].as_str());
        let Some(first) = paths.next() else {
            return String::new();
        };
        let mut common: Vec<&str> = if first.is_empty() { Vec::new() } else { first.split('/').collect() };
        for p in paths {
            let n = if p.is_empty() { 0 } else { p.split('/').zip(&common).take_while(|(a, b)| a == *b).count() };
            common.truncate(n);
        }
        let dir = common.join("/");
        if self.projects.binary_search(&dir).is_ok() {
            return dir;
        }
        self.project_of(&dir).unwrap_or_default().to_string()
    }

    /// The nearest project above a project (None for a top one).
    fn parent_of(&self, project: &str) -> Option<&str> {
        if project.is_empty() {
            return None;
        }
        self.project_of(project)
    }

    /// An issue file (record/issues.rs): issues have their own view, the board.
    fn is_issue(&self, path: &str) -> bool {
        issues::place_of(path, &self.index, &self.projects).is_some()
    }

    /// A status file: the status document, or any file with a `status:` name (projects' and others').
    fn is_status(&self, path: &str) -> bool {
        let base = path.rsplit('/').next().unwrap_or(path);
        self.status.as_deref() == Some(path) || self.status_names.iter().any(|n| n == path || n == base)
    }
}

/// A glob from the root against a directory path: `*` within one segment, `**` across any number.
fn glob(pattern: &str, path: &str) -> bool {
    fn seg(p: &str, s: &str) -> bool {
        match p.split_once('*') {
            None => p == s,
            Some((pre, rest)) => s.starts_with(pre) && (0..=s.len() - pre.len()).any(|i| s.is_char_boundary(pre.len() + i) && seg(rest, &s[pre.len() + i..])),
        }
    }
    fn go(p: &[&str], s: &[&str]) -> bool {
        match (p.first(), s.first()) {
            (None, None) => true,
            (Some(&"**"), _) => go(&p[1..], s) || (!s.is_empty() && go(p, &s[1..])),
            (Some(a), Some(b)) => seg(a, b) && go(&p[1..], &s[1..]),
            _ => false,
        }
    }
    let p: Vec<&str> = pattern.trim_matches('/').split('/').filter(|x| !x.is_empty()).collect();
    let s: Vec<&str> = path.split('/').filter(|x| !x.is_empty()).collect();
    go(&p, &s)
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

/// The first paragraph of Markdown that says something: from the first line that isn't empty, a
/// heading, a rule or a byline (a line wholly in emphasis or parentheses, like
/// `*design-director, 2026-12-11*`), its soft-wrapped lines joined with spaces, up to a blank line or
/// the start of another block. Past STATUS_LINE characters it ends at the last sentence that fits
/// (`. `, `! ` or `? `), else it's cut with "…".
fn first_paragraph(text: &str) -> Option<String> {
    let mut lines = text.lines().map(str::trim).skip_while(|l| l.is_empty() || l.starts_with('#') || *l == "---" || byline(l));
    let mut out = lines.next()?.to_string();
    let block = |l: &str| {
        l.is_empty() || l.starts_with(['#', '>', '|']) || ["- ", "* ", "+ ", "```", "---"].iter().any(|m| l.starts_with(m)) || l.split_once(". ").is_some_and(|(n, _)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    for l in lines {
        if block(l) || out.chars().count() > STATUS_LINE {
            break;
        }
        out.push(' ');
        out.push_str(l);
    }
    if out.chars().count() <= STATUS_LINE {
        return Some(out);
    }
    let head: String = out.chars().take(STATUS_LINE).collect();
    let end = ["。", ". ", "! ", "? "].iter().filter_map(|p| head.rfind(p).map(|i| i + p.trim_end().len())).max();
    Some(match end {
        Some(i) if i > 0 => head[..i].to_string(),
        _ => truncate(&out, STATUS_LINE),
    })
}

/// A document's first line, past any front matter, when it's a level-one heading (`# Coast path`).
fn first_heading(text: &str) -> Option<String> {
    let mut lines = text.lines().map(str::trim);
    let mut first = lines.find(|l| !l.is_empty())?;
    if first == "---" {
        lines.find(|l| *l == "---")?;
        first = lines.find(|l| !l.is_empty())?;
    }
    let h = first.strip_prefix("# ")?.trim().trim_end_matches('#').trim();
    (!h.is_empty()).then(|| truncate(h, LINE_CHARS))
}

/// A file at a commit: missing, too large to read (its size), or its bytes.
enum File {
    Missing,
    TooLarge(u64),
    Bytes(Vec<u8>),
}

/// The status line of a file over BLOB_MAX: what it is, and that it's too large to show.
fn too_large_line(path: &str, size: u64) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    format!("{name} is {:.1} MiB, over the 1 MiB a status is read to: open the file to read it", size as f64 / f64::from(1u32 << 20))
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
    /// The directory ("" for the root).
    path: String,
    /// Non-merge commits attributed to it, newest first (≤ PROJECT_COMMITS): the first is its last.
    hits: Vec<ObjectId>,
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
    /// What a base reaches (`reach`), kept for the pass: every branch is counted against the same one.
    reaches: HashMap<ObjectId, std::rc::Rc<Reach>>,
    /// Tree reads left, and tree entries left (`limits` sets both for each phase).
    budget: usize,
    entry_budget: usize,
    /// The deepest project each attributed commit counts toward (`Places::hit`), as the walks find
    /// them: activity rows read their `project` here before diffing again.
    attributed: HashMap<ObjectId, String>,
    /// Each project's status document, by path: who made the version its page shows.
    shown: HashMap<String, Shown>,
    /// Link templates for rendered documents: blob, tree, raw.
    links: [Option<String>; 3],
}

/// A project's status document as its page shows it, and the commit that made that version.
struct Shown {
    blob: ObjectId,
    /// Read from the project's branch: the default branch's walk may never meet its commit.
    on_branch: bool,
    made: Option<ObjectId>,
}

/// What a base reaches (`Rec::reach`): its commits in the order reached, each with its parents.
struct Reach {
    order: Vec<ObjectId>,
    parents: HashMap<ObjectId, Vec<ObjectId>>,
    complete: bool,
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

    fn limits(&mut self, trees: usize, entries: usize) {
        self.budget = trees;
        self.entry_budget = entries;
    }

    /// A tree's entries, or None once either budget (tree reads, entries read) is spent.
    fn entries(&mut self, id: ObjectId) -> Res<Option<Vec<Entry>>> {
        if self.budget == 0 || self.entry_budget == 0 {
            return Ok(None);
        }
        self.budget -= 1;
        let t = self.g.find_tree(id)?;
        let d = t.decode()?;
        self.entry_budget = self.entry_budget.saturating_sub(d.entries.len().max(1));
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
            let Some(e) = self.entry(at, part)? else {
                return Ok(None);
            };
            found = Some(e);
            at = e.0.is_tree().then_some(e.1);
        }
        Ok(found)
    }

    /// The blob at `path` in a commit's tree, if it is one and not too large.
    fn blob_at(&self, commit: ObjectId, path: &str) -> Res<Option<Vec<u8>>> {
        Ok(match self.file_at(commit, path)? {
            File::Bytes(b) => Some(b),
            File::Missing | File::TooLarge(_) => None,
        })
    }

    /// The file at `path` in a commit's tree: its bytes, or its size when it's over BLOB_MAX (it
    /// exists, and a page says it's too large rather than that it's absent), or missing.
    fn file_at(&self, commit: ObjectId, path: &str) -> Res<File> {
        let c = self.g.find_commit(commit)?;
        let Some(e) = c.tree()?.lookup_entry_by_path(path)? else {
            return Ok(File::Missing);
        };
        if e.mode().is_tree() || e.mode().is_commit() {
            return Ok(File::Missing);
        }
        let h = self.g.find_header(e.object_id())?;
        if h.size() > BLOB_MAX {
            return Ok(File::TooLarge(h.size()));
        }
        Ok(File::Bytes(self.g.find_blob(e.object_id())?.detach().data))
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
            // A file too large to read is still the one named: its page says it's too large.
            if !matches!(self.file_at(commit, &path)?, File::Missing) {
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

    /// A document's first paragraph that says something (`first_paragraph`), ≤ STATUS_LINE.
    fn status_line(&self, commit: ObjectId, path: &str) -> Res<Option<String>> {
        Ok(self.status_head(commit, path)?.0)
    }

    /// A status file's line (status_line) and its title: its first line when that's a level-one
    /// heading, past any front matter. One read of the file.
    fn status_head(&self, commit: ObjectId, path: &str) -> Res<(Option<String>, Option<String>)> {
        let b = match self.file_at(commit, path)? {
            File::Bytes(b) => b,
            File::Missing => return Ok((None, None)),
            File::TooLarge(n) => return Ok((Some(too_large_line(path, n)), None)),
        };
        let text = String::from_utf8_lossy(&b);
        Ok((first_paragraph(&text), first_heading(&text)))
    }

    /// A document's first heading, else its first line, else its file name.
    fn heading(&self, commit: ObjectId, path: &str) -> Res<String> {
        let name = || path.rsplit('/').next().unwrap_or(path).to_string();
        let Some(b) = self.blob_at(commit, path)? else {
            return Ok(name());
        };
        let text = String::from_utf8_lossy(&b);
        let lines = || text.lines().map(str::trim).filter(|l| !l.is_empty());
        let h = lines().find(|l| l.starts_with('#')).map(|l| l.trim_start_matches('#').trim().to_string()).filter(|l| !l.is_empty());
        Ok(truncate(&h.or_else(|| lines().next().map(str::to_string)).unwrap_or_else(name), LINE_CHARS))
    }

    /// A status document at `commit`: `{path, branch, markdown, truncated, last}`, its markdown at
    /// most `max` bytes (cut at a character boundary; null when `max` is 0), or null without the file.
    fn document(&mut self, commit: ObjectId, path: &str, max: usize, last: Value, branch: &str) -> Res<Value> {
        let b = match self.file_at(commit, path)? {
            File::Bytes(b) => b,
            File::Missing => return Ok(Value::Null),
            // There, and too large to read here: the page says so and links the file.
            File::TooLarge(n) => {
                return Ok(json!({"path": path, "branch": branch, "markdown": null, "truncated": true, "too_large": n, "last": last}));
            }
        };
        if max == 0 {
            return Ok(json!({"path": path, "branch": branch, "markdown": null, "truncated": true, "last": last}));
        }
        let truncated = b.len() > max;
        let mut end = b.len().min(max);
        while end > 0 && end < b.len() && (b[end] & 0xC0) == 0x80 {
            end -= 1;
        }
        let src = String::from_utf8_lossy(&b[..end]);
        let html = self.render(commit, path, branch, &src)?;
        Ok(json!({"path": path, "branch": branch, "markdown": src, "html": html, "truncated": truncated, "last": last}))
    }

    /// A document's Markdown as the README's is rendered (markdown.rs, sanitized), its relative
    /// links resolved against its folder at `commit` on `branch`.
    fn render(&self, commit: ObjectId, path: &str, branch: &str, src: &str) -> Res<String> {
        let dir = path.rsplit_once('/').map_or("", |(d, _)| d).to_string();
        let root = self.g.find_commit(commit)?.tree()?;
        let at = |t: &Option<String>| t.as_ref().map(|t| t.replace("{ref}", &markdown::encode_path(&format!("refs/heads/{branch}"))));
        let [blob, tree, raw] = [at(&self.links[0]), at(&self.links[1]), at(&self.links[2])];
        let resolve = |url: &str, kind: markdown::Target| -> Option<String> {
            let target = markdown::join(&dir, url);
            let t = match kind {
                markdown::Target::Image => raw.as_ref()?,
                markdown::Target::Link => {
                    let is_dir = target.is_empty() || url.ends_with('/') || root.clone().lookup_entry_by_path(&target).ok().flatten().is_some_and(|e| e.mode().is_tree());
                    if is_dir { tree.as_ref()? } else { blob.as_ref()? }
                }
            };
            Some(t.replace("{path}", &markdown::encode_path(&target)))
        };
        Ok(markdown::render(src, &resolve))
    }

    /// The commits `base` reaches, breadth first by parents, never by date, at most MARK_COUNT:
    /// each with its parents, in the order reached. Commit dates can't be trusted to order history
    /// (a clock behind, or rewritten history): a walk that hides `base` by date can count shared
    /// commits as a branch's own. Marking what `base` reaches first, then walking the branch
    /// against the marks, can't. `complete` is false when the cap stopped it.
    fn reach(&mut self, base: ObjectId) -> Res<std::rc::Rc<Reach>> {
        if let Some(r) = self.reaches.get(&base) {
            return Ok(r.clone());
        }
        let mut reach = Reach { order: Vec::new(), parents: HashMap::new(), complete: true };
        let mut queue = std::collections::VecDeque::from([base]);
        while let Some(id) = queue.pop_front() {
            if reach.parents.contains_key(&id) {
                continue;
            }
            if reach.order.len() >= MARK_COUNT {
                reach.complete = false;
                break;
            }
            let parents: Vec<ObjectId> = self.g.find_commit(id)?.parent_ids().map(|p| p.detach()).collect();
            queue.extend(parents.iter().filter(|p| !reach.parents.contains_key(*p)));
            reach.order.push(id);
            reach.parents.insert(id, parents);
        }
        let reach = std::rc::Rc::new(reach);
        self.reaches.insert(base, reach.clone());
        Ok(reach)
    }

    /// The commits `tip` reaches that `hidden` doesn't, breadth first (nearest the tip first), each
    /// with its parents, at most `limit`; the marked commits where the walk stopped (where the
    /// histories meet); and whether `limit` stopped it.
    #[allow(clippy::type_complexity)]
    fn beyond(&self, tip: ObjectId, hidden: &Reach, limit: usize) -> Res<(Vec<(ObjectId, Vec<ObjectId>)>, Vec<ObjectId>, bool)> {
        let (mut own, mut meet) = (Vec::new(), Vec::new());
        let mut seen: HashSet<ObjectId> = HashSet::new();
        let mut queue = std::collections::VecDeque::from([tip]);
        while let Some(id) = queue.pop_front() {
            if !seen.insert(id) {
                continue;
            }
            if hidden.parents.contains_key(&id) {
                meet.push(id);
                continue;
            }
            if own.len() >= limit {
                return Ok((own, meet, true));
            }
            let parents: Vec<ObjectId> = self.g.find_commit(id)?.parent_ids().map(|p| p.detach()).collect();
            queue.extend(parents.iter().copied());
            own.push((id, parents));
        }
        Ok((own, meet, false))
    }

    /// A branch's commits ahead of `base` and behind it (non-merge commits, each count ≤ MAX_COUNT,
    /// with whether the cap stopped it), without trusting commit dates (`reach`).
    fn ahead_behind(&mut self, tip: ObjectId, base: ObjectId) -> Res<(usize, usize, bool, bool)> {
        if tip == base {
            return Ok((0, 0, false, false));
        }
        let marked = self.reach(base)?;
        let (own, meet, mut ac) = self.beyond(tip, &marked, MAX_COUNT)?;
        let ahead = own.iter().filter(|(_, p)| p.len() <= 1).count();
        // Marks cut short that the branch's walk never met: it may have gone on into shared history.
        ac |= !marked.complete && meet.is_empty();
        // Behind: what `base` reaches that the branch doesn't, which is the marks less what the meeting
        // commits reach (every path from the tip into the marks passes one).
        let mut shared: HashSet<ObjectId> = HashSet::new();
        let mut stack = meet;
        while let Some(id) = stack.pop() {
            if shared.insert(id)
                && let Some(ps) = marked.parents.get(&id)
            {
                stack.extend(ps.iter().filter(|p| !shared.contains(*p)));
            }
        }
        let (mut behind, mut bc) = (0, false);
        for id in marked.order.iter().filter(|id| !shared.contains(*id)) {
            let ps = &marked.parents[id];
            if ps.len() <= 1 {
                if behind >= MAX_COUNT {
                    bc = true;
                    break;
                }
                behind += 1;
            }
            // Marks that stop short of history the branch doesn't reach: more may be behind.
            bc |= !marked.complete && ps.iter().any(|p| !marked.parents.contains_key(p));
        }
        Ok((ahead, behind, ac, bc))
    }

    /// A branch's commit of its own nearest its tip that isn't a merge (not reached by `base`; ≤ MAX_COUNT walked).
    fn own_last(&mut self, tip: ObjectId, base: ObjectId) -> Res<Option<ObjectId>> {
        let marked = self.reach(base)?;
        let (own, _, _) = self.beyond(tip, &marked, MAX_COUNT)?;
        Ok(own.into_iter().find(|(_, p)| p.len() <= 1).map(|(id, _)| id))
    }

    /// Work on other branches: their non-merge commits not on the default branch, each once (labeled
    /// with the first branch, newest tip first, that has it), attributed like the default branch's
    /// (≤ BRANCH_SCAN commits, ≤ MAX_COUNT a branch): per project, (commit, branch index), ≤ PROJECT_COMMITS.
    fn branch_walk(&mut self, tips: &[(String, ObjectId, i64)], head: ObjectId, places: &Places) -> Res<Vec<Vec<(ObjectId, usize)>>> {
        let mut hits: Vec<Vec<(ObjectId, usize)>> = vec![Vec::new(); places.projects.len()];
        if places.projects.is_empty() {
            return Ok(hits);
        }
        let mut seen: HashSet<ObjectId> = HashSet::new();
        let mut scanned = 0;
        'branches: for (bi, (_, tip, _)) in tips.iter().enumerate().take(MAX_BRANCHES) {
            if *tip == head {
                continue;
            }
            let marked = self.reach(head)?;
            let (own, _, _) = self.beyond(*tip, &marked, MAX_COUNT)?;
            for (id, parent_ids) in own {
                if !seen.insert(id) || parent_ids.len() > 1 {
                    continue;
                }
                if scanned >= BRANCH_SCAN || self.budget == 0 || self.entry_budget == 0 {
                    break 'branches;
                }
                scanned += 1;
                let c = self.g.find_commit(id)?;
                let tree = Some(c.tree_id()?.detach());
                let parent_tree = match parent_ids.first() {
                    Some(p) => Some(self.tree_of(*p)?),
                    None => None,
                };
                let changed = self.diff(tree, parent_tree)?;
                self.note_made(id, &changed, tree, parent_tree)?;
                let hit = places.hit(&changed);
                self.attributed.insert(id, places.holding(&hit));
                for i in hit {
                    if hits[i].len() < PROJECT_COMMITS {
                        hits[i].push((id, bi));
                    }
                }
            }
        }
        Ok(hits)
    }

    /// The lines under a "For you" heading in `path` at `commit`, appended to `out` (each
    /// once by path and text, ≤ FOR_OWNER in all).
    fn for_owner(&mut self, out: &mut Vec<Value>, commit: ObjectId, path: &str, branch: &str, project: Option<&str>, last: &Value) -> Res<()> {
        let Some(b) = self.blob_at(commit, path)? else {
            return Ok(());
        };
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
        let mut projects: Vec<Project> = places.projects.iter().map(|p| Project { path: p.clone(), hits: Vec::new() }).collect();
        let mut out = DefaultWalk { status_last: None, projects: Vec::new(), notes: Vec::new(), on_default: HashSet::new() };
        let mut seen_notes: HashSet<String> = HashSet::new();
        let mut note_commits = 0;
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
            let done = self.shown.values().all(|s| s.made.is_some() || s.on_branch)
                && (out.status_last.is_some() || places.status.is_none()) && note_commits >= NOTE_COMMITS && projects.iter().all(|p| p.hits.len() >= PROJECT_COMMITS);
            if done || self.budget == 0 {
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
            if let Some(sp) = &places.status
                && out.status_last.is_none()
                && self.entry_path(tree, sp)? != self.entry_path(parent_tree, sp)?
            {
                out.status_last = Some(id);
            }
            let changed = self.diff(tree, parent_tree)?;
            self.note_made(id, &changed, tree, parent_tree)?;
            let hit = places.hit(&changed);
            self.attributed.insert(id, places.holding(&hit));
            for i in hit {
                if projects[i].hits.len() < PROJECT_COMMITS {
                    projects[i].hits.push(id);
                }
            }
            if note_commits < NOTE_COMMITS {
                note_commits += 1;
                for (path, new, _) in &changed {
                    if out.notes.len() >= NOTES {
                        break;
                    }
                    if new.is_some() && path.ends_with(".md") && !hidden(path) && !places.is_status(path) && !places.is_issue(path) && seen_notes.insert(path.clone()) {
                        out.notes.push((path.clone(), id));
                    }
                }
            }
        }
        out.projects = projects;
        Ok(out)
    }

    /// Note `id` as the maker of each status document whose shown version it wrote, unless a newer
    /// commit already is. A diff cut at DIFF_FILES may have left one out, so those are looked up.
    fn note_made(&mut self, id: ObjectId, changed: &[Changed], tree: Option<ObjectId>, parent: Option<ObjectId>) -> Res<()> {
        for (path, new, _) in changed {
            if let Some(s) = self.shown.get_mut(path)
                && s.made.is_none()
                && *new == Some(s.blob)
            {
                s.made = Some(id);
            }
        }
        if changed.len() < DIFF_FILES {
            return Ok(());
        }
        let left: Vec<(String, ObjectId)> = self.shown.iter().filter(|(_, s)| s.made.is_none()).map(|(p, s)| (p.clone(), s.blob)).collect();
        for (path, blob) in left {
            let now = self.entry_path(tree, &path)?.map(|e| e.1);
            let before = self.entry_path(parent, &path)?.map(|e| e.1);
            // A spent budget reads as absent on either side: leave it unknown.
            if self.budget == 0 || self.entry_budget == 0 {
                break;
            }
            if now == Some(blob)
                && before != now
                && let Some(s) = self.shown.get_mut(&path)
            {
                s.made = Some(id);
            }
        }
        Ok(())
    }

    /// Whether no file named in `markers` came or went between a commit and the tree `now`: a
    /// diff of what changed, within the current budget. False when the diff ran out (a push over
    /// DIFF_FILES files, or the budget) or the commit can't be read: detection runs again.
    fn markers_kept(&mut self, from: ObjectId, now: ObjectId, markers: &[String]) -> Res<bool> {
        let Ok(c) = self.g.find_commit(from) else { return Ok(false) };
        let then = c.tree_id()?.detach();
        if then == now {
            return Ok(true);
        }
        let changed = self.diff(Some(now), Some(then))?;
        if changed.len() >= DIFF_FILES || self.budget == 0 || self.entry_budget == 0 {
            return Ok(false);
        }
        Ok(!changed.iter().any(|(p, new, old)| new.is_some() != old.is_some() && markers.iter().any(|m| p.rsplit('/').next() == Some(m.as_str()))))
    }

    /// The project directories at a commit: the root always (a repository with `.githost/` is a
    /// program, whatever its config names), and below it those holding a file named in `markers`,
    /// dot-directories skipped, narrowed by `projects.include` / `projects.exclude` globs. Breadth
    /// first within the tree budget; `true` when it ran out or past MAX_PROJECTS.
    fn detect(&mut self, commit: ObjectId, markers: &[String], globs: &(Vec<String>, Vec<String>)) -> Res<(Vec<String>, bool)> {
        let mut out = vec![String::new()];
        if markers.is_empty() {
            return Ok((out, false));
        }
        let mut queue = std::collections::VecDeque::from([(String::new(), self.tree_of(commit)?)]);
        let mut truncated = false;
        while let Some((dir, id)) = queue.pop_front() {
            let Some(es) = self.entries(id)? else {
                truncated = true;
                break;
            };
            let holds = es.iter().any(|e| !e.1.is_tree() && markers.iter().any(|m| e.0 == m.as_str()));
            let (include, exclude) = globs;
            let wanted = (include.is_empty() || include.iter().any(|g| glob(g, &dir))) && !exclude.iter().any(|g| glob(g, &dir));
            if holds && wanted && !dir.is_empty() {
                if out.len() >= MAX_PROJECTS {
                    truncated = true;
                    break;
                }
                out.push(dir.clone());
            }
            for e in es.into_iter().filter(|e| e.1.is_tree() && !e.0.starts_with(b".")) {
                let name = e.0.to_str_lossy();
                queue.push_back((if dir.is_empty() { name.into_owned() } else { format!("{dir}/{name}") }, e.2));
            }
        }
        out.sort();
        Ok((out, truncated))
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
        let n = match new {
            Some(t) => self.entries(t)?,
            None => Some(Vec::new()),
        };
        let o = match old {
            Some(t) => self.entries(t)?,
            None => Some(Vec::new()),
        };
        let (Some(n), Some(o)) = (n, o) else {
            return Ok(());
        };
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
        let o = match parent {
            Some(t) => self.entries(t)?.unwrap_or_default(),
            None => Vec::new(),
        };
        let changed = |a: &[Entry], b: &[Entry]| a.iter().filter(|e| !b.contains(e)).map(|e| e.0.clone()).collect::<Vec<_>>();
        let names: Vec<BString> = changed(&n, &o).into_iter().chain(changed(&o, &n)).collect();
        Ok(!names.is_empty() && names.iter().all(|x| x.starts_with(b".")))
    }

    /// The latest commits across all branches, newest first. A commit on the default branch's
    /// recent history is labeled with it; any other with the first branch whose walk reached it.
    /// Each row's `project` is the deepest project holding all its work ("" for the root): as the walks
    /// attributed it, else from its diff against its first parent (a merge: what it brought in),
    /// one diff for each of at most ACTIVITY rows.
    fn activity(&mut self, tips: &[(String, ObjectId, i64)], head: Option<&str>, on_default: &HashSet<ObjectId>, places: Option<&Places>) -> Res<Vec<Value>> {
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
            let project = match (self.attributed.get(&id), places) {
                (Some(p), _) => p.clone(),
                (None, Some(places)) => {
                    let parent = match c.parent_ids().next() {
                        Some(p) => Some(self.tree_of(p.detach())?),
                        None => None,
                    };
                    let changed = self.diff(Some(c.tree_id()?.detach()), parent)?;
                    places.holding(&places.hit(&changed))
                }
                (None, None) => String::new(),
            };
            v["project"] = json!(project);
            out.push(v);
        }
        Ok(out)
    }
}

/// A heading's text (lowercased, a closing colon dropped) is "For you" (or "For the owner") when
/// it is that, or starts with it followed by a colon or whitespace: "For you (deploy is your
/// call)" does, "For your review" and "For the owners" don't.
fn owner_heading(title: &str) -> bool {
    FOR_YOU_HEADINGS.iter().any(|h| title.strip_prefix(h).is_some_and(|rest| rest.is_empty() || rest.starts_with(':') || rest.starts_with(char::is_whitespace)))
}

/// The lines under a heading "For you" (see owner_heading; any level), up to the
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
            if owner_heading(&title) {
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
        assert_eq!(for_owner_lines("## For you\n- Pick.\n## For your review\nno\n# For you: spend\nApprove.\n"), vec![(2, "Pick.".to_string()), (6, "Approve.".to_string())]);
        assert_eq!(for_owner_lines("## For the owner (deploy is the owner's call)\n- Deploy.\n"), vec![(2, "Deploy.".to_string())]);
        assert_eq!(for_owner_lines("## For the owner: spend\nApprove.\n## For the ownership\nno\n"), vec![(2, "Approve.".to_string())]);
    }

    #[test]
    fn a_status_heading_is_its_first_line_when_that_is_a_title() {
        assert_eq!(first_heading("# Coast path\n\nJust started.\n").as_deref(), Some("Coast path"));
        assert_eq!(first_heading("\n---\nowner: x\n---\n\n# Coast path #\n").as_deref(), Some("Coast path"));
        assert_eq!(first_heading("Just started.\n\n# Later\n"), None);
        assert_eq!(first_heading("## Coast path\n"), None);
        assert_eq!(first_heading("#\n"), None);
        assert_eq!(first_heading(""), None);
        let r = Repo::new("record-heading");
        r.write(".githost/config", "status: STATUS.md\n");
        r.write("projects/coast-path/STATUS.md", "# Coast path\n\nJust started.\n");
        r.commit("projects/bare/STATUS.md", "No heading.\n", "start");
        let v = run(&r, "refs/heads/main", &[]);
        let coast = project(&v, "projects/coast-path");
        assert_eq!((&coast["name"], &coast["heading"], &coast["status_line"]), (&json!("coast-path"), &json!("Coast path"), &json!("Just started.")), "{coast}");
        assert_eq!(project(&v, "projects/bare")["heading"], Value::Null);
    }

    #[test]
    fn a_status_over_the_blob_cap_is_there_and_says_so() {
        let r = Repo::new("record-too-large");
        r.write(".githost/config", "status: STATUS.md\n");
        // 1 MiB and a little: read, it would be absent; it's there, and too large to show.
        let big = format!("# Big\n\n{}\n", "x".repeat(1 << 20));
        r.write("STATUS.md", &big);
        r.commit("projects/api/STATUS.md", &big, "start");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["status"]["path"], "STATUS.md");
        assert_eq!(v["status"]["markdown"], Value::Null);
        assert_eq!(v["status"]["too_large"], big.len() as u64);
        let api = project(&v, "projects/api");
        assert_eq!(api["status_path"], "projects/api/STATUS.md", "found, not absent: {api}");
        assert!(api["status_line"].as_str().unwrap().starts_with("STATUS.md is 1.0 MiB, over the 1 MiB"), "{api}");
        assert_eq!(api["status"]["too_large"], big.len() as u64);
    }

    #[test]
    fn summarizes_status_projects_notes_branches_and_activity() {
        let r = Repo::new("record-summary");
        r.write(".githost/config", "status: STATUS.md\nbranch: project/{name}\n");
        r.write("STATUS.md", "# Program\n\nAll green.\n\n## For you\n\n- Name the host.\n");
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
        assert_eq!(v["status"]["path"], "STATUS.md");
        assert_eq!(v["status"]["markdown"], "# Program\n\nAll green.\n\n## For you\n\n- Name the host.\n");
        assert_eq!(v["status"]["last"]["subject"], "start");
        let mut paths: Vec<&str> = v["projects"].as_array().unwrap().iter().map(|p| p["path"].as_str().unwrap()).collect();
        paths.sort();
        assert_eq!(paths, vec!["", "projects/api", "projects/web"], "the root and every directory with a status file");
        let (root, api, web) = (project(&v, ""), project(&v, "projects/api"), project(&v, "projects/web"));
        assert_eq!((root["parent"].clone(), api["parent"].clone(), web["parent"].clone()), (Value::Null, json!(""), json!("")));
        assert_eq!(root["branch"], Value::Null, "the root has no project branch");
        assert_eq!((api["name"].clone(), api["status_line"].clone(), api["last"]["subject"].clone()), (json!("api"), json!("Routes done."), json!("api design")));
        assert_eq!(api["activity"].as_array().unwrap().len(), 2, "start and api design: {api}");
        assert_eq!(web["branch"]["name"], "project/web");
        assert_eq!((web["branch"]["ahead"].clone(), web["branch"]["behind"].clone()), (json!(1), json!(1)));
        assert_eq!(web["branch"]["status_line"], "Branch news.");
        assert_eq!(web["status_line"], "Shipping the page.", "the default branch's line");
        assert_eq!(web["last"]["subject"], "web news", "the branch's own work counts");
        assert_eq!(web["authors"][0]["email"], "alice@example");
        let notes = v["notes"].as_array().unwrap();
        assert_eq!(notes.len(), 1, "status files are left out: {notes:?}");
        assert_eq!(notes[0]["path"], "projects/api/notes/design.md");
        assert_eq!(notes[0]["heading"], "The design");
        assert_eq!(notes[0]["project"], "projects/api");
        assert_eq!(v["branches"][0]["name"], "main");
        assert_eq!(v["branches_total"], 2);
        let act = v["activity"].as_array().unwrap();
        assert_eq!(act.len(), 3);
        assert!(act.iter().any(|a| a["subject"] == "web news" && a["branch"] == "project/web"));
        assert!(act.iter().any(|a| a["subject"] == "start" && a["branch"] == "main"));
        // Each row's project: the deepest holding all its work ("start" is the root's and both projects').
        let rows: Vec<(&str, &str)> = act.iter().map(|a| (a["subject"].as_str().unwrap(), a["project"].as_str().unwrap())).collect();
        assert_eq!(rows, vec![("api design", "projects/api"), ("web news", "projects/web"), ("start", "")]);
        let on_api: Vec<&str> = api["activity"].as_array().unwrap().iter().map(|a| a["project"].as_str().unwrap()).collect();
        assert_eq!(on_api, vec!["projects/api", ""], "api's page lists start too, the root's: {api}");
        assert_eq!(api["last"].get("project"), None, "a project's last is a commit: {api}");
        let fy: Vec<(String, String, String)> =
            v["for_you"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().into(), f["branch"].as_str().unwrap().into(), f["text"].as_str().unwrap().into())).collect();
        assert_eq!(fy, vec![("STATUS.md".into(), "main".into(), "Name the host.".into()), ("projects/web/STATUS.md".into(), "project/web".into(), "Review the page.".into())]);
        assert_eq!(v["for_you"][0]["last"]["subject"], "start");
        assert_eq!((v["for_you"][0]["project"].clone(), v["for_you"][1]["project"].clone()), (Value::Null, json!("projects/web")));
    }

    #[test]
    fn a_projects_status_is_its_writers_whatever_moved_after_it() {
        let r = Repo::new("record-status-writer");
        // The status comes in with more files than a diff lists, sorting after all of them.
        for i in 0..DIFF_FILES + 5 {
            r.write(&format!("a/{i}.txt"), "x\n");
        }
        r.write("projects/web/STATUS.md", "# Web\n\nPages.\n");
        r.write("projects/api/issues/a.md", "---\nstate: todo\n---\n# A\n");
        r.commit("projects/api/STATUS.md", "# API\n\nRoutes.\n\n## For you\n\n- Pick one.\n", "statuses");
        r.commit("projects/api/issues/a.md", "---\nstate: done\n---\n# A\n", "move a card");
        let made = |v: &Value, p: &str| project(v, p)["status"]["last"]["subject"].clone();
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!((made(&v, "projects/api"), made(&v, "projects/web")), (json!("statuses"), json!("statuses")));
        assert_eq!(project(&v, "projects/api")["last"]["subject"], "move a card", "the project's newest work is still that");
        assert_eq!(v["for_you"][0]["last"]["subject"], "statuses", "an ask dates from the status that makes it");
        r.commit("projects/api/STATUS.md", "# API\n\nRoutes done.\n", "routes done");
        assert_eq!(made(&run(&r, "refs/heads/main", &[]), "projects/api"), "routes done");
        // On the project's branch: its own status, not the branch's newest commit.
        r.git(&["checkout", "-q", "-b", "project/web"]);
        r.commit("projects/web/notes.md", "# Notes\n", "notes");
        assert_eq!(made(&run(&r, "refs/heads/main", &[]), "projects/web"), "statuses", "written before the branch");
        r.commit("projects/web/STATUS.md", "# Web\n\nShipped.\n", "shipped");
        r.commit("projects/web/notes.md", "# Notes\n\nMore.\n", "more notes");
        assert_eq!(made(&run(&r, "refs/heads/main", &[]), "projects/web"), "shipped");
    }

    fn project(v: &Value, path: &str) -> Value {
        v["projects"].as_array().unwrap().iter().find(|p| p["path"] == path).unwrap_or_else(|| panic!("no project {path:?}: {}", v["projects"])).clone()
    }

    #[test]
    fn work_on_any_branch_counts_and_a_project_has_its_status() {
        let r = Repo::new("record-branches");
        r.write(".githost/config", "status: STATUS.md\nbranch: project/{name}\n");
        r.commit("projects/api/STATUS.md", "# API\n\nRoutes.\n", "start");
        r.git(&["checkout", "-q", "-b", "fix/routes"]);
        std::thread::sleep(std::time::Duration::from_millis(1100));
        r.write("projects/api/routes.txt", "x\n");
        r.git(&["add", "."]);
        r.git(&["commit", "-q", "--author=bob <bob@example>", "-m", "routes on a fix branch"]);
        // A second branch with the same commit: listed once.
        r.git(&["branch", "fix/copy"]);
        r.git(&["checkout", "-q", "-b", "project/api", "main"]);
        r.commit("projects/api/STATUS.md", "# API\n\nOn the branch.\n", "api status");
        r.git(&["checkout", "-q", "main"]);
        let v = run(&r, "refs/heads/main", &[]);
        let api = project(&v, "projects/api");
        let act: Vec<(String, String)> = api["activity"].as_array().unwrap().iter().map(|a| (a["subject"].as_str().unwrap().into(), a["branch"].as_str().unwrap().into())).collect();
        assert_eq!(act.len(), 3, "{act:?}");
        assert!(act.contains(&("routes on a fix branch".into(), "fix/copy".into())) || act.contains(&("routes on a fix branch".into(), "fix/routes".into())), "{act:?}");
        assert!(act.contains(&("start".into(), "main".into())));
        assert!(api["authors"].as_array().unwrap().iter().any(|a| a["name"] == "bob"), "authors from any branch: {api}");
        assert_eq!(api["status"]["markdown"], "# API\n\nOn the branch.\n", "its status document, from its branch");
        assert_eq!((api["status"]["branch"].clone(), api["status"]["path"].clone()), (json!("project/api"), json!("projects/api/STATUS.md")));
        assert_eq!(v["status"], Value::Null, "no root status file");
    }

    #[test]
    fn the_root_is_a_project_without_a_marker() {
        // `.githost/` with issues and a board but no `status:` or `plan:`: the root is still the
        // program's project, so its issues are issues, not notes.
        let r = Repo::new("record-root-project");
        r.write(".githost/config", "issues: issues/\nboard:\n  column: state\n");
        r.commit("issues/a.md", "---\nstate: todo\nassignees: []\n---\n# Fix the header\n", "one");
        let v = run(&r, "refs/heads/main", &[]);
        let paths: Vec<&str> = v["projects"].as_array().unwrap().iter().map(|p| p["path"].as_str().unwrap()).collect();
        assert_eq!(paths, vec![""], "{v}");
        let files = v["issues"]["files"].as_array().unwrap_or_else(|| panic!("no index: {v}"));
        let a = files.iter().find(|f| f["path"] == "issues/a.md").unwrap_or_else(|| panic!("{files:?}"));
        assert_eq!((a["kind"].clone(), a["project"].clone()), (json!("issue"), json!("")));
        assert_eq!(a["front"], json!({"state": "todo", "assignees": []}), "front matter whole, the empty list kept");
        assert!(v["notes"].as_array().unwrap().iter().all(|n| n["path"] != "issues/a.md"), "an issue, not a note: {}", v["notes"]);
        // Globs narrow the directories below; they never remove the root.
        r.commit(".githost/config", "status: STATUS.md\nissues: issues/\nprojects:\n  include: [\"projects/**\"]\n", "globs");
        let v = run(&r, "refs/heads/main", &[]);
        assert!(v["projects"].as_array().unwrap().iter().any(|p| p["path"] == ""), "{}", v["projects"]);
    }

    #[test]
    fn front_matter_past_16_kib_and_50_keys_is_read_whole() {
        // Before, the front matter was read from the file's first 16 KiB (no closing `---` in
        // it, so no keys at all) and kept 50 keys: this issue lost its state either way.
        let r = Repo::new("record-big-front");
        r.write(".githost/config", "issues: issues/\nboard:\n  column: state\n");
        let notes: String = (0..400).map(|i| format!("  - {}\n", "n".repeat(60) + &i.to_string())).collect();
        let keys: String = (0..60).map(|i| format!("k{i}: v\n")).collect();
        r.commit("issues/a.md", &format!("---\nnotes:\n{notes}{keys}state: doing\n---\n# Big front\n"), "one");
        let v = run(&r, "refs/heads/main", &[]);
        let files = v["issues"]["files"].as_array().unwrap_or_else(|| panic!("no index: {v}"));
        let a = files.iter().find(|f| f["path"] == "issues/a.md").unwrap();
        assert_eq!(a["front"]["state"], "doing", "the 62nd key, past 16 KiB");
        assert_eq!(a["front"]["notes"].as_array().unwrap().len(), 400);
        assert_eq!(a["title"], "Big front");
    }

    #[test]
    fn a_project_branch_defaults_to_project_name() {
        let r = Repo::new("record-default-branch");
        r.write(".githost/config", "status: STATUS.md\n");
        r.write("projects/web/ui/STATUS.md", "# UI\n");
        r.write("projects/docs/STATUS.md", "# Docs\n");
        r.commit("projects/api/STATUS.md", "# API\n\nOn main.\n", "start");
        r.git(&["checkout", "-q", "-b", "project/api"]);
        r.commit("projects/api/STATUS.md", "# API\n\nOn the branch.\n", "api status");
        r.git(&["checkout", "-q", "-b", "project/ui", "main"]);
        r.commit("projects/web/ui/notes.md", "x\n", "ui work");
        r.git(&["checkout", "-q", "main"]);
        let v = run(&r, "refs/heads/main", &[]);
        let api = project(&v, "projects/api");
        assert_eq!((api["branch"]["name"].clone(), api["branch"]["ahead"].clone()), (json!("project/api"), json!(1)), "{api}");
        assert_eq!(api["status"]["markdown"], "# API\n\nOn the branch.\n");
        assert_eq!(project(&v, "projects/web/ui")["branch"]["name"], "project/ui", "{{name}} is the folder's own name, nested too");
        assert_eq!(project(&v, "projects/docs")["branch"], Value::Null, "no project/docs branch: no ahead or behind, no error");
        assert!(v["config_warnings"].as_array().map_or(true, |w| w.is_empty()), "{v}");
    }

    #[test]
    fn far_behind_a_branch_still_counts_its_own_work() {
        let r = Repo::new("record-far-behind");
        r.write(".githost/config", "status: STATUS.md\n");
        r.commit("projects/web/STATUS.md", "# Web\n", "start");
        r.git(&["checkout", "-q", "-b", "project/web"]);
        r.commit("projects/web/a.md", "a\n", "web a");
        r.commit("projects/web/b.md", "b\n", "web b");
        r.git(&["checkout", "-q", "main"]);
        // MAX_COUNT + 1 commits on main, in one fast-import.
        let tip = r.git(&["rev-parse", "HEAD"]).trim().to_string();
        // Dated after the branch's commits: a date-ordered walk with history hidden trusts dates.
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 10;
        let mut stream = String::new();
        for i in 0..=MAX_COUNT {
            let from = if i == 0 { format!("from {tip}\n") } else { String::new() };
            stream += &format!("commit refs/heads/main\ncommitter a <a@example> {} +0000\ndata 0\n{from}\n", now + i as u64);
        }
        let mut child = std::process::Command::new("git").args(["fast-import", "--quiet"]).current_dir(&r.dir).stdin(std::process::Stdio::piped()).spawn().unwrap();
        std::io::Write::write_all(child.stdin.as_mut().unwrap(), stream.as_bytes()).unwrap();
        assert!(child.wait().unwrap().success());
        r.git(&["reset", "-q", "--hard", "main"]);
        let v = run(&r, "refs/heads/main", &[]);
        let b = &project(&v, "projects/web")["branch"];
        assert_eq!((b["ahead"].clone(), b["ahead_capped"].clone(), b["behind_capped"].clone(), b["capped"].clone()), (json!(2), json!(false), json!(true), json!(true)), "{b}");
        let listed = v["branches"].as_array().unwrap().iter().find(|x| x["name"] == "project/web").unwrap().clone();
        assert_eq!((listed["ahead"].clone(), listed["ahead_capped"].clone()), (json!(2), json!(false)));
    }

    #[test]
    fn detection_stops_at_its_entry_budget() {
        let r = Repo::new("record-entries");
        for i in 0..30 {
            r.write(&format!("d{i}/STATUS.md"), "# x\n");
        }
        r.commit("STATUS.md", "# root\n", "many");
        let g = open(&r);
        let head = g.head_id().unwrap().detach();
        let mut rec = Rec { g: &g, commits: HashMap::new(), reaches: HashMap::new(), budget: 0, entry_budget: 0, attributed: HashMap::new(), shown: HashMap::new(), links: [None, None, None] };
        let markers = vec!["STATUS.md".to_string()];
        let none = (Vec::new(), Vec::new());
        rec.limits(1_000, 1_000);
        assert_eq!(rec.detect(head, &markers, &none).unwrap().0.len(), 31);
        // Thousands of trees allowed, but few entries: it stops, and says so.
        rec.limits(1_000, 40);
        let (found, truncated) = rec.detect(head, &markers, &none).unwrap();
        assert!(truncated && found.len() < 31, "{} found", found.len());
    }

    #[test]
    fn seek_finds_who_added_a_file_and_made_its_version_in_all_of_history() {
        let r = Repo::new("record-seek");
        r.write(".githost/config", "status: STATUS.md\nissues: issues/\n");
        r.write("STATUS.md", "# Root\n");
        r.commit("issues/a.md", "---\nstate: todo\n---\n# A\n", "add a");
        r.commit("issues/a.md", "---\nstate: doing\n---\n# A\n", "start a");
        r.commit("notes.md", "later\n", "later");
        let blob = r.git(&["rev-parse", "HEAD:issues/a.md"]);
        let g = open(&r);
        let tips = json!([["refs/heads/main", r.head().to_string()]]);
        let seek = json!([{"path": "issues/a.md", "oid": blob}, {"path": "issues/gone.md"}]);
        let v = record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": {"seek": seek}, "summary": false})).unwrap();
        let found = &v["issues"]["found"];
        assert_eq!(found["issues/a.md"]["added_by"]["subject"], "add a", "{found}");
        assert_eq!(found["issues/a.md"]["changed_by"]["subject"], "start a", "{found}");
        assert_eq!(found["issues/gone.md"]["added_by"], Value::Null, "{found}");
        // Without seek, no found.
        let plain = record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": {}, "summary": false})).unwrap();
        assert_eq!(plain["issues"].get("found"), None);
    }

    #[test]
    fn decisions_are_indexed_with_the_commit_that_decided() {
        let r = Repo::new("record-decisions");
        r.write(".githost/config", "status: STATUS.md\nissues: issues/\ndecisions: decisions/\n");
        r.write("STATUS.md", "# Root\n");
        r.write("decisions/other.md", "---\noptions: [a, b]\n---\n# Other\n");
        r.commit("decisions/ship.md", "---\noptions: [friday, monday]\nrecommend: friday\nfor: owner\n---\n# Ship on Friday?\n\n## friday\nSooner.\n", "ask");
        let ask = |v: Value| {
            let g = open(&r);
            let tips: Vec<Value> = r
                .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
                .lines()
                .map(|l| {
                    let (n, o) = l.split_once(' ').unwrap();
                    json!([n, o])
                })
                .collect();
            record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": v, "summary": false})).unwrap()["issues"].clone()
        };
        let file = |i: &Value, p: &str| i["files"].as_array().unwrap().iter().find(|f| f["path"] == p).cloned().unwrap_or(Value::Null);
        let decide = |path: &str, content: &str, msg: &str| {
            r.write(path, content);
            r.git(&["add", "-A"]);
            r.git(&["commit", "-q", "--author=Owner <owner@example>", "-m", msg]);
            r.head()
        };
        // A rebuild: open decisions, their blob, body and keys; not notes.
        let i = ask(Value::Null);
        let ship = file(&i, "decisions/ship.md");
        assert_eq!((ship["kind"].clone(), ship["title"].clone(), ship["front"]["for"].clone()), (json!("decision"), json!("Ship on Friday?"), json!("owner")));
        assert_eq!((ship["decided_by"].clone(), ship["known"].clone()), (Value::Null, json!(true)), "open");
        assert_eq!(ship["body"], "# Ship on Friday?\n\n## friday\nSooner.\n");
        assert_eq!(ship["oid"].as_str().unwrap().len(), 40);
        let notes = run(&r, "refs/heads/main", &[])["notes"].clone();
        assert!(!notes.to_string().contains("decisions/"), "{notes}");
        let base = i["built_from"].as_str().unwrap().to_string();
        let sig = i["sig"].clone();
        // A push of three commits: the one in the middle decided; the last only edits the body.
        r.commit("STATUS.md", "# Root\n\nbusy\n", "busy");
        let set = decide("decisions/ship.md", "---\noptions: [friday, monday]\nrecommend: friday\nfor: owner\ndecided: friday\n---\n# Ship on Friday?\n", "decide ship");
        r.commit("decisions/ship.md", "---\noptions: [friday, monday]\nrecommend: friday\nfor: owner\ndecided: friday\n---\n# Ship on Friday?\n\n## Decision\nGo.\n", "words");
        let i = ask(json!({"from": base, "sig": sig}));
        assert_eq!(i["mode"], "diff");
        let ship = file(&i, "decisions/ship.md");
        assert_eq!((ship["decided_by"]["sha"].clone(), ship["decided_by"]["author"]["email"].clone(), ship["known"].clone()), (json!(set.to_string()), json!("owner@example"), json!(true)));
        // A merge that only carries a decision in is not who decided: the branch's commit is.
        let base = i["built_from"].as_str().unwrap().to_string();
        r.git(&["checkout", "-q", "-b", "side"]);
        let side = decide("decisions/other.md", "---\noptions: [a, b]\ndecided: b\n---\n# Other\n", "decide other");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["merge", "-q", "--no-ff", "-m", "Merge side", "side"]);
        let i = ask(json!({"from": base, "sig": sig}));
        assert_eq!(file(&i, "decisions/other.md")["decided_by"]["sha"], json!(side.to_string()));
        // A reason is part of the answer: whoever gave it is who decided, so nobody else's later
        // words are shown as the first decider's.
        let base = i["built_from"].as_str().unwrap().to_string();
        let why = decide("decisions/other.md", "---\noptions: [a, b]\ndecided: b\nbecause: It's simpler: one file.\n---\n# Other\n", "say why");
        let i = ask(json!({"from": base, "sig": sig}));
        let other = file(&i, "decisions/other.md");
        assert_eq!((other["decided_by"]["sha"].clone(), other["front"]["because"].clone()), (json!(why.to_string()), json!("It's simpler: one file.")));
        // Removing `decided` reopens it.
        let base = i["built_from"].as_str().unwrap().to_string();
        r.commit("decisions/other.md", "---\noptions: [a, b]\n---\n# Other\n", "reopen");
        let i = ask(json!({"from": base, "sig": sig}));
        let other = file(&i, "decisions/other.md");
        assert_eq!((other["decided_by"].clone(), other["known"].clone(), other["changed_keys"].clone()), (Value::Null, json!(true), json!(["because", "decided"])));
        // A rebuild finds the setter in history.
        let i = ask(Value::Null);
        assert_eq!(i["mode"], "page");
        assert_eq!(file(&i, "decisions/ship.md")["decided_by"]["sha"], json!(set.to_string()));
        assert_eq!(file(&i, "decisions/ship.md")["decided_by"]["subject"], "decide ship");
        // A rebuild also finds who asked: the commit that added each decision.
        assert_eq!(file(&i, "decisions/ship.md")["asked_by"]["subject"], "ask");
        assert_eq!(file(&i, "decisions/ship.md").get("feedback_by"), None, "a rebuild doesn't look for feedback");
        // A push: one author adds a decision, another adds feedback, the first edits the options.
        let base = i["built_from"].as_str().unwrap().to_string();
        let by = |who: &str, path: &str, content: &str, msg: &str| {
            r.write(path, content);
            r.git(&["add", "-A"]);
            r.git(&["commit", "-q", &format!("--author={who} <{who}@agents.invalid>"), "-m", msg]);
            r.head()
        };
        let asked = by("ana", "decisions/budget.md", "---\noptions: [a, b]\n---\n# Budget\n", "ask budget");
        let fed = by("bo", "decisions/budget.md", "---\noptions: [a, b]\n---\n# Budget\n\n## Feedback\nWhy not c?\n", "feedback");
        by("ana", "decisions/budget.md", "---\noptions: [a, b, c]\n---\n# Budget\n\n## Feedback\nWhy not c?\n", "add c");
        let i = ask(json!({"from": base, "sig": sig}));
        assert_eq!(i["mode"], "diff");
        let budget = file(&i, "decisions/budget.md");
        assert_eq!((budget["asked_by"]["sha"].clone(), budget["asked_by"]["author"]["email"].clone()), (json!(asked.to_string()), json!("ana@agents.invalid")));
        assert_eq!((budget["feedback_by"]["sha"].clone(), budget["feedback_by"]["author"]["email"].clone()), (json!(fed.to_string()), json!("bo@agents.invalid")));
        assert_eq!(budget["changed_by"]["subject"], "add c", "the newest change");
        assert_eq!(budget.get("new"), None, "an internal mark");
        // A changed decision isn't asked again, and one whose feedback didn't grow has no feedback_by.
        let base = i["built_from"].as_str().unwrap().to_string();
        by("ana", "decisions/budget.md", "---\noptions: [a, b, c]\nrecommend: c\n---\n# Budget\n\n## Feedback\nWhy not c?\n", "recommend c");
        let i = ask(json!({"from": base, "sig": sig}));
        let budget = file(&i, "decisions/budget.md");
        assert_eq!((budget.get("asked_by"), budget.get("feedback_by"), budget["feedback_added"].clone()), (None, None, json!(false)));
        assert_eq!(budget["changed_by"]["subject"], "recommend c");
    }

    /// A commit at `date` (committer and author), on the checked-out branch.
    fn commit_at(r: &Repo, path: &str, msg: &str, date: &str) -> ObjectId {
        r.write(path, msg);
        r.git(&["add", "-A"]);
        let out = std::process::Command::new("git")
            .args(["commit", "-q", "-m", msg])
            .current_dir(&r.dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "alice")
            .env("GIT_AUTHOR_EMAIL", "alice@example")
            .env("GIT_COMMITTER_NAME", "alice")
            .env("GIT_COMMITTER_EMAIL", "alice@example")
            .env("GIT_AUTHOR_DATE", date)
            .env("GIT_COMMITTER_DATE", date)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        r.head()
    }

    #[test]
    fn ahead_and_behind_dont_trust_commit_dates() {
        // Shared history, then a default branch whose clock ran years behind, and a branch with
        // one commit of its own: a date-ordered walk reaches the shared commits from the branch
        // before the base's old-dated commits hide them.
        let r = Repo::new("record-skew");
        commit_at(&r, "a", "root", "2020-01-01T00:00:00Z");
        commit_at(&r, "b", "shared 1", "2020-06-01T00:00:00Z");
        commit_at(&r, "c", "shared 2", "2020-07-01T00:00:00Z");
        r.git(&["checkout", "-q", "-b", "project/web"]);
        let tip = commit_at(&r, "d", "own", "2020-08-01T00:00:00Z");
        r.git(&["checkout", "-q", "main"]);
        // More old-dated base commits than Git's date heuristic allows for (five).
        let mut base = tip;
        for i in 1..=8 {
            base = commit_at(&r, &format!("e{i}"), &format!("base {i}"), &format!("1999-0{}-01T00:00:00Z", i.min(9)));
        }
        let g = open(&r);
        let mut rec = Rec { g: &g, commits: HashMap::new(), reaches: HashMap::new(), budget: TREE_BUDGET, entry_budget: ENTRY_BUDGET, attributed: HashMap::new(), shown: HashMap::new(), links: [None, None, None] };
        assert_eq!(rec.ahead_behind(tip, base).unwrap(), (1, 8, false, false), "one commit ahead, eight behind");
        assert_eq!(rec.own_last(tip, base).unwrap(), Some(tip));
        // The other way round: the branch's clock behind.
        r.git(&["checkout", "-q", "-b", "late", "project/web~1"]);
        let late = commit_at(&r, "g", "late own", "1990-01-01T00:00:00Z");
        assert_eq!(rec.ahead_behind(late, base).unwrap(), (1, 8, false, false));
    }

    #[test]
    fn a_projects_issues_come_from_its_branch_and_readmes_describe_folders() {
        let r = Repo::new("record-issue-branches");
        r.write(".githost/config", "status: STATUS.md\nissues: issues/\ndecisions: decisions/\n");
        r.write("STATUS.md", "# Root\n");
        r.write("issues/README.md", "# How we file\n\nOne file per issue.\n");
        r.write("issues/a.md", "---\nstate: todo\n---\n# Root issue\n");
        r.write("projects/web/decisions/readme.md", "# Web decisions\n");
        r.write("projects/web/issues/b.md", "---\nstate: todo\n---\n# On main\n");
        r.commit("projects/web/STATUS.md", "# Web\n", "one");
        // The web project's branch files an issue and moves one; main doesn't see either.
        r.git(&["checkout", "-q", "-b", "project/web"]);
        r.write("projects/web/issues/b.md", "---\nstate: doing\n---\n# On main\n");
        r.commit("projects/web/issues/c.md", "---\nstate: todo\n---\n# Filed on the branch\n", "file c");
        r.git(&["checkout", "-q", "main"]);
        let ask = |v: Value| {
            let g = open(&r);
            let tips: Vec<Value> = r
                .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
                .lines()
                .map(|l| {
                    let (n, o) = l.split_once(' ').unwrap();
                    json!([n, o])
                })
                .collect();
            record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": v, "summary": false})).unwrap()["issues"].clone()
        };
        let rows = |i: &Value| -> Vec<(String, String, String, Value)> {
            i["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().into(), f["kind"].as_str().unwrap().into(), f["front"]["state"].as_str().unwrap_or("").into(), f.get("branch").cloned().unwrap_or(Value::Null))).collect()
        };
        let i = ask(Value::Null);
        assert_eq!(i["mode"], "page");
        assert_eq!(
            rows(&i),
            vec![
                ("issues/README.md".into(), "issue_readme".into(), "".into(), Value::Null),
                ("issues/a.md".into(), "issue".into(), "todo".into(), Value::Null),
                ("projects/web/decisions/readme.md".into(), "decision_readme".into(), "".into(), Value::Null),
                ("projects/web/issues/b.md".into(), "issue".into(), "doing".into(), json!("project/web")),
                ("projects/web/issues/c.md".into(), "issue".into(), "todo".into(), json!("project/web")),
            ]
        );
        assert_eq!(i["files"][0]["body"], "# How we file\n\nOne file per issue.\n");
        let web = r.git(&["rev-parse", "project/web"]).trim().to_string();
        assert_eq!(i["sources"], json!({"project/web": web}));
        // A push to the branch alone: a diff of the branch's folder, from its last tip.
        let (from, sig, sources) = (i["built_from"].clone(), i["sig"].clone(), i["sources"].clone());
        r.git(&["checkout", "-q", "project/web"]);
        r.commit("projects/web/issues/c.md", "---\nstate: done\n---\n# Filed on the branch\n", "close c");
        r.git(&["checkout", "-q", "main"]);
        let i = ask(json!({"from": from, "sig": sig, "sources": sources}));
        assert_eq!(i["mode"], "diff");
        assert_eq!(rows(&i), vec![("projects/web/issues/c.md".into(), "issue".into(), "done".into(), json!("project/web"))]);
        // An issue filed on main after the fork shows too: the folder is the two sides' union.
        let (from, sources) = (i["built_from"].clone(), i["sources"].clone());
        r.commit("projects/web/issues/d.md", "---\nstate: todo\n---\n# Only on main\n", "d on main");
        let i = ask(json!({"from": from, "sig": sig, "sources": sources}));
        assert_eq!((i["mode"].clone(), rows(&i)), (json!("diff"), vec![("projects/web/issues/d.md".into(), "issue".into(), "todo".into(), Value::Null)]));
        // The branch goes away: the project reads from main again, by a rebuild.
        r.git(&["branch", "-q", "-D", "project/web"]);
        let i = ask(json!({"from": i["built_from"], "sig": sig, "sources": i["sources"]}));
        assert_eq!(i["mode"], "page");
        assert!(rows(&i).iter().any(|f| f.0 == "projects/web/issues/d.md" && f.3.is_null()));
        assert_eq!(i["sources"], json!({}));
    }

    #[test]
    fn a_repository_with_no_parts_has_an_empty_index_so_its_first_issue_is_a_diff() {
        let r = Repo::new("record-first-issue");
        r.commit("README.md", "# Hello\n", "one");
        let ask = |v: Value| {
            let g = open(&r);
            let tips = json!([["refs/heads/main", r.git(&["rev-parse", "main"]).trim()]]);
            record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": v})).unwrap()["issues"].clone()
        };
        // Nothing to summarize, and still an index: empty, finished, with where it was built from.
        let i = ask(Value::Null);
        assert_eq!((i["mode"].clone(), i["files"].clone(), i["next"].clone()), (json!("page"), json!([]), Value::Null));
        assert_eq!(i["built_from"], json!(r.git(&["rev-parse", "main"]).trim()));
        // The first issue file makes the folder: a diff from there, so the Repo DO tells of it.
        r.commit("issues/a.md", "---\nassignees: [bo]\n---\n# First\n", "first issue");
        let i = ask(json!({"from": i["built_from"], "sig": i["sig"], "sources": i["sources"]}));
        assert_eq!(i["mode"], "diff");
        assert_eq!(i["files"].as_array().map(|f| f.iter().map(|x| x["path"].clone()).collect::<Vec<_>>()), Some(vec![json!("issues/a.md")]));
    }

    #[test]
    fn an_issue_folders_schema_file_is_indexed_beside_its_issues() {
        let r = Repo::new("record-schema-file");
        r.write(".githost/config", "status: STATUS.md\nissues: issues/\ndecisions: decisions/\n");
        r.write("issues/a.md", "---\nstate: todo\n---\n# A\n");
        r.write("issues/schema.yaml", "properties:\n  state:\n    enum: [todo, doing, done]\n");
        r.write("issues/sub/schema.yaml", "nested: not a schema file\n");
        r.write("decisions/schema.yaml", "not in an issue folder\n");
        r.commit("projects/web/STATUS.md", "# Web\n", "one");
        let ask = |v: Value| {
            let g = open(&r);
            let tips: Vec<Value> = r
                .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
                .lines()
                .map(|l| {
                    let (n, o) = l.split_once(' ').unwrap();
                    json!([n, o])
                })
                .collect();
            record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": v, "summary": false})).unwrap()["issues"].clone()
        };
        let i = ask(Value::Null);
        let kinds: Vec<(String, String)> = i["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().into(), f["kind"].as_str().unwrap().into())).collect();
        assert_eq!(kinds, vec![("issues/a.md".into(), "issue".into()), ("issues/schema.yaml".into(), "issue_schema".into())], "only the folder's own schema file, and only in issue folders");
        assert_eq!(i["files"][1]["body"], "properties:\n  state:\n    enum: [todo, doing, done]\n", "its text, whole");
        // It changes in the same diff as the issues, and a project's own file is its own.
        let (from, sig) = (i["built_from"].as_str().unwrap().to_string(), i["sig"].as_str().unwrap().to_string());
        r.write("issues/schema.yaml", "properties:\n  state:\n    enum: [todo, done]\n");
        r.commit("projects/web/issues/schema.json", "{}\n", "two");
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!(i["mode"], "diff");
        let changed: Vec<(String, String, String)> =
            i["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().into(), f["project"].as_str().unwrap().into(), f["kind"].as_str().unwrap().into())).collect();
        assert_eq!(changed, vec![("issues/schema.yaml".into(), "".into(), "issue_schema".into()), ("projects/web/issues/schema.json".into(), "projects/web".into(), "issue_schema".into())]);
    }

    #[test]
    fn a_push_records_each_issues_history() {
        let r = Repo::new("record-history");
        r.write(".githost/config", "status: STATUS.md\nissues: issues/\n");
        r.write("STATUS.md", "# Root\n");
        r.commit("issues/a.md", "---\nstate: todo\nrank: 1\n---\n# Fix the header\n", "one");
        let ask = |v: Value| {
            let g = open(&r);
            let tips: Vec<Value> = r
                .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
                .lines()
                .map(|l| {
                    let (n, o) = l.split_once(' ').unwrap();
                    json!([n, o])
                })
                .collect();
            record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": v, "summary": false})).unwrap()["issues"].clone()
        };
        let i = ask(Value::Null);
        assert_eq!((i["mode"].clone(), i.get("history")), (json!("page"), None), "a rebuild carries no history");
        let (from, sig) = (i["built_from"].as_str().unwrap().to_string(), i["sig"].as_str().unwrap().to_string());
        // One push of four commits: a state and assignee change, a comment, a body edit, a new issue.
        r.commit("issues/a.md", "---\nstate: doing\nrank: 1\nassignees: [ana]\n---\n# Fix the header\n", "start");
        r.commit("issues/a/note.md", "Looked at it.\n", "comment");
        r.commit("issues/a.md", "---\nstate: doing\nrank: 1\nassignees: [ana]\n---\n# Fix the header\n\nAnd the footer.\n", "edit");
        r.commit("issues/b.md", "---\nstate: todo\n---\n# New\n", "file b");
        let sha = |rev: &str| r.git(&["rev-parse", rev]).trim().to_string();
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!(i["mode"], "diff");
        let h = &i["history"];
        assert_eq!(h["cut"], json!([]));
        let got: Vec<Value> = h["entries"].as_array().unwrap().iter().map(|e| json!([e["subject"], e["sha"], e["changed"], e["body"], e["comments"], e["created"]])).collect();
        assert_eq!(
            got,
            vec![
                json!(["issues/b.md", sha("HEAD"), {"state": {"old": null, "new": "todo"}}, true, [], true]),
                json!(["issues/a.md", sha("HEAD~1"), {}, true, [], false]),
                json!(["issues/a.md", sha("HEAD~2"), {}, false, ["issues/a/note.md"], false]),
                json!(["issues/a.md", sha("HEAD~3"), {"state": {"old": "todo", "new": "doing"}, "assignees": {"old": null, "new": ["ana"]}}, false, [], false]),
            ]
        );
        let e = &h["entries"][0];
        assert_eq!((e["author"]["email"].is_string(), e["at"].as_i64().unwrap() > 0), (true, true));
        // A rebuild dates each issue by its own last change, not the tip: a.md by its edit, b.md
        // by the commit that filed it, and a comment by the one that added it.
        let i = ask(Value::Null);
        let by: Vec<(String, String)> = i["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().to_string(), f["changed_by"]["sha"].as_str().unwrap_or("none").to_string())).collect();
        assert_eq!(by, vec![("issues/a.md".into(), sha("HEAD~1")), ("issues/a/note.md".into(), sha("HEAD~2")), ("issues/b.md".into(), sha("HEAD"))]);
    }

    #[test]
    fn the_issue_index_rebuilds_then_follows_diffs() {
        let r = Repo::new("record-issues");
        r.write(".githost/config", "status: STATUS.md\nissues: issues/\n");
        r.write("STATUS.md", "# Root\n");
        r.write("issues/a.md", "---\nstate: todo\nrank: a0\n---\n# Fix the header\n");
        r.write("projects/web/STATUS.md", "# Web\n");
        r.write("projects/web/issues/b.md", "---\ntitle: Ship it\nstate: doing\nassignees: ana\n---\nbody\n");
        r.commit("projects/web/notes.md", "# not an issue\n", "one");
        let ask = |v: Value| {
            let g = open(&r);
            let tips: Vec<Value> = r
                .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
                .lines()
                .map(|l| {
                    let (n, o) = l.split_once(' ').unwrap();
                    json!([n, o])
                })
                .collect();
            record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": v, "summary": false})).unwrap()["issues"].clone()
        };
        // Issue files aren't notes.
        let notes: Vec<String> = run(&r, "refs/heads/main", &[])["notes"].as_array().unwrap().iter().map(|n| n["path"].as_str().unwrap().to_string()).collect();
        assert_eq!(notes, vec!["projects/web/notes.md"]);
        // No index yet: a rebuild, one page.
        let i = ask(Value::Null);
        assert_eq!(i["mode"], "page");
        let files: Vec<(String, String, String)> =
            i["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().into(), f["project"].as_str().unwrap().into(), f["title"].as_str().unwrap().into())).collect();
        assert_eq!(files, vec![("issues/a.md".into(), "".into(), "Fix the header".into()), ("projects/web/issues/b.md".into(), "projects/web".into(), "Ship it".into())]);
        assert_eq!((i["next"].clone(), i["files"][1]["front"]["assignees"].clone()), (Value::Null, json!("ana")));
        let (from, sig) = (i["built_from"].as_str().unwrap().to_string(), i["sig"].as_str().unwrap().to_string());
        // A reorder: a diff, with only the order key changed.
        r.commit("issues/a.md", "---\nstate: todo\nrank: a1\n---\n# Fix the header\n", "reorder");
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!(i["mode"], "diff");
        // Its time is its last change's: the reorder commit, not the push's tip as such.
        let mut files = i["files"].clone();
        let by = files[0].as_object_mut().unwrap().remove("changed_by").unwrap();
        assert_eq!((by["sha"].as_str().unwrap(), by["subject"].as_str().unwrap()), (r.git(&["rev-parse", "HEAD"]).trim(), "reorder"));
        let oid = r.git(&["rev-parse", "HEAD:issues/a.md"]).trim().to_string();
        assert_eq!(files, json!([{"path": "issues/a.md", "project": "", "kind": "issue", "title": "Fix the header", "front": {"state": "todo", "rank": "a1"}, "oid": oid, "body": "# Fix the header\n", "body_truncated": false, "changed_keys": ["rank"]}]), "an issue carries its blob id, an edit's base");
        // A reorder with an edit: the body changed too (`#body`), so it isn't only a reorder.
        let from = i["built_from"].as_str().unwrap().to_string();
        r.commit("issues/a.md", "---\nstate: todo\nrank: a2\n---\n# Fix the header\n\nAnd the footer.\n", "reorder and edit");
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!(i["files"][0]["changed_keys"], json!(["#body", "rank"]));
        assert_eq!(i["notes"], json!({"count": 0, "paths": [], "truncated": false}), "an issue edit is no note");
        // Notes: Markdown written outside the issue folders; configuration and other files aren't.
        let from = i["built_from"].as_str().unwrap().to_string();
        r.write("docs/plan.md", "# Plan\n");
        r.write("projects/web/README.md", "# Web\n");
        r.write(".githost/notes.md", "# Config\n");
        r.write("docs/plan.txt", "plan\n");
        r.git(&["add", "."]);
        r.git(&["commit", "-q", "-m", "notes"]);
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!((i["mode"].clone(), i["notes"].clone()), (json!("diff"), json!({"count": 2, "paths": ["docs/plan.md", "projects/web/README.md"], "truncated": false})));
        // A deletion.
        let from = i["built_from"].as_str().unwrap().to_string();
        r.git(&["rm", "-q", "projects/web/issues/b.md"]);
        r.git(&["commit", "-q", "-m", "close"]);
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!(i["files"], json!([{"path": "projects/web/issues/b.md", "project": "projects/web", "kind": "issue", "deleted": true, "changed_keys": ["assignees", "state", "title"]}]));
        // A new project changes the places: a rebuild.
        r.commit("projects/api/STATUS.md", "# API\n", "api");
        let i2 = ask(json!({"from": i["built_from"], "sig": sig}));
        assert_eq!(i2["mode"], "page");
        // More than a page: paged in path order.
        for n in 0..501 {
            r.write(&format!("projects/api/issues/{n:04}.md"), "# x\n");
        }
        r.git(&["add", "."]);
        r.git(&["commit", "-q", "-m", "many"]);
        let p1 = ask(Value::Null);
        assert_eq!((p1["files"].as_array().unwrap().len(), p1["next"].clone()), (500, json!("projects/api/issues/0498.md")), "the root's issues/a.md sorts first");
        let p2 = ask(json!({"cursor": p1["next"]}));
        let rest: Vec<&str> = p2["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
        assert_eq!((rest, p2["next"].clone()), (vec!["projects/api/issues/0499.md", "projects/api/issues/0500.md"], Value::Null));
        // Over 500 changed files in one push: no diff, a rebuild.
        let from = p2["built_from"].as_str().unwrap().to_string();
        let sig = p2["sig"].as_str().unwrap().to_string();
        for n in 0..501 {
            r.write(&format!("projects/api/issues/{n:04}.md"), "# y\n");
        }
        r.git(&["add", "."]);
        r.git(&["commit", "-q", "-m", "all"]);
        assert_eq!(ask(json!({"from": from, "sig": sig}))["mode"], "page");
    }

    #[test]
    fn comments_sit_beside_their_issue_and_carry_who_added_them() {
        let r = Repo::new("record-comments");
        r.write(".githost/config", "status: STATUS.md\nissues: issues/\n");
        r.write("STATUS.md", "# Root\n");
        r.write("issues/a.md", "---\nstate: todo\n---\n# Fix the header\n\nIt overlaps.\n");
        r.write("issues/a/2026-12-01-ana.md", "Seen on mobile too.\n");
        r.write("issues/a/README.md", "A README in a comment folder is a comment.\n");
        r.write("issues/group/b.md", "# Grouped, not a comment\n");
        r.write("issues/c/x.md", "# No c.md: an issue in a subfolder\n");
        r.commit("issues/a/2026-12-02-bo.md", "Agreed.\n", "one");
        let ask = |v: Value| {
            let g = open(&r);
            let tips: Vec<Value> = r
                .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
                .lines()
                .map(|l| {
                    let (n, o) = l.split_once(' ').unwrap();
                    json!([n, o])
                })
                .collect();
            record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": v, "summary": false})).unwrap()["issues"].clone()
        };
        let kinds = |i: &Value| -> Vec<(String, String, Value)> {
            i["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().into(), f["kind"].as_str().unwrap().into(), f.get("issue").cloned().unwrap_or(Value::Null))).collect()
        };
        let file = |i: &Value, p: &str| i["files"].as_array().unwrap().iter().find(|f| f["path"] == p).cloned().unwrap();
        let i = ask(Value::Null);
        assert_eq!(
            kinds(&i),
            vec![
                ("issues/a.md".into(), "issue".into(), Value::Null),
                ("issues/a/2026-12-01-ana.md".into(), "comment".into(), json!("issues/a.md")),
                ("issues/a/2026-12-02-bo.md".into(), "comment".into(), json!("issues/a.md")),
                ("issues/a/README.md".into(), "comment".into(), json!("issues/a.md")),
                ("issues/c/x.md".into(), "issue".into(), Value::Null),
                ("issues/group/b.md".into(), "issue".into(), Value::Null),
            ]
        );
        assert_eq!(file(&i, "issues/a.md")["body"], "# Fix the header\n\nIt overlaps.\n", "an issue carries its body");
        let c = file(&i, "issues/a/2026-12-01-ana.md");
        assert_eq!((c["body"].clone(), c["added_by"]["subject"].clone()), (json!("Seen on mobile too.\n"), json!("one")), "a rebuild finds the adding commit");
        let sig = i["sig"].as_str().unwrap().to_string();
        // A push adds a comment: a diff, with its author.
        let from = i["built_from"].as_str().unwrap().to_string();
        r.write("issues/a/2026-12-03-cy.md", "On it.\n");
        r.git(&["add", "-A"]);
        r.git(&["commit", "-q", "--author=cy <cy@agents.invalid>", "-m", "reply"]);
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!((i["mode"].clone(), kinds(&i)), (json!("diff"), vec![("issues/a/2026-12-03-cy.md".into(), "comment".into(), json!("issues/a.md"))]));
        assert_eq!(file(&i, "issues/a/2026-12-03-cy.md")["added_by"]["author"]["email"], "cy@agents.invalid");
        assert_eq!(file(&i, "issues/a/2026-12-03-cy.md")["oid"], r.git(&["rev-parse", "HEAD:issues/a/2026-12-03-cy.md"]).trim(), "a comment carries its blob id");
        // An issue filed with its first comment in one commit: still a diff.
        let from = i["built_from"].as_str().unwrap().to_string();
        r.write("issues/d.md", "# New\n");
        r.commit("issues/d/2026-12-04-ana.md", "First.\n", "file d");
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!(
            (i["mode"].clone(), kinds(&i)),
            (json!("diff"), vec![("issues/d/2026-12-04-ana.md".into(), "comment".into(), json!("issues/d.md")), ("issues/d.md".into(), "issue".into(), Value::Null)]),
            "in git's tree order"
        );
        // c.md appears beside c/x.md, which was an issue: it becomes a comment, by a rebuild.
        let from = i["built_from"].as_str().unwrap().to_string();
        r.commit("issues/c.md", "# Now c is an issue\n", "file c");
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!(i["mode"], "page");
        assert!(kinds(&i).contains(&("issues/c/x.md".into(), "comment".into(), json!("issues/c.md"))));
        // Deleting an issue with its folder in one commit: a diff of deletions.
        let from = i["built_from"].as_str().unwrap().to_string();
        r.git(&["rm", "-q", "-r", "issues/d.md", "issues/d"]);
        r.git(&["commit", "-q", "-m", "drop d"]);
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!(i["mode"], "diff");
        assert_eq!(i["files"].as_array().unwrap().iter().filter(|f| f["deleted"] == true).count(), 2);
        // Deleting only the issue file: its comments become issues in a subfolder, by a rebuild.
        let from = i["built_from"].as_str().unwrap().to_string();
        r.git(&["rm", "-q", "issues/c.md"]);
        r.git(&["commit", "-q", "-m", "drop c only"]);
        let i = ask(json!({"from": from, "sig": sig}));
        assert_eq!(i["mode"], "page");
        assert!(kinds(&i).contains(&("issues/c/x.md".into(), "issue".into(), Value::Null)));
    }

    #[test]
    fn nested_projects_and_globs() {
        let r = Repo::new("record-nested");
        r.write(".githost/config", "plan: PLAN.md\nprojects:\n  exclude: [\"**/vendor/**\"]\n");
        r.write("design/PLAN.md", "# Design\n");
        r.write("design/notes/x.md", "# x\n");
        r.write("design/notes/system/PLAN.md", "# System\n");
        r.write("lib/vendor/z/PLAN.md", "# vendored\n");
        r.commit(".hidden/PLAN.md", "# hidden\n", "one");
        let v = run(&r, "refs/heads/main", &[]);
        let mut rows: Vec<(String, Value)> = v["projects"].as_array().unwrap().iter().map(|p| (p["path"].as_str().unwrap().to_string(), p["parent"].clone())).collect();
        rows.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(rows, vec![("".into(), Value::Null), ("design".into(), json!("")), ("design/notes/system".into(), json!("design"))], "the root; the nearest project above; no dot-directories; excluded");
        assert_eq!(project(&v, "design/notes/system")["plan"]["heading"], "System");
        assert_eq!(v["status"], Value::Null);
        assert_eq!(v["notes"][0]["project"], "design", "a plain directory belongs to the project above it");
        // include narrows to its globs.
        r.commit(".githost/config", "plan: PLAN.md\nprojects:\n  include: [\"design/*/*\"]\n", "two");
        let v = run(&r, "refs/heads/main", &[]);
        let rows: Vec<&str> = v["projects"].as_array().unwrap().iter().map(|p| p["path"].as_str().unwrap()).collect();
        assert_eq!(rows, vec!["", "design/notes/system"], "the root, and what the globs include below it");
        assert!(glob("**", "a/b") && glob("a/*", "a/b") && !glob("a/*", "a/b/c") && glob("**/vendor/**", "lib/vendor/z") && glob("**/vendor/**", "vendor"));
    }

    #[test]
    fn a_branched_projects_issues_are_its_branch_and_main_unioned() {
        let r = Repo::new("record-union");
        r.write(".githost/config", "status: STATUS.md\nbranch: project/{name}\nissues: issues/\n");
        r.write("projects/web/STATUS.md", "# Web\n");
        let issue = |title: &str, state: &str| format!("---\nstate: {state}\n---\n# {title}\n");
        for n in ["a", "b", "c", "d", "e"] {
            r.write(&format!("projects/web/issues/{n}.md"), &issue(n, "todo"));
        }
        r.commit("STATUS.md", "# Root\n", "start");
        r.git(&["checkout", "-q", "-b", "project/web"]);
        // The branch: files x, changes b, deletes e after merging main once.
        r.commit("projects/web/issues/x.md", &issue("x", "todo"), "branch files x");
        r.commit("projects/web/issues/b.md", &issue("b", "doing"), "branch moves b");
        r.commit("projects/web/issues/c.md", &issue("c", "doing"), "branch moves c");
        r.git(&["checkout", "-q", "main"]);
        // Main: files m, changes a, changes c differently, deletes d.
        r.commit("projects/web/issues/m.md", &issue("m", "todo"), "main files m");
        r.commit("projects/web/issues/a.md", &issue("a", "done"), "main closes a");
        r.commit("projects/web/issues/c.md", &issue("c", "done"), "main closes c");
        r.git(&["rm", "-q", "projects/web/issues/d.md"]);
        r.git(&["commit", "-q", "-m", "main drops d"]);
        r.git(&["checkout", "-q", "project/web"]);
        r.git(&["merge", "-q", "--no-ff", "-m", "merge main", "main", "-X", "ours"]);
        r.git(&["rm", "-q", "projects/web/issues/e.md"]);
        r.git(&["commit", "-q", "-m", "branch drops e"]);
        r.git(&["checkout", "-q", "main"]);
        let ask = |v: Value| {
            let g = open(&r);
            let tips: Vec<Value> = r
                .git(&["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])
                .lines()
                .map(|l| {
                    let (n, o) = l.split_once(' ').unwrap();
                    json!([n, o])
                })
                .collect();
            record(&g, &json!({"head": "refs/heads/main", "tips": tips, "issues": v, "summary": false})).unwrap()["issues"].clone()
        };
        let row = |f: &Value| (f["path"].as_str().unwrap().trim_start_matches("projects/web/issues/").to_string(), f["front"]["state"].as_str().unwrap_or("").to_string(), f["branch"].as_str().unwrap_or("main").to_string(), f["diverged"] == true);
        let i = ask(Value::Null);
        let got: Vec<_> = i["files"].as_array().unwrap().iter().map(row).collect();
        let want = |n: &str, s: &str, b: &str, d: bool| (format!("{n}.md"), s.to_string(), b.to_string(), d);
        assert_eq!(
            got,
            vec![
                // Main closed a, the branch's merge took main's: the same on both sides.
                want("a", "done", "project/web", false),
                // Only the branch moved b since the merge base (the merge of main).
                want("b", "doing", "project/web", false),
                // The merge kept the branch's c ("ours"). Since the merge, the base is main's tip,
                // whose c says "done": the branch's "doing" is the change since, so it wins.
                want("c", "doing", "project/web", false),
                // Gone: d, which main dropped and the merge took; e, which the branch dropped after it.
                want("m", "todo", "project/web", false),
                want("x", "todo", "project/web", false),
            ],
            "after a merge of main"
        );
        let (from, sig) = (i["built_from"].as_str().unwrap().to_string(), i["sig"].as_str().unwrap().to_string());
        let sources = i["sources"].clone();
        // Since the merge: main files n and changes m; the branch changes x; both change b.
        r.commit("projects/web/issues/n.md", &issue("n", "todo"), "main files n");
        r.commit("projects/web/issues/m.md", &issue("m", "doing"), "main moves m");
        r.commit("projects/web/issues/b.md", &issue("b", "review"), "main moves b");
        r.git(&["checkout", "-q", "project/web"]);
        r.commit("projects/web/issues/x.md", &issue("x", "done"), "branch closes x");
        r.commit("projects/web/issues/b.md", &issue("b", "blocked"), "branch blocks b");
        r.git(&["checkout", "-q", "main"]);
        let i = ask(json!({"from": from, "sig": sig, "sources": sources}));
        assert_eq!(i["mode"], "diff", "{i}");
        let mut got: Vec<_> = i["files"].as_array().unwrap().iter().map(row).collect();
        got.sort();
        assert_eq!(
            got,
            vec![
                want("b", "blocked", "project/web", true),
                want("m", "doing", "main", false),
                want("n", "todo", "main", false),
                want("x", "done", "project/web", false),
            ],
            "filed on main, changed on either side, and changed on both"
        );
        // Each file's time is the commit that made the version read, on whichever side: b's is
        // the branch's though main changed it later, x's is the branch's alone.
        let by = |i: &Value| -> Vec<(String, String)> {
            let mut v: Vec<_> = i["files"].as_array().unwrap().iter().filter(|f| f["kind"] == "issue").map(|f| (row(f).0, f["changed_by"]["subject"].as_str().unwrap_or("?").to_string())).collect();
            v.sort();
            v
        };
        let times = |names: &[(&str, &str)]| names.iter().map(|(n, s)| (format!("{n}.md"), s.to_string())).collect::<Vec<_>>();
        assert_eq!(by(&i), times(&[("b", "branch blocks b"), ("m", "main moves m"), ("n", "main files n"), ("x", "branch closes x")]));
        // A rebuild reads the same, and dates the same.
        let i = ask(Value::Null);
        assert_eq!(by(&i), times(&[("a", "main closes a"), ("b", "branch blocks b"), ("c", "branch moves c"), ("m", "main moves m"), ("n", "main files n"), ("x", "branch closes x")]));
        let mut got: Vec<_> = i["files"].as_array().unwrap().iter().map(row).collect();
        got.sort();
        assert_eq!(got.iter().find(|g| g.0 == "b.md").unwrap(), &want("b", "blocked", "project/web", true));
        assert_eq!(got.iter().find(|g| g.0 == "n.md").unwrap(), &want("n", "todo", "main", false));
        // Main deletes n, which the branch never had: gone. Main deletes a, which the branch has
        // unchanged since the merge: gone too.
        r.git(&["rm", "-q", "projects/web/issues/n.md", "projects/web/issues/a.md"]);
        r.git(&["commit", "-q", "-m", "main drops n and a"]);
        let i = ask(Value::Null);
        let paths: Vec<String> = i["files"].as_array().unwrap().iter().map(|f| row(f).0).collect();
        assert_eq!(paths, vec!["b.md", "c.md", "m.md", "x.md"]);
    }

    #[test]
    fn merging_main_into_a_project_branch_is_not_its_work() {
        let r = Repo::new("record-merge-main");
        r.write(".githost/config", "status: STATUS.md\nbranch: project/{name}\n");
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
        let a = project(&v, "projects/a");
        assert_eq!((a["branch"]["ahead"].clone(), a["branch"]["behind"].clone()), (json!(1), json!(0)), "the merge of main isn't ahead");
        assert_eq!(a["branch"]["last"]["sha"], a2.to_string(), "the branch's last is its own work");
        assert_eq!(a["last"]["subject"], "a two");
        assert!(a["authors"].as_array().unwrap().iter().all(|x| x["name"] != "bob"), "{a}");
        assert_eq!(project(&v, "projects/b")["last"]["subject"], "b work");
    }

    #[test]
    fn merges_are_activity_but_not_authorship() {
        let r = Repo::new("record-merge");
        r.write(".githost/config", "status: STATUS.md\n");
        r.commit("projects/a/STATUS.md", "# A\n\none\n", "one");
        r.git(&["checkout", "-q", "-b", "project/a"]);
        // Commit times are seconds: the walk orders by them.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        r.commit("projects/a/STATUS.md", "# A\n\ntwo\n", "two");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["merge", "-q", "--no-ff", "-m", "Merge project/a", "project/a"]);
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(project(&v, "projects/a")["last"]["subject"], "two");
        assert_eq!(v["activity"][0]["subject"], "Merge project/a");
        assert_eq!(v["activity"][0]["merge"], true);
        assert_eq!(v["activity"][0]["project"], "projects/a", "a merge: what it brought in");
    }

    #[test]
    fn an_activity_row_names_the_deepest_project_holding_all_its_work() {
        let r = Repo::new("record-activity-project");
        r.write(".githost/config", "status: STATUS.md\n");
        r.write("a/STATUS.md", "# A\n");
        r.write("a/b/STATUS.md", "# B\n");
        r.commit("a/d/STATUS.md", "# D\n", "start");
        std::thread::sleep(std::time::Duration::from_millis(1100));
        r.write("a/b/y.txt", "y\n");
        r.commit("a/d/y.txt", "y\n", "siblings");
        std::thread::sleep(std::time::Duration::from_millis(1100));
        r.commit("a/b/z.txt", "z\n", "b only");
        std::thread::sleep(std::time::Duration::from_millis(1100));
        r.write("a/b/z.txt", "z2\n");
        r.commit("README.md", "hi\n", "the root and b");
        let v = run(&r, "refs/heads/main", &[]);
        let rows: Vec<(&str, &str)> = v["activity"].as_array().unwrap().iter().map(|a| (a["subject"].as_str().unwrap(), a["project"].as_str().unwrap())).collect();
        assert_eq!(rows, vec![("the root and b", ""), ("b only", "a/b"), ("siblings", "a"), ("start", "a")]);
        // A project's page still lists every commit counted toward it, whatever its row's project.
        let page = project(&v, "a/b");
        let b: Vec<&str> = page["activity"].as_array().unwrap().iter().map(|a| a["subject"].as_str().unwrap()).collect();
        assert_eq!(b, vec!["the root and b", "b only", "siblings", "start"]);
    }

    #[test]
    fn places_come_by_convention_and_the_config_overrides() {
        let r = Repo::new("record-places");
        r.write("STATUS.md", "# S\n\nstatus\n");
        r.write("work/teams/a/STATUS.md", "# A\n\nteam a\n");
        r.commit("projects/p/STATUS.md", "# P\n\np\n", "one");
        let paths = |v: &Value| v["projects"].as_array().unwrap().iter().map(|p| p["path"].clone()).collect::<Vec<_>>();
        // No .githost/: the convention, STATUS.md and PLAN.md.
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!((v["githost"].clone(), v["status"]["path"].clone()), (json!(true), json!("STATUS.md")));
        assert_eq!(paths(&v), vec![json!(""), json!("projects/p"), json!("work/teams/a")]);
        assert_eq!(v["config"]["tree"], Value::Null);
        assert_eq!(v["status"]["html"], "<h1 id=\"user-content-s\">S</h1>\n<p>status</p>\n", "rendered as a README is");
        assert_eq!(v["markdown_version"], markdown::VERSION);
        // A config without keys reads as the convention.
        r.commit(".githost/config", "# nothing yet\n", "config");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(paths(&v), vec![json!(""), json!("projects/p"), json!("work/teams/a")]);
        assert_eq!(v["branches"].as_array().unwrap().len(), 1);
        // A key turns its part off with an empty list.
        r.commit(".githost/config", "status: []\n", "off");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!((v["status"].clone(), paths(&v)), (Value::Null, vec![json!("")]));
        // Another folder, and a status list whose first file is missing.
        r.write("work/teams/a/NOW.md", "# A now\n\nnow a\n");
        r.commit(".githost/config", "status: [NOW.md, STATUS.md]\nprojects:\n  include: [\"work/**\"]\n", "config 2");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["status"]["path"], "STATUS.md");
        let ps = v["projects"].as_array().unwrap();
        assert_eq!(ps.len(), 2, "the root and work/teams/a: {ps:?}");
        assert_eq!(
            (ps[1]["name"].clone(), ps[1]["path"].clone(), ps[1]["status_line"].clone()),
            (json!("a"), json!("work/teams/a"), json!("now a")),
            "a project's status file is the first status name it has"
        );
        // A config that doesn't parse: the places are absent.
        r.commit(".githost/config", "status: *x\n", "config 3");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!((v["status"].clone(), paths(&v)), (Value::Null, vec![json!("")]), "the places are absent; the root is still a project");
        assert_eq!(v["config"]["parsed"]["error"], "line 1: a value can't start with * (quote it)");
    }

    #[test]
    fn a_repository_without_the_files_stops_at_the_root() {
        let r = Repo::new("record-none");
        r.write("src/lib.rs", "fn main() {}\n");
        r.commit("README.md", "# Code\n", "one");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["githost"], true);
        assert_eq!((v["status"].clone(), v["plan"].clone()), (Value::Null, Value::Null));
        // Its issue index is empty and finished, so the first issue file is a diff (empty_index).
        assert_eq!((v["issues"]["mode"].clone(), v["issues"]["files"].clone(), v["issues"]["next"].clone()), (json!("page"), json!([]), Value::Null));
        for k in ["projects", "notes", "branches", "activity", "for_you"] {
            assert_eq!(v[k], json!([]), "{k}");
        }
        assert_eq!(v["places"]["projects"], json!([""]));
        // An issues folder at the root is a part: the pass runs whole.
        r.commit("issues/first.md", "---\nstate: todo\n---\n# First\n", "issue");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["projects"].as_array().unwrap().len(), 1);
        assert_eq!(v["branches"].as_array().unwrap().len(), 1);
        assert!(v["issues"].is_object(), "{v}");
    }

    #[test]
    fn a_status_line_is_its_first_paragraph_joined() {
        assert_eq!(first_paragraph("# T\n\n*by me*\n\nThe page ships\non Friday.\n\nMore.\n").as_deref(), Some("The page ships on Friday."));
        assert_eq!(first_paragraph("Lead line\n- an item\n").as_deref(), Some("Lead line"));
        let long = format!("{} Second sentence that runs {}\n", "First sentence.", "on ".repeat(80));
        assert_eq!(first_paragraph(&long).as_deref(), Some("First sentence."), "cut at the last sentence that fits");
        let word = "x".repeat(300);
        assert_eq!(first_paragraph(&word).map(|s| s.chars().count()), Some(STATUS_LINE + 1), "no sentence: cut with …");
        assert_eq!(first_paragraph("# Only a heading\n"), None);
    }

    #[test]
    fn a_plain_repository_gains_a_project_and_an_issue() {
        let r = Repo::new("record-gains");
        r.commit("README.md", "code\n", "code");
        let g = open(&r);
        let ask = |places: &Value| {
            let tip = r.git(&["rev-parse", "main"]).trim().to_string();
            record(&g, &json!({"head": "refs/heads/main", "tips": [["refs/heads/main", tip]], "places": places})).unwrap()
        };
        let v = ask(&Value::Null);
        r.commit("projects/web-ui/STATUS.md", "# Web UI\n\nJust started.\n", "project");
        r.commit("issues/first-bug.md", "---\nstate: todo\n---\n# First bug\n", "issue");
        let v = ask(&v["places"]);
        let ps: Vec<_> = v["projects"].as_array().unwrap().iter().map(|p| (p["path"].clone(), p["parent"].clone(), p["status_line"].clone())).collect();
        assert_eq!(ps, vec![(json!(""), Value::Null, Value::Null), (json!("projects/web-ui"), json!(""), json!("Just started."))], "{}", v["places"]);
    }

    #[test]
    fn detection_is_kept_until_a_marker_comes_or_goes() {
        let r = Repo::new("record-kept");
        r.commit("a/STATUS.md", "# A\n", "one");
        let g = open(&r);
        let ask = |places: &Value| {
            let tip = r.git(&["rev-parse", "main"]).trim().to_string();
            record(&g, &json!({"head": "refs/heads/main", "tips": [["refs/heads/main", tip]], "places": places})).unwrap()
        };
        let v = ask(&Value::Null);
        assert_eq!(v["places"]["projects"], json!(["", "a"]));
        // A memo the pass can tell apart: kept while no STATUS.md or PLAN.md comes or goes.
        let mut memo = v["places"].clone();
        memo["projects"] = json!(["", "a", "kept"]);
        r.commit("a/notes.md", "# Notes\n", "two");
        assert_eq!(ask(&memo)["places"]["projects"], json!(["", "a", "kept"]));
        r.commit("b/PLAN.md", "# B\n", "three");
        assert_eq!(ask(&memo)["places"]["projects"], json!(["", "a", "b"]), "a new marker: detected again");
        // Another config (another signature): detected again.
        let mut other = memo.clone();
        other["sig"] = json!("[]");
        assert_eq!(ask(&other)["places"]["projects"], json!(["", "a", "b"]));
    }

    #[test]
    fn plans_and_status_lines() {
        let r = Repo::new("record-plans");
        r.write(".githost/config", "status: STATUS.md\nplan: [PLAN.md, ROADMAP.md]\n");
        r.write("STATUS.md", "# S\n");
        r.write("PLAN.md", "# The plan\n");
        r.write("projects/a/ROADMAP.md", "# A's road\n");
        r.write("projects/b/STATUS.md", &format!("# B\n\n*design-director, 2026-12-11*\n(lead, earlier)\n{}\n", "x".repeat(300)));
        r.commit("projects/a/STATUS.md", "# A\n\n**Now:** going.\n", "one");
        let v = run(&r, "refs/heads/main", &[]);
        assert_eq!(v["plan"], json!({"path": "PLAN.md", "heading": "The plan"}));
        let p = |n: &str| project(&v, &format!("projects/{n}"));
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
        let Ok(dir) = std::env::var("RECORD_REPO") else {
            return;
        };
        let g = gix::open(&dir).unwrap();
        let mut tips = Vec::new();
        for r in g.references().unwrap().remote_branches().unwrap().flatten() {
            let name = r.name().as_bstr().to_string();
            let Some(b) = name.strip_prefix("refs/remotes/origin/") else {
                continue;
            };
            if b == "HEAD" {
                continue;
            }
            tips.push(serde_json::json!([format!("refs/heads/{b}"), r.id().to_string()]));
        }
        let v = super::record(&g, &serde_json::json!({"head": "refs/heads/main", "tips": tips, "prev": []})).unwrap();
        println!("{}", serde_json::to_string_pretty(&v).unwrap());
    }
}
