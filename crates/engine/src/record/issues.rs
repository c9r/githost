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
//! Every tree read counts against the record's budgets (`Rec::entries`).

use gix::ObjectId;
use gix::bstr::ByteSlice;
use serde_json::{Map, Value, json};

use super::{Rec, Res, hidden, truncate};

/// Issue files a diff reports, and a rebuild page lists, at most.
pub(super) const MAX_FILES: usize = 500;
/// The front of a file read for its front matter and first heading.
const FRONT_BYTES: usize = 16 * 1024;
/// Keys kept from one file's front matter, and a value's length (characters).
const FRONT_KEYS: usize = 50;
const VALUE_CHARS: usize = 500;

/// The places an index is built for: a change makes the next pass a rebuild.
pub(super) fn sig(issues: &str, projects: &[String]) -> String {
    // FNV-1a, 64 bits: a fingerprint, not a secret.
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in issues.bytes().chain([0]).chain(projects.iter().flat_map(|p| p.bytes().chain([0]))) {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// The folder an issue of `project` lives in.
fn folder(project: &str, issues: &str) -> String {
    if project.is_empty() { issues.to_string() } else { format!("{project}/{issues}") }
}

/// The project whose issues folder holds `path` (the deepest), if `path` is an issue file.
pub(super) fn project_of<'a>(path: &str, issues: &str, projects: &'a [String]) -> Option<&'a str> {
    if !path.ends_with(".md") || hidden(path) {
        return None;
    }
    projects.iter().filter(|p| path.starts_with(&format!("{}/", folder(p, issues)))).max_by_key(|p| p.len()).map(String::as_str)
}

impl Rec<'_> {
    /// The index's answer for this pass: a diff from `from`, or a page of a rebuild.
    pub(super) fn issues(&mut self, head: ObjectId, issues: &str, projects: &[String], from: Option<ObjectId>, prev_sig: Option<&str>, cursor: Option<&str>) -> Res<Value> {
        let now_sig = sig(issues, projects);
        let at = self.g.find_commit(head)?.time().map(|t| t.seconds).unwrap_or(0) * 1000;
        if let (Some(old), Some(s), None) = (from, prev_sig, cursor)
            && s == now_sig
            && let Some(files) = self.issue_diff(head, old, issues, projects)?
        {
            let mut out = Vec::new();
            for (path, project, new, old) in files {
                let new_front = new.map(|id| self.front(id)).transpose()?;
                let old_front = old.map(|id| self.front(id)).transpose()?;
                let changed = changed_keys(new_front.as_ref().map(|f| &f.1), old_front.as_ref().map(|f| &f.1));
                out.push(match new_front {
                    Some((heading, front)) => json!({"path": path, "project": project, "title": title(&front, heading, &path), "front": front, "changed_keys": changed}),
                    None => json!({"path": path, "project": project, "deleted": true, "changed_keys": changed}),
                });
            }
            return Ok(json!({"mode": "diff", "sig": now_sig, "built_from": head.to_string(), "at": at, "files": out}));
        }
        // A page of a rebuild: every issue file at the tip, in path order.
        let tree = self.tree_of(head)?;
        let mut all: Vec<(String, String, ObjectId)> = Vec::new();
        let mut truncated = false;
        for p in projects {
            let dir = folder(p, issues);
            match self.entry_path(Some(tree), &dir)? {
                Some((m, id)) if m.is_tree() => truncated |= !self.list_md(id, &dir, &mut all)?,
                _ => {}
            }
        }
        // Each file's project: the deepest whose folder holds it (a file under two folders is listed twice).
        let mut all: Vec<(String, String, ObjectId)> = all.into_iter().filter_map(|(path, _, id)| project_of(&path, issues, projects).map(|p| (path.clone(), p.to_string(), id))).collect();
        all.sort();
        all.dedup_by(|a, b| a.0 == b.0);
        let rest: Vec<_> = all.into_iter().filter(|f| cursor.is_none_or(|c| f.0.as_str() > c)).collect();
        let more = rest.len() > MAX_FILES;
        let mut out = Vec::new();
        for (path, project, id) in rest.into_iter().take(MAX_FILES) {
            let (heading, front) = self.front(id)?;
            out.push(json!({"path": path, "project": project, "title": title(&front, heading, &path), "front": front}));
        }
        let next = if more { out.last().map(|f| f["path"].clone()) } else { None };
        Ok(json!({"mode": "page", "sig": now_sig, "built_from": head.to_string(), "at": at, "files": out, "next": next, "truncated": truncated}))
    }

    /// The issue files that differ between two commits, folder by folder: (path, project, new
    /// blob, old blob). None when there are more than MAX_FILES or the budget ran out: rebuild.
    #[allow(clippy::type_complexity)]
    fn issue_diff(&mut self, head: ObjectId, old: ObjectId, issues: &str, projects: &[String]) -> Res<Option<Vec<(String, String, Option<ObjectId>, Option<ObjectId>)>>> {
        let (nt, ot) = (self.tree_of(head)?, self.tree_of(old)?);
        let mut out = Vec::new();
        for p in projects {
            let dir = folder(p, issues);
            let sub = |e: Option<(gix::objs::tree::EntryMode, ObjectId)>| e.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
            let (n, o) = (sub(self.entry_path(Some(nt), &dir)?), sub(self.entry_path(Some(ot), &dir)?));
            if n == o {
                continue;
            }
            for (rel, nb, ob) in self.diff(n, o)? {
                let path = format!("{dir}/{rel}");
                if project_of(&path, issues, projects) == Some(p.as_str()) {
                    out.push((path, p.clone(), nb, ob));
                }
            }
            // diff() stops at DIFF_FILES and at the budget: either may have hidden files.
            if out.len() > MAX_FILES || self.budget == 0 || self.entry_budget == 0 || out.len() >= super::DIFF_FILES {
                return Ok(None);
            }
        }
        Ok(Some(out))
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
            } else if mode.is_blob() && path.ends_with(".md") {
                // The project is filled in by the caller (project_of).
                out.push((path, String::new(), id));
            }
        }
        Ok(true)
    }

    /// A file's first heading and front matter.
    fn front(&self, id: ObjectId) -> Res<(Option<String>, Map<String, Value>)> {
        let Some(b) = self.blob(id)? else { return Ok((None, Map::new())) };
        let text = String::from_utf8_lossy(&b[..b.len().min(FRONT_BYTES)]);
        let (front, body) = front_matter(&text);
        let heading = body.lines().map(str::trim).find(|l| l.starts_with('#')).map(|l| l.trim_start_matches('#').trim().to_string()).filter(|h| !h.is_empty());
        Ok((heading, front))
    }
}

/// `title`, else the first heading, else the file name without `.md`.
fn title(front: &Map<String, Value>, heading: Option<String>, path: &str) -> String {
    let name = || path.rsplit('/').next().unwrap_or(path).trim_end_matches(".md").to_string();
    let t = front.get("title").and_then(Value::as_str).map(str::to_string).or(heading).unwrap_or_else(name);
    truncate(&t, VALUE_CHARS)
}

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
        list_key = None;
        if l.starts_with(' ') || l.starts_with('\t') {
            continue; // nested: not ours
        }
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
    // A key with no value and no list items under it is absent.
    out.retain(|_, v| !matches!(v, Value::Array(a) if a.is_empty()));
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
        assert_eq!(Value::Object(f), json!({"title": "Fix: the board", "state": "doing", "rank": "a0V", "assignees": ["ana", "bo"], "labels": ["ui", "a11y"]}));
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
        assert_ne!(sig("issues", &projects), sig("issues", &projects[..1]));
    }
}
