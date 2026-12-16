//! What still holds a commit: `POST /repos/<repo>/reaches` `{packs, roots, commit, files}`, a read-only job
//! (jobs.rs) for removing a commit for good (program design/remove-commit.md) → `{commit, kind, stored,
//! roots, holding: [id], holding_total, broken: [id], broken_total, files_total, files_checked,
//! files_unread, copies: [{id, path, root}], copies_total, copies_unread}`.
//!
//! - `kind`: what the id is: "commit", or null when no pack on this engine has it, which a commit
//!   gone for good is. Anything else answers `{commit, kind, stored, names}` alone, with the commit a
//!   tag names: nothing here says what holds a tag, a tree or a file, so it must not read as "nothing".
//! - `stored`: whether a listed pack has it, whatever its kind. By the listed packs' own indexes: the
//!   engine's cache keeps a rewritten pack until it's told to forget it.
//! - `holding`: the roots that reach the commit, so the caller knows what must let go of it.
//! - `copies`: the files the commit brought in (a blob none of its parents has at that path) that
//!   something which *doesn't* reach it holds all the same, each with one such root and the path there:
//!   the same file under another commit, as a rebase or a cherry-pick leaves. Exact copies only. Most
//!   are harmless files a rewritten history kept, so this is told, and a person judges it.
//! - `broken`: roots whose history meets an object no listed pack holds (or that aren't stored at
//!   all), so whether they reach the commit can't be known. Never counted as letting go. A missing
//!   commit the asked one descends from doesn't count: it can't descend from it in turn.
//! - `files_unread` and `copies_unread`: trees stored nowhere, of the commit's own and of the roots
//!   looked through (and those roots' lost commits). Above 0, the look for copies was incomplete, and what it found isn't all.
//!
//! The lists are cut to what a queue message carries, by their size as JSON; the totals aren't.
//!
//! Cost: one walk over the commits (a map of each commit's children, about 100 B a commit). With
//! `files`, then one over each distinct tree the other roots hold, which is what a scan costs (git/git:
//! 1.4 s, then 26 s). It ends as soon as every file the commit brought in has been found. So a caller
//! asks first without, for what's in the way, and then with: without, the files are all 0 and `copies` empty.

use std::collections::{HashMap, HashSet};

use gix::ObjectId;
use gix::objs::{Find, Kind};

use crate::{Cfg, Res, ensure_packs, live_indexes, odb};

/// Roots named in `holding`, and in `broken`: an id is 43 B of JSON, and the report is one queue
/// message (128 KB).
const NAMED: usize = 500;
/// Files a commit brought in that are looked for elsewhere.
const FILES: usize = 10_000;
/// Copies named, each with a path of at most PATH bytes, and all of them at most COPIES_JSON bytes of
/// JSON: a byte of a path can take 6 (a control character), and whoever can push chooses them.
const COPIES: usize = 50;
const PATH: usize = 400;
const COPIES_JSON: usize = 40_000;

#[derive(serde::Deserialize)]
struct ReachesReq {
    packs: Vec<String>,
    roots: Vec<String>,
    commit: String,
    /// Look for copies of the commit's files too.
    files: bool,
}

/// The commits below `roots`, as edges from parent to child, and what was missing.
struct Graph {
    children: HashMap<ObjectId, Vec<ObjectId>>,
    trees: HashMap<ObjectId, ObjectId>,
    /// Commits named by a root or a child and stored nowhere.
    missing: HashSet<ObjectId>,
}

impl Graph {
    /// `from` and every commit that descends from one of them.
    fn descendants(&self, from: impl IntoIterator<Item = ObjectId>) -> HashSet<ObjectId> {
        let mut seen = HashSet::new();
        let mut stack: Vec<ObjectId> = from.into_iter().collect();
        while let Some(id) = stack.pop() {
            if seen.insert(id) {
                stack.extend(self.children.get(&id).into_iter().flatten());
            }
        }
        seen
    }
}

/// A root, peeled.
enum Peeled {
    Commit(ObjectId),
    Tree(ObjectId),
    Blob(ObjectId),
    Missing,
}

