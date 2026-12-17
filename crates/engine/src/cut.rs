//! What a fetch must already have for this pack to be sent whole (the Worker's incremental
//! fetch, apps/gateway/src/fetch/plan.ts): the pack's `bottom`, the commits outside it that it
//! builds on. A pack is a cut when every object it references from outside lies in the history
//! of its bottom, so a client that has the bottom commits lacks nothing the pack's objects point
//! to. The engine proves it at receive, from the pack alone, as the push's check reads it anyway.
//!
//! Commits are easy: a parent outside the pack joins the bottom. Trees and blobs outside the pack
//! are proved by place: an entry the pack's trees point to, but don't hold, must be the same
//! object at the same path in a parent's tree. By induction on the pack's commits, every object
//! their trees reach is in the pack or in the bottom's history. Whatever isn't proved that way
//! (a file copied from another branch, a renamed directory, a tag of a tree) makes the pack no
//! cut: fetches across it go to the engine as before. Nothing is ever claimed that isn't proved.

use std::collections::HashSet;

use gix::ObjectId;
use gix::objs::{Find, FindHeader, Kind};

type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// A pack with more commits is no cut: the proof would cost the push too much.
pub(crate) const MAX_COMMITS: usize = 10_000;
/// ... or with more of its trees to walk to prove what it takes from outside (about 0.5 ms a tree
/// with its parents' trees, so at most a few seconds of a push; notebooks/fetch.md).
pub(crate) const MAX_TREES: usize = 10_000;
/// ... or one that builds on more commits than this (each is a `have` a fetch must send).
pub(crate) const MAX_BOTTOM: usize = 32;

#[derive(serde::Serialize, Debug, PartialEq, Default)]
pub(crate) struct Cut {
    /// Commits outside the pack whose history holds everything the pack points to.
    pub bottom: Vec<String>,
    /// The push's ref values the pack holds: what a fetch may want and get from it.
    pub heads: Vec<String>,
}

/// The pack's cut, or None when it isn't one. `in_pack` answers whether the pack holds an
/// object; `db` reads the pack and the live store; `refs` is every object the pack's objects
/// reference (main.rs `references`), each stored; `links`, those a parent or a tag names, which
/// alone may be commits: only they are read for their kind, so a tree's thousand unchanged entries
/// cost no reads; `commits`, the pack's commits.
pub(crate) fn cut<D: Find + FindHeader>(db: &D, in_pack: impl Fn(&gix::oid) -> bool, refs: &[ObjectId], links: &HashSet<ObjectId>, commits: &[ObjectId]) -> Res<Option<Cut>> {
    if commits.len() > MAX_COMMITS {
        return Ok(None);
    }
    // What the pack references from outside: commits (parents, a tag's target) join the bottom;
    // trees and blobs must be proved by place. With none of those (a first push, or a pack that
    // replaces whole top-level trees) nothing needs walking.
    let mut bottom: Vec<ObjectId> = Vec::new();
    let mut need: HashSet<ObjectId> = HashSet::new();
    for id in refs {
        if in_pack(id) || bottom.contains(id) || need.contains(id) {
            continue;
        }
        if !links.contains(id) {
            need.insert(*id);
            continue;
        }
        match db.try_header(id)? {
            Some(h) if h.kind == Kind::Commit => {
                bottom.push(*id);
                if bottom.len() > MAX_BOTTOM {
                    return Ok(None);
                }
            }
            Some(_) => {
                need.insert(*id);
            }
            None => return Ok(None),
        }
    }
    if !need.is_empty() && !prove(db, &in_pack, commits, &mut need)? {
        return Ok(None);
    }
    bottom.sort_unstable();
    Ok(Some(Cut { bottom: bottom.iter().map(ToString::to_string).collect(), heads: Vec::new() }))
}

