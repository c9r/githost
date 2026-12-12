//! The Repo DO's tree mirror (apps/gateway/src/mirror.ts): reads that fill and repair it.
//!
//! - `dirs`: `{commit, dirs: [dir]}` → `{dirs: {dir: [[name, mode, oid]] | null}}`, the entries of
//!   each named directory at `commit` (null where it isn't a directory there). At most
//!   `MAX_DIRS` directories: a server-side commit asks for the ≤ depth directories on its paths
//!   when the mirror can't answer.
//! - `tree-delta`: `{from: commit | null, to: commit, after?: dir, limit?: rows}` →
//!   `{dirs: [[dir, [[name, mode, oid]] | null]], next: dir | null}`, every directory whose tree
//!   differs between the two commits (null: gone at `to`), in path order, a page of at most
//!   `limit` rows. `next` resumes after the last directory returned. `from: null` lists the whole
//!   tree (a backfill). Subtrees with equal ids are never entered, so a page costs what changed.

use std::collections::BTreeMap;

use gix::ObjectId;
use gix::bstr::ByteSlice;
use serde_json::{Value, json};

use super::Res;
use super::api::Out;

const MAX_DIRS: usize = 64;
const MAX_ROWS: usize = 20_000;

type Rows = Vec<(String, u32, String)>;

fn oid(o: &Value, k: &str) -> Res<ObjectId> {
    let s = o.get(k).and_then(Value::as_str).ok_or_else(|| format!("missing {k}"))?;
    Ok(ObjectId::from_hex(s.as_bytes())?)
}

fn rows_of(g: &gix::Repository, tree: ObjectId) -> Res<Rows> {
    let t = g.find_tree(tree)?;
    Ok(t.decode()?
        .entries
        .iter()
        .map(|e| (e.filename.to_str_lossy().into_owned(), e.mode.value() as u32, e.oid.to_string()))
        .collect())
}

/// The tree of `dir` at `root` (a tree id), or None if it isn't a directory there.
fn dir_tree(g: &gix::Repository, root: ObjectId, dir: &str) -> Res<Option<ObjectId>> {
    if dir.is_empty() {
        return Ok(Some(root));
    }
    let t = g.find_tree(root)?;
    Ok(match t.lookup_entry_by_path(dir)? {
        Some(e) if e.mode().is_tree() => Some(e.object_id()),
        _ => None,
    })
}

fn commit_tree(g: &gix::Repository, c: ObjectId) -> Res<ObjectId> {
    Ok(g.find_commit(c)?.tree_id()?.detach())
}

pub(crate) fn dirs(g: &gix::Repository, o: &Value) -> Res<Out> {
    let root = commit_tree(g, oid(o, "commit")?)?;
    let want: Vec<String> = o.get("dirs").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()).unwrap_or_default();
    if want.len() > MAX_DIRS {
        return Ok(Out::Json(422, json!({"error": format!("at most {MAX_DIRS} directories")})));
    }
    let mut out = serde_json::Map::new();
    for d in want {
        let v = match dir_tree(g, root, &d)? {
            Some(t) => json!(rows_of(g, t)?),
            None => Value::Null,
        };
        out.insert(d, v);
    }
    Ok(Out::Json(200, json!({ "dirs": out })))
}

pub(crate) fn tree_delta(g: &gix::Repository, o: &Value) -> Res<Out> {
    let to = commit_tree(g, oid(o, "to")?)?;
    let from = match o.get("from").and_then(Value::as_str) {
        Some(s) => Some(commit_tree(g, ObjectId::from_hex(s.as_bytes())?)?),
        None => None,
    };
    let after = o.get("after").and_then(Value::as_str).map(str::to_owned);
    let limit = o.get("limit").and_then(Value::as_u64).map_or(MAX_ROWS, |n| (n as usize).clamp(1, MAX_ROWS));
    let mut page: Vec<(String, Option<Rows>)> = Vec::new();
    let mut rows = 0usize;
    let mut next = None;
    // Depth-first in path order: (dir, tree at `from`, tree at `to`).
    let mut stack: Vec<(String, Option<ObjectId>, Option<ObjectId>)> = vec![(String::new(), from, Some(to))];
    while let Some((dir, a, b)) = stack.pop() {
        if a == b {
            continue;
        }
        let old: BTreeMap<String, (u32, ObjectId)> = match a {
            Some(t) => rows_of(g, t)?.into_iter().map(|(n, m, o)| (n, (m, ObjectId::from_hex(o.as_bytes()).expect("hex")))).collect(),
            None => BTreeMap::new(),
        };
        let new_rows = match b {
            Some(t) => Some(rows_of(g, t)?),
            None => None,
        };
        let new: BTreeMap<String, (u32, ObjectId)> =
            new_rows.iter().flatten().map(|(n, m, o)| (n.clone(), (*m, ObjectId::from_hex(o.as_bytes()).expect("hex")))).collect();
        // Children to visit, pushed in reverse so they pop in path order.
        let mut kids: Vec<(String, Option<ObjectId>, Option<ObjectId>)> = Vec::new();
        let names: std::collections::BTreeSet<&String> = old.keys().chain(new.keys()).collect();
        for n in names {
            let at = |m: &BTreeMap<String, (u32, ObjectId)>| m.get(n).filter(|(mode, _)| *mode == 0o40000).map(|(_, id)| *id);
            let (x, y) = (at(&old), at(&new));
            if (x.is_some() || y.is_some()) && x != y {
                kids.push((if dir.is_empty() { n.clone() } else { format!("{dir}/{n}") }, x, y));
            }
        }
        for k in kids.into_iter().rev() {
            stack.push(k);
        }
        if after.as_deref().is_some_and(|c| path_le(&dir, c)) {
            continue;
        }
        let n = new_rows.as_ref().map_or(1, |r| r.len().max(1));
        if !page.is_empty() && rows + n > limit {
            next = page.last().map(|(d, _)| d.clone());
            break;
        }
        rows += n;
        page.push((dir, new_rows));
    }
    Ok(Out::Json(200, json!({ "dirs": page, "next": next })))
}

/// Whether `a` comes at or before `b` in the walk's order (depth-first, children by name): the
/// order of the paths' segment lists.
fn path_le(a: &str, b: &str) -> bool {
    let seg = |p: &str| if p.is_empty() { vec![] } else { p.split('/').map(str::to_owned).collect::<Vec<_>>() };
    seg(a) <= seg(b)
}