fn peel(db: &gix::odb::Handle, root: ObjectId, buf: &mut Vec<u8>) -> Res<Peeled> {
    let mut id = root;
    loop {
        let Some(o) = db.try_find(&id, buf)? else {
            return Ok(Peeled::Missing);
        };
        match o.kind {
            Kind::Commit => return Ok(Peeled::Commit(id)),
            Kind::Tree => return Ok(Peeled::Tree(id)),
            Kind::Blob => return Ok(Peeled::Blob(id)),
            Kind::Tag => id = o.decode()?.into_tag().ok_or("bad tag")?.target(),
        }
    }
}

fn graph(db: &gix::odb::Handle, tips: impl IntoIterator<Item = ObjectId>) -> Res<Graph> {
    let mut g = Graph { children: HashMap::new(), trees: HashMap::new(), missing: HashSet::new() };
    let mut stack: Vec<ObjectId> = tips.into_iter().collect();
    let mut buf = Vec::new();
    while let Some(id) = stack.pop() {
        if g.trees.contains_key(&id) || g.missing.contains(&id) {
            continue;
        }
        let Some(o) = db.try_find(&id, &mut buf)? else {
            g.missing.insert(id);
            continue;
        };
        let c = o.decode()?.into_commit().ok_or("bad commit")?;
        g.trees.insert(id, c.tree());
        for p in c.parents() {
            g.children.entry(p).or_default().push(id);
            stack.push(p);
        }
    }
    Ok(g)
}

/// Whether anything below `roots` reaches `want`, a commit or a tag: by itself, or as what a tag or a
/// descendant of it names. None when it wasn't met but some object on the way isn't stored, so it can't
/// be known. One walk over the commits, ending where it's found; it never opens a tree, so a blob or a
/// tree is only found where a root or a tag names it.
#[allow(dead_code, reason = "for a fetch's wants by id (program design/clone-carries.md, step 3)")]
pub(crate) fn reached(db: &gix::odb::Handle, roots: impl IntoIterator<Item = ObjectId>, want: ObjectId) -> Res<Option<bool>> {
    let mut stack: Vec<ObjectId> = roots.into_iter().collect();
    let (mut seen, mut unsure, mut buf) = (HashSet::new(), false, Vec::new());
    while let Some(id) = stack.pop() {
        if id == want {
            return Ok(Some(true));
        }
        if !seen.insert(id) {
            continue;
        }
        let Some(o) = db.try_find(&id, &mut buf)? else {
            unsure = true;
            continue;
        };
        match o.kind {
            Kind::Commit => stack.extend(o.decode()?.into_commit().ok_or("bad commit")?.parents()),
            Kind::Tag => stack.push(o.decode()?.into_tag().ok_or("bad tag")?.target()),
            Kind::Tree | Kind::Blob => {}
        }
    }
    Ok(if unsure { None } else { Some(false) })
}

/// A tree's entry: its name, its id, and whether it's a tree.
type Entry = (Vec<u8>, ObjectId, bool);

/// A tree's entries. None when it isn't stored.
fn entries(db: &gix::odb::Handle, id: &ObjectId, buf: &mut Vec<u8>) -> Res<Option<Vec<Entry>>> {
    let Some(o) = db.try_find(id, buf)? else {
        return Ok(None);
    };
    let t = o.decode()?.into_tree().ok_or("bad tree")?;
    Ok(Some(t.entries.iter().filter(|e| !e.mode.is_commit()).map(|e| (e.filename.to_vec(), e.oid.to_owned(), e.mode.is_tree())).collect()))
}

/// The commits `commit` descends from, itself included, with those stored nowhere.
fn ancestors(db: &gix::odb::Handle, commit: ObjectId) -> Res<HashSet<ObjectId>> {
    let (mut seen, mut stack, mut buf) = (HashSet::new(), vec![commit], Vec::new());
    while let Some(id) = stack.pop() {
        if !seen.insert(id) {
            continue;
        }
        if let Some(o) = db.try_find(&id, &mut buf)? {
            stack.extend(o.decode()?.into_commit().ok_or("bad commit")?.parents());
        }
    }
    Ok(seen)
}