/// Proves every tree and blob in `need` by place, walking the pack's commits parents first so a
/// parent's trees are proved before a child leans on them, and stopping once all are. False when
/// one can't be, or the walk would pass MAX_TREES.
fn prove<D: Find>(db: &D, in_pack: &impl Fn(&gix::oid) -> bool, commits: &[ObjectId], need: &mut HashSet<ObjectId>) -> Res<bool> {
    let order = parents_first(db, in_pack, commits)?;
    let mut walked: HashSet<ObjectId> = HashSet::new();
    let mut buf = Vec::new();
    let mut base_buf = Vec::new();
    for (_, tree, parents) in order {
        let mut bases = Vec::with_capacity(parents.len());
        for p in &parents {
            let pc = db.try_find(p, &mut base_buf)?.ok_or("missing parent")?.decode()?.into_commit().ok_or("parent not a commit")?;
            bases.push(pc.tree());
        }
        if !in_pack(&tree) {
            if !bases.contains(&tree) {
                return Ok(false);
            }
            need.remove(&tree);
            if need.is_empty() {
                return Ok(true);
            }
            continue;
        }
        let mut stack: Vec<(ObjectId, Vec<ObjectId>)> = vec![(tree, bases)];
        while let Some((tree, bases)) = stack.pop() {
            if !walked.insert(tree) {
                continue;
            }
            if walked.len() > MAX_TREES {
                return Ok(false);
            }
            // The base trees' entries: what this place held in each parent.
            let mut base_entries: Vec<(Vec<u8>, ObjectId, bool)> = Vec::new();
            for b in &bases {
                let t = db.try_find(b, &mut base_buf)?.ok_or("missing tree")?.decode()?.into_tree().ok_or("not a tree")?;
                base_entries.extend(t.entries.iter().map(|e| (e.filename.to_vec(), e.oid.to_owned(), e.mode.is_tree())));
            }
            let t = db.try_find(&tree, &mut buf)?.ok_or("missing tree")?.decode()?.into_tree().ok_or("not a tree")?;
            for e in &t.entries {
                if e.mode.is_commit() {
                    continue;
                }
                let id = e.oid.to_owned();
                let name: &[u8] = e.filename;
                if !in_pack(&id) {
                    // Proved only by this place in a parent already proved (or outside the pack).
                    if !base_entries.iter().any(|(n, o, _)| n.as_slice() == name && *o == id) {
                        return Ok(false);
                    }
                    need.remove(&id);
                } else if e.mode.is_tree() {
                    let sub: Vec<ObjectId> = base_entries.iter().filter(|(n, _, is_tree)| *is_tree && n.as_slice() == name).map(|(_, o, _)| *o).collect();
                    stack.push((id, sub));
                }
            }
        }
        if need.is_empty() {
            return Ok(true);
        }
    }
    Ok(need.is_empty())
}

/// The pack's commits with their trees and parents, each after its parents in the pack.
fn parents_first<D: Find>(db: &D, in_pack: &impl Fn(&gix::oid) -> bool, commits: &[ObjectId]) -> Res<Vec<(ObjectId, ObjectId, Vec<ObjectId>)>> {
    let mut info = std::collections::HashMap::with_capacity(commits.len());
    let mut buf = Vec::new();
    for c in commits {
        let commit = db.try_find(c, &mut buf)?.ok_or("missing commit")?.decode()?.into_commit().ok_or("not a commit")?;
        info.insert(*c, (commit.tree(), commit.parents().collect::<Vec<_>>()));
    }
    let mut out = Vec::with_capacity(commits.len());
    let mut done: HashSet<ObjectId> = HashSet::with_capacity(commits.len());
    for c in commits {
        // Depth-first, iteratively: a commit is emitted once every parent in the pack is.
        let mut stack = vec![(*c, false)];
        while let Some((id, expanded)) = stack.pop() {
            if done.contains(&id) {
                continue;
            }
            let Some((tree, parents)) = info.get(&id) else { continue };
            if expanded {
                done.insert(id);
                out.push((id, *tree, parents.clone()));
                continue;
            }
            stack.push((id, true));
            for p in parents {
                if in_pack(p) && !done.contains(p) {
                    stack.push((*p, false));
                }
            }
        }
    }
    Ok(out)
}