/// The blobs under `tree` that none of `parents` (the parents' trees) has at the same path, and how
/// many of its own trees aren't stored. A parent's missing tree only makes more files count as new.
fn brought_in(db: &gix::odb::Handle, tree: ObjectId, parents: Vec<ObjectId>) -> Res<(HashSet<ObjectId>, usize)> {
    let (mut out, mut unread) = (HashSet::new(), 0);
    let mut buf = Vec::new();
    let mut stack = vec![(tree, parents)];
    while let Some((tree, parents)) = stack.pop() {
        let Some(mine) = entries(db, &tree, &mut buf)? else {
            unread += 1;
            continue;
        };
        let mut theirs: HashMap<Vec<u8>, Vec<(ObjectId, bool)>> = HashMap::new();
        for p in &parents {
            for (name, id, is_tree) in entries(db, p, &mut buf)?.unwrap_or_default() {
                theirs.entry(name).or_default().push((id, is_tree));
            }
        }
        for (name, id, is_tree) in mine {
            let same = theirs.remove(&name).unwrap_or_default();
            if same.iter().any(|(o, _)| *o == id) {
                continue;
            }
            if is_tree {
                stack.push((id, same.into_iter().filter(|(_, t)| *t).map(|(o, _)| o).collect()));
            } else {
                out.insert(id);
            }
        }
    }
    Ok((out, unread))
}

/// What the copies' walk found: each wanted blob met, with its path and root, and the trees and
/// commits it couldn't read.
struct Copies {
    found: Vec<(ObjectId, Vec<u8>, ObjectId)>,
    unread: usize,
}

/// The first copies, as many as fit in COPIES_JSON.
fn named_copies(found: &[(ObjectId, Vec<u8>, ObjectId)]) -> Vec<serde_json::Value> {
    let (mut out, mut size) = (Vec::new(), 0);
    for (id, path, root) in found.iter().take(COPIES) {
        let v = serde_json::json!({
            "id": id.to_string(),
            "path": String::from_utf8_lossy(&path[..path.len().min(PATH)]),
            "root": root.to_string(),
        });
        size += v.to_string().len() + 1;
        if size > COPIES_JSON {
            break;
        }
        out.push(v);
    }
    out
}

pub(crate) fn reaches(cfg: &Cfg, repo: &str, body: &[u8]) -> Res<serde_json::Value> {
    let r: ReachesReq = serde_json::from_slice(body)?;
    let commit = ObjectId::from_hex(r.commit.as_bytes()).map_err(|_| "commit isn't an object id")?;
    let t = std::time::Instant::now();
    let _using = ensure_packs(cfg, repo, &r.packs)?;
    let db = odb(cfg, repo)?;
    let mut buf = Vec::new();

    // As it is, never peeled: a tag or a file asked about must not answer as a commit nothing holds.
    let stored = live_indexes(cfg, repo, &r.packs)?.iter().any(|i| i.lookup(commit).is_some());
    let kind = db.try_find(&commit, &mut buf)?.map(|o| o.kind);
    if let Some(kind) = kind.filter(|k| *k != Kind::Commit) {
        let names = match (kind, peel(&db, commit, &mut buf)?) {
            (Kind::Tag, Peeled::Commit(c)) => Some(c.to_string()),
            _ => None,
        };
        return Ok(serde_json::json!({"commit": commit.to_string(), "kind": kind.to_string(), "stored": stored, "names": names}));
    }

    let mut asked = HashSet::new();
    let mut roots = Vec::new();
    for id in &r.roots {
        let id = ObjectId::from_hex(id.as_bytes()).map_err(|_| "a root isn't an object id")?;
        if asked.insert(id) {
            roots.push((id, peel(&db, id, &mut buf)?));
        }
    }
    let g = graph(&db, roots.iter().filter_map(|(_, p)| if let Peeled::Commit(c) = p { Some(*c) } else { None }))?;
    let held = g.descendants([commit]);
    let before = if g.missing.is_empty() { HashSet::new() } else { ancestors(&db, commit)? };
    // The asked commit itself may be missing: `held` has it.
    let unsure = g.descendants(g.missing.iter().copied().filter(|m| !before.contains(m)));

    let (mut holding, mut broken, mut others) = (Vec::new(), Vec::new(), Vec::new());
    for (id, p) in &roots {
        match p {
            Peeled::Commit(c) if held.contains(c) => holding.push(*id),
            Peeled::Commit(c) if unsure.contains(c) => broken.push(*id),
            Peeled::Missing => broken.push(*id),
            _ => others.push((*id, p)),
        }
    }
    let commits = t.elapsed();

    // The files the commit brought in, then who else holds one.
    let (mut wanted, mut files_unread) = (HashSet::new(), 0);
    if kind.is_some() && r.files {
        let (tree, parents) = {
            let c = db.try_find(&commit, &mut buf)?.ok_or("missing commit")?.decode()?.into_commit().ok_or("not a commit")?;
            (c.tree(), c.parents().collect::<Vec<_>>())
        };
        let mut before = Vec::new();
        for p in parents {
            if let Some(o) = db.try_find(&p, &mut buf)? {
                before.push(o.decode()?.into_commit().ok_or("parent not a commit")?.tree());
            }
        }
        (wanted, files_unread) = brought_in(&db, tree, before)?;
    }
    let files = wanted.len();
    if files > FILES {
        // The same ones each time it's asked.
        let mut all: Vec<ObjectId> = wanted.into_iter().collect();
        all.sort_unstable();
        wanted = all.into_iter().take(FILES).collect();
    }
    let checked = wanted.len();
    let copies = copies(&db, &g, &others, wanted, &mut buf)?;

    eprintln!(
        "reaches {repo}: {} roots, {} commits, {} hold it, {} broken, {} of {checked} files elsewhere, {} trees unread, commits in {commits:?}, all in {:?}",
        roots.len(),
        g.trees.len(),
        holding.len(),
        broken.len(),
        copies.found.len(),
        files_unread + copies.unread,
        t.elapsed()
    );
    let named = |ids: &[ObjectId]| ids.iter().take(NAMED).map(ToString::to_string).collect::<Vec<_>>();
    Ok(serde_json::json!({
        "commit": commit.to_string(),
        "kind": kind.map(|k| k.to_string()),
        "stored": stored,
        "roots": roots.len(),
        "holding": named(&holding),
        "holding_total": holding.len(),
        "broken": named(&broken),
        "broken_total": broken.len(),
        "files_total": files,
        "files_checked": checked,
        "files_unread": files_unread,
        "copies_total": copies.found.len(),
        "copies_unread": copies.unread,
        "copies": named_copies(&copies.found),
    }))
}

/// Each of `wanted` that something below `roots` holds. Ends once all of them are found.
fn copies(db: &gix::odb::Handle, g: &Graph, roots: &[(ObjectId, &Peeled)], mut wanted: HashSet<ObjectId>, buf: &mut Vec<u8>) -> Res<Copies> {
    // Parents by child, the way down from a root.
    let mut parents: HashMap<ObjectId, Vec<ObjectId>> = HashMap::new();
    for (p, children) in &g.children {
        for c in children {
            parents.entry(*c).or_default().push(*p);
        }
    }
    let (mut walked, mut trees) = (HashSet::new(), HashSet::new());
    let (mut out, mut unread) = (Vec::new(), 0);
    for (root, p) in roots {
        let mut commits = Vec::new();
        let mut stack: Vec<(ObjectId, Vec<u8>)> = Vec::new();
        match p {
            Peeled::Commit(c) => commits.push(*c),
            Peeled::Tree(t) => stack.push((*t, Vec::new())),
            Peeled::Blob(b) => {
                if wanted.remove(b) {
                    out.push((*b, Vec::new(), *root));
                }
            }
            Peeled::Missing => {}
        }
        loop {
            while let Some((tree, at)) = stack.pop() {
                if wanted.is_empty() {
                    return Ok(Copies { found: out, unread });
                }
                if !trees.insert(tree) {
                    continue;
                }
                let Some(list) = entries(db, &tree, buf)? else {
                    unread += 1;
                    continue;
                };
                for (name, id, is_tree) in list {
                    let path = || if at.is_empty() { name.clone() } else { [&at[..], b"/", &name[..]].concat() };
                    if is_tree {
                        if !trees.contains(&id) {
                            stack.push((id, path()));
                        }
                    } else if wanted.remove(&id) {
                        out.push((id, path(), *root));
                    }
                }
            }
            let Some(c) = commits.pop() else {
                break;
            };
            if walked.insert(c) {
                // A lost commit the asked one descends from: what's below it can't be looked through.
                if g.missing.contains(&c) {
                    unread += 1;
                }
                stack.extend(g.trees.get(&c).map(|t| (*t, Vec::new())));
                commits.extend(parents.get(&c).into_iter().flatten());
            }
        }
    }
    Ok(Copies { found: out, unread })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reclaim::tests::{git, pack};

    /// One history with a secret, a pull that merged it, a rewritten branch without it, a rebased
    /// copy that has the same file under another commit, and a root nobody stores.
    #[test]
    fn names_the_roots_that_hold_a_commit_and_exact_copies_of_its_files_elsewhere() {
        let root = std::env::temp_dir().join(format!("reaches-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, _seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let tree = |s: &str| git(&src, &["mktree"], s);
        let commit = |t: &str, parents: &[&str], m: &str| {
            let mut args = vec!["commit-tree", t, "-m", m];
            for p in parents {
                args.extend(["-p", p]);
            }
            git(&src, &args, "")
        };
        let (readme, secret, code) = (blob("readme\n"), blob("secret\n"), blob("code\n"));
        let line = |id: &str, name: &str| format!("100644 blob {id}\t{name}\n");
        let conf = tree(&line(&secret, "prod.env"));
        let t0 = tree(&line(&readme, "README"));
        let bad = tree(&format!("{}{}040000 tree {conf}\tconfig\n", line(&readme, "README"), line(&code, "code")));
        let clean = tree(&format!("{}{}", line(&readme, "README"), line(&code, "code")));
        let c0 = commit(&t0, &[], "start");
        let leak = commit(&bad, &[&c0], "leak");
        let merged = commit(&clean, &[&c0, &leak], "merge it, then the file was deleted");
        let rewritten = commit(&clean, &[&c0], "rewritten without it");
        let copied = commit(&bad, &[&rewritten], "the same file, rebased");
        git(&src, &["tag", "-a", "v1", "-m", "v1", &leak], "");
        let tag = git(&src, &["rev-parse", "v1"], "");
        // Its parent is stored nowhere: whether it reaches the commit can't be known.
        let lost = "2".repeat(40);
        let orphan = git(&src, &["hash-object", "-t", "commit", "-w", "--stdin", "--literally"], &format!("tree {t0}\nparent {lost}\nauthor t <t@t.invalid> 1 +0000\ncommitter t <t@t.invalid> 1 +0000\n\norphan\n"));
        let all = [&readme, &secret, &code, &conf, &t0, &bad, &clean, &c0, &leak, &merged, &rewritten, &copied, &tag, &orphan].map(String::as_str);
        pack(&cfg, "r", &src, "r/p.pack", &all);
        let gone = "1".repeat(40);
        let job = |roots: &[&str], files: bool| {
            let body = serde_json::json!({"packs": ["r/p.pack"], "roots": roots, "commit": leak, "files": files});
            reaches(&cfg, "r", &serde_json::to_vec(&body).unwrap()).unwrap()
        };
        let ask = |roots: &[&str]| job(roots, true);

        let out = ask(&[&merged, &tag, &rewritten, &gone, &orphan, &merged]);
        assert_eq!(out["stored"], true);
        assert_eq!(out["roots"], 5, "a root named twice counts once");
        assert_eq!(out["holding"], serde_json::json!([merged, tag]), "through a merge, and by a tag: {out}");
        assert_eq!(out["broken"], serde_json::json!([gone, orphan]));
        assert_eq!(out["files_total"], 2, "README came with its parent: {out}");
        // The rewritten branch kept the harmless file, and says so; nothing but the leak has the secret.
        assert_eq!(out["copies"], serde_json::json!([{"id": code, "path": "code", "root": rewritten}]));

        let out = job(&[&merged, &tag, &rewritten], false);
        assert_eq!(out["holding"], serde_json::json!([merged, tag]), "the same without the files: {out}");
        assert_eq!(out["files_total"], 0, "not looked for: {out}");
        assert_eq!(out["copies_total"], 0, "nor here: {out}");

        // The yes or no a fetch's want asks.
        let db = odb(&cfg, "r").unwrap();
        let oid = |s: &str| ObjectId::from_hex(s.as_bytes()).unwrap();
        let yes = |roots: &[&str], want: &str| reached(&db, roots.iter().map(|r| oid(r)), oid(want)).unwrap();
        assert_eq!(yes(&[&rewritten, &merged], &leak), Some(true), "through a merge");
        assert_eq!(yes(&[&tag], &leak), Some(true), "through a tag");
        assert_eq!(yes(&[&tag], &tag), Some(true), "a tag, by itself");
        assert_eq!(yes(&[&leak], &tag), Some(false), "a tag isn't reached by what it names");
        assert_eq!(yes(&[&rewritten, &copied], &leak), Some(false));
        assert_eq!(yes(&[&rewritten, &orphan], &leak), None, "what isn't stored might reach it");
        assert_eq!(yes(&[&orphan, &merged], &leak), Some(true), "found all the same");

        let out = ask(&[&rewritten, &copied]);
        assert_eq!(out["holding_total"], 0, "no root descends from it");
        let secret_at = out["copies"].as_array().unwrap().iter().find(|c| c["id"] == secret.as_str()).unwrap().clone();
        assert_eq!(secret_at, serde_json::json!({"id": secret, "path": "config/prod.env", "root": copied}));

        // What isn't a commit says so, and nothing more: no "nothing holds it", and no "gone".
        let of = |id: &str, roots: &[&str]| {
            let body = serde_json::json!({"packs": ["r/p.pack"], "roots": roots, "commit": id, "files": true});
            reaches(&cfg, "r", &serde_json::to_vec(&body).unwrap())
        };
        assert_eq!(of(&tag, &[&tag]).unwrap(), serde_json::json!({"commit": tag, "kind": "tag", "stored": true, "names": leak}));
        assert_eq!(of(&secret, &[&copied]).unwrap(), serde_json::json!({"commit": secret, "kind": "blob", "stored": true, "names": null}));
        assert_eq!(of(&bad, &[&copied]).unwrap()["kind"], "tree");
        let out = of(&leak, &[&merged]).unwrap();
        assert_eq!((out["kind"].as_str(), out["stored"].as_bool()), (Some("commit"), Some(true)));
        // Gone from storage, and still named by a child.
        let out = of(&lost, &[&orphan, &rewritten]).unwrap();
        assert_eq!((out["kind"].as_str(), out["stored"].as_bool()), (None, Some(false)));
        assert_eq!(out["holding"], serde_json::json!([orphan]));
        assert!(of(&leak, &["main"]).is_err(), "a root it can't read is refused, not dropped");
        // A lost commit it descends from can't descend from it, so what's above that one is clear.
        let late = git(&src, &["hash-object", "-t", "commit", "-w", "--stdin", "--literally"], &format!("tree {clean}\nparent {orphan}\nauthor t <t@t.invalid> 2 +0000\ncommitter t <t@t.invalid> 2 +0000\n\nlate\n"));
        pack(&cfg, "r", &src, "r/late.pack", &[&late]);
        let body = serde_json::json!({"packs": ["r/p.pack", "r/late.pack"], "roots": [orphan, late], "commit": late, "files": false});
        let out = reaches(&cfg, "r", &serde_json::to_vec(&body).unwrap()).unwrap();
        assert_eq!((&out["holding"], out["broken_total"].as_u64()), (&serde_json::json!([late]), Some(0)), "{out}");
        let body = serde_json::json!({"packs": ["r/p.pack", "r/late.pack"], "roots": [orphan], "commit": late, "files": true});
        let out = reaches(&cfg, "r", &serde_json::to_vec(&body).unwrap()).unwrap();
        assert_eq!(["broken_total", "files_total", "copies_total", "copies_unread"].map(|k| out[k].as_u64().unwrap()), [0, 1, 0, 1], "below the lost commit nobody looked: {out}");
        // In the engine's cache still, and in no listed pack: not stored.
        let body = serde_json::json!({"packs": ["r/p.pack"], "roots": [orphan], "commit": late, "files": false});
        let out = reaches(&cfg, "r", &serde_json::to_vec(&body).unwrap()).unwrap();
        assert_eq!((out["kind"].as_str(), out["stored"].as_bool()), (Some("commit"), Some(false)), "{out}");
        std::fs::remove_dir_all(&root).ok();
    }

    /// A tree stored nowhere, on either side, is counted: the look for copies wasn't complete.
    #[test]
    fn says_when_a_missing_tree_kept_it_from_looking_for_copies() {
        let root = std::env::temp_dir().join(format!("reaches-unread-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let (url, _seen) = crate::upload_tests::gateway();
        let cfg = Cfg { data: root.join("data"), ..crate::upload_tests::cfg(&url) };
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        git(&src, &["init", "-q", "--bare"], "");
        let blob = |s: &str| git(&src, &["hash-object", "-w", "--stdin"], s);
        let tree = |s: &str| git(&src, &["mktree"], s);
        let (secret, code, note) = (blob("secret\n"), blob("code\n"), blob("note\n"));
        let conf = tree(&format!("100644 blob {secret}\tprod.env\n"));
        let bad = tree(&format!("100644 blob {code}\tcode\n040000 tree {conf}\tconfig\n"));
        let other = tree(&format!("100644 blob {secret}\tcopy\n100644 blob {note}\tnote\n"));
        let leak = git(&src, &["commit-tree", &bad, "-m", "leak"], "");
        let copied = git(&src, &["commit-tree", &other, "-m", "a copy"], "");
        let ask = |repo: &str, left_out: &str| {
            let all: Vec<&str> = [&secret, &code, &note, &conf, &bad, &other, &leak, &copied].into_iter().map(String::as_str).filter(|id| *id != left_out).collect();
            let key = format!("{repo}/p.pack");
            pack(&cfg, repo, &src, &key, &all);
            let body = serde_json::json!({"packs": [key], "roots": [copied], "commit": leak, "files": true});
            reaches(&cfg, repo, &serde_json::to_vec(&body).unwrap()).unwrap()
        };
        let seen = |v: &serde_json::Value| ["files_total", "files_unread", "copies_total", "copies_unread"].map(|k| v[k].as_u64().unwrap());
        assert_eq!(seen(&ask("whole", "")), [2, 0, 1, 0]);
        assert_eq!(seen(&ask("theirs", &other)), [2, 0, 0, 1], "the copy's tree is missing");
        assert_eq!(seen(&ask("ours", &conf)), [1, 1, 0, 0], "the secret's own tree is missing");
        std::fs::remove_dir_all(&root).ok();
    }

    /// The copies named fit the report's queue message, whatever the paths hold.
    #[test]
    fn names_copies_up_to_a_size() {
        let id = ObjectId::from_hex("1".repeat(40).as_bytes()).unwrap();
        let of = |path: &[u8]| named_copies(&vec![(id, path.to_vec(), id); 60]);
        assert_eq!(of(b"config/prod.env").len(), COPIES);
        let worst = of(&[1; 1_000]);
        assert!(!worst.is_empty() && worst.len() < COPIES);
        assert!(serde_json::to_string(&worst).unwrap().len() <= COPIES_JSON + 2);
    }
}
