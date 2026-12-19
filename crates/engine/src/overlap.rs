//! Overlap (V3, program project/collab notebooks/overlap.md): the paths each pushed branch tip
//! changes, computed inside the receive-pack call the gateway makes anyway, so a push gains no
//! request. Trees only, no blobs; a fixed budget of tree reads per push. Past the budget a tip's
//! answer is "unknown" (None), never a wrong list.
//!
//! A path counts when the new tip's entry differs from *every* comparison tree: for a branch
//! update, the old tip and the default branch's tip. So a rebase onto the default branch, or a
//! merge of it into the branch, doesn't count the default branch's own changes as the branch's.
//! A new branch (or a `refs/for` push) compares with its merge base with the default tip, found
//! within a fixed budget of commit reads: what it changes since it left the default branch, never
//! what the default branch changed since. One with no common ancestor (another history, such as an
//! orphan branch's), or past the budget, is unknown. A push to the default branch compares with its old
//! tip alone (that answers watches: AGENTS.md changed).
use gix::ObjectId;
use gix::bstr::{BString, ByteSlice};
use gix::objs::{Find, FindExt};
use serde::Serialize;

/// Paths reported per tip, at most; past it `truncated`.
pub const PATHS: usize = 200;
/// Tips answered per push, at most (a push emits events for 20 refs besides the default branch:
/// repo.ts MAX_PUSH_EVENTS).
pub const TIPS: usize = 21;
/// Tree reads per push, over every tip.
pub const BUDGET: usize = 20_000;
/// Commit reads per push, over every new branch's merge base with the default tip.
pub const BASE_BUDGET: usize = 20_000;

#[derive(Serialize, Debug, PartialEq)]
pub struct TipPaths {
    #[serde(rename = "ref")]
    pub name: String,
    /// Sorted, at most PATHS; None: unknown (out of budget, or an object couldn't be read).
    pub paths: Option<Vec<String>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
    /// A branch update's paths this push set back to the default tip's version (a revert): the
    /// branch no longer changes them, so their rows go. At most PATHS.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reverted: Vec<String>,
    /// Each reported path's entry before (the first comparison tree: the old tip, or the default
    /// tip for a new branch) and after, as object ids, the zero id where there's no file: so a
    /// watch can tell a change undone from a change (events/slots.ts). Paths, then reverted.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub oids: Vec<[String; 2]>,
}

/// What the gateway's command list asks for, per eligible ref.
pub struct Want {
    pub name: String,
    pub new: ObjectId,
    /// Comparison commits (old tip, default tip), those that exist; empty: everything is new.
    pub against: Vec<ObjectId>,
    /// A new branch's or a `refs/for` push's: the default tip, compared from its merge base with
    /// `new` (then `against` is empty).
    pub fork: Option<ObjectId>,
}

/// Which refs get paths, and against what. `head`: the default branch and its tip, if any.
/// Branches (not the merge queue's groups) and `refs/for/<default>` pushes; no deletions.
pub fn wants(commands: &[(String, String, String)], head: Option<(&str, ObjectId)>) -> Vec<Want> {
    let zero = |s: &str| s.bytes().all(|b| b == b'0');
    let mut out = Vec::new();
    for (name, old, new) in commands {
        if out.len() >= TIPS {
            break;
        }
        if zero(new) {
            continue;
        }
        let Ok(new) = ObjectId::from_hex(new.as_bytes()) else { continue };
        let old = (!zero(old)).then(|| ObjectId::from_hex(old.as_bytes()).ok()).flatten();
        let is_head = head.is_some_and(|(h, _)| h == name);
        let base = head.filter(|_| !is_head).map(|(_, t)| t);
        let against = if let Some(b) = name.strip_prefix("refs/heads/") {
            if b.starts_with("gh-readonly-queue/") {
                continue;
            }
            if is_head {
                // The default branch: what this push changed (a new default branch: nothing to watch).
                match old {
                    Some(o) => vec![o],
                    None => continue,
                }
            } else if old.is_none() && base.is_some() {
                out.push(Want { name: name.clone(), new, against: Vec::new(), fork: base });
                continue;
            } else {
                old.into_iter().chain(base).collect()
            }
        } else if let Some(target) = name.strip_prefix("refs/for/") {
            // A pull request into the default branch: against its tip. Another target's tip isn't
            // known here; better no answer than one against the wrong base.
            let target = target.split('%').next().unwrap_or(target);
            match head {
                Some((h, t)) if h.strip_prefix("refs/heads/") == Some(target) => {
                    out.push(Want { name: name.clone(), new, against: Vec::new(), fork: Some(t) });
                    continue;
                }
                _ => continue,
            }
        } else {
            continue;
        };
        out.push(Want { name: name.clone(), new, against, fork: None });
    }
    out
}

/// The objects, refusing commit reads once `left` runs out: a merge-base walk's bound.
#[derive(Clone)]
struct Counted<'a, D> {
    db: D,
    left: &'a std::cell::Cell<usize>,
}

impl<D: Find> Find for Counted<'_, D> {
    fn try_find<'b>(&self, id: &gix::oid, buffer: &'b mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'b>>> {
        let left = self.left.get();
        if left == 0 {
            return Err(gix::Error::from_error(std::io::Error::other("overlap: the merge base is past its budget")));
        }
        self.left.set(left - 1);
        self.db.try_find(id, buffer)
    }
}

/// `new`'s merge base with `tip`, within `left` commit reads: None when they share no commit, or
/// past the budget (unknown either way).
fn merge_base(db: impl Find + Copy, new: ObjectId, tip: ObjectId, left: &std::cell::Cell<usize>) -> Option<ObjectId> {
    let mut graph = gix::revwalk::Graph::new(Counted { db, left }, None);
    gix::revision::plumbing::merge_base(new, &[tip], &mut graph).ok().flatten().map(|b| *b.first())
}

/// Each wanted tip's changed paths, spending from one budget of tree reads.
pub fn changed(db: impl Find + Copy, wants: Vec<Want>) -> Vec<TipPaths> {
    let mut budget = BUDGET;
    let commits = std::cell::Cell::new(BASE_BUDGET);
    wants
        .into_iter()
        .map(|w| {
            let mut walk = Walk { db, budget: &mut budget, out: Vec::new(), truncated: false, back: Vec::new(), out_oids: Vec::new(), back_oids: Vec::new() };
            let ok = (|| -> Option<()> {
                let new = walk.root(w.new)?;
                let from = match w.fork {
                    Some(tip) => vec![merge_base(db, w.new, tip, &commits)?],
                    None => w.against.clone(),
                };
                let against = from.iter().map(|c| walk.root(*c)).collect::<Option<Vec<_>>>()?;
                // Nothing to compare with (the first push to an empty repository): against the
                // empty tree, so every path is new. The walk always has at least one side.
                let others: Vec<Option<ObjectId>> = if against.is_empty() { vec![None] } else { against.into_iter().map(Some).collect() };
                walk.diff(&mut BString::default(), Some(new), others, false)
            })();
            match ok {
                Some(()) => {
                    let oids = walk.out_oids.into_iter().chain(walk.back_oids).collect();
                    TipPaths { name: w.name, paths: Some(walk.out), truncated: walk.truncated, reverted: walk.back, oids }
                }
                None => TipPaths { name: w.name, paths: None, truncated: false, reverted: Vec::new(), oids: Vec::new() },
            }
        })
        .collect()
}

type Entry = (BString, gix::objs::tree::EntryMode, ObjectId);

struct Walk<'a, D> {
    db: D,
    budget: &'a mut usize,
    out: Vec<String>,
    truncated: bool,
    back: Vec<String>,
    out_oids: Vec<[String; 2]>,
    back_oids: Vec<[String; 2]>,
}

impl<D: Find + Copy> Walk<'_, D> {
    /// A commit's root tree (one read, not counted: one per tip).
    fn root(&mut self, commit: ObjectId) -> Option<ObjectId> {
        let mut buf = Vec::new();
        self.db.find_commit(&commit, &mut buf).ok().map(|c| c.tree())
    }

    fn tree(&mut self, id: Option<ObjectId>) -> Option<Vec<Entry>> {
        let Some(id) = id else { return Some(Vec::new()) };
        if *self.budget == 0 {
            return None;
        }
        *self.budget -= 1;
        let mut buf = Vec::new();
        let t = self.db.find_tree(&id, &mut buf).ok()?;
        Some(t.entries.iter().map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned())).collect())
    }

    /// Report the paths under `prefix` where `new` differs from every tree in `others`. None:
    /// unknown. Stops (Some) once more than PATHS are found, with `truncated`.
    ///
    /// With two sides (a branch update: old tip, default tip), a path that differs from the old
    /// tip but equals the default tip's was set back by this push: it goes to `back`, walked
    /// with the old tip alone (`back` mode).
    fn diff(&mut self, prefix: &mut BString, new: Option<ObjectId>, others: Vec<Option<ObjectId>>, back: bool) -> Option<()> {
        // A side that holds this very tree: nothing under it differs from every side.
        // (A branch set wholly back to the default tip is walked: every path of it is a revert.)
        let wholly_back = !back && others.len() == 2 && others[1] == new && others[0] != new;
        if new.is_some() && others.contains(&new) && !wholly_back || others.iter().all(Option::is_none) && new.is_none() {
            return Some(());
        }
        let n = self.tree(new)?;
        let os = others.iter().map(|o| self.tree(*o)).collect::<Option<Vec<_>>>()?;
        let mut names: Vec<&BString> = n.iter().map(|e| &e.0).chain(os.iter().flatten().map(|e| &e.0)).collect();
        names.sort();
        names.dedup();
        type E = Option<(gix::objs::tree::EntryMode, ObjectId)>;
        let find = |t: &[Entry], name: &BString| -> E { t.iter().find(|e| &e.0 == name).map(|e| (e.1, e.2)) };
        let sub = |e: E| e.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
        let leaf = |e: &E| e.is_some_and(|(m, _)| !m.is_tree());
        for name in names {
            if self.truncated {
                return Some(());
            }
            let ne = find(&n, name);
            let oe: Vec<E> = os.iter().map(|t| find(t, name)).collect();
            let at = prefix.len();
            if oe[0] == ne {
                continue; // unchanged by this push (or, with one side, the same as it)
            }
            let set_back = !back && oe.len() == 2 && oe[1] == ne;
            if oe.contains(&ne) && !set_back {
                continue;
            }
            if !prefix.is_empty() {
                prefix.push(b'/');
            }
            prefix.extend_from_slice(name);
            // With a revert, only the old tip is compared below: the default tip's is the same.
            let (oe, into_back) = if set_back { (vec![oe[0]], true) } else { (oe, back) };
            // The leaf here (a file, link or submodule on either side), then anything below.
            if (leaf(&ne) || oe.iter().any(leaf)) && !oe.iter().any(|o| leaf(o) && *o == ne) {
                let blob = |e: &E| match e {
                    Some((m, id)) if !m.is_tree() => id.to_string(),
                    _ => ObjectId::null(gix::hash::Kind::Sha1).to_string(),
                };
                self.push(prefix, into_back, [blob(&oe[0]), blob(&ne)]);
            }
            let (nt, ots): (Option<ObjectId>, Vec<Option<ObjectId>>) = (sub(ne), oe.iter().map(|o| sub(*o)).collect());
            if nt.is_some() || ots.iter().any(Option::is_some) {
                self.diff(prefix, nt, ots, into_back)?;
            }
            prefix.truncate(at);
        }
        Some(())
    }

    fn push(&mut self, path: &BString, back: bool, oids: [String; 2]) {
        if back {
            if self.back.len() < PATHS {
                self.back.push(path.to_str_lossy().into_owned());
                self.back_oids.push(oids);
            }
        } else if self.out.len() >= PATHS {
            self.truncated = true;
        } else {
            self.out.push(path.to_str_lossy().into_owned());
            self.out_oids.push(oids);
        }
    }
}

/// Pairs one `overlap-paths` call measures at most.
pub const MEASURE_PAIRS: usize = 25;
/// Wall time one `overlap-paths` call spends before leaving the rest unanswered.
const MEASURE_TIME: std::time::Duration = std::time::Duration::from_secs(20);

/// The paths `theirs` holds as work against `ours` (the Repo DO's overlap index, githost#95): what
/// it changed since its merge base with `ours`, less what `ours` already has the same way (the same
/// entry, or the same absence, at both tips). A tip in `ours` holds nothing, and so, path by path,
/// does a change `ours` took in by a squash or a cherry-pick. At most `max` paths, with `truncated`;
/// `unrelated` when the two share no commit (nothing is held then). A merge base past compare's caps
/// is an error the caller keeps the rows for.
pub(crate) fn held(g: &gix::Repository, ours: ObjectId, theirs: ObjectId, max: usize) -> Result<serde_json::Value, String> {
    use serde_json::json;
    let err = |e: Box<dyn std::error::Error + Send + Sync>| e.to_string();
    let from = crate::code::merge_base(g, ours, theirs).map_err(|v| v["error"].as_str().unwrap_or("Timeout").to_owned())?;
    let Some(from) = from else {
        return Ok(json!({"paths": [], "truncated": false, "unrelated": true}));
    };
    if from == theirs {
        return Ok(json!({"paths": [], "truncated": false}));
    }
    let changed = crate::owners::paths_between(g, Some(from), theirs, crate::owners::MAX_PATHS).map_err(err)?;
    let truncated_all = changed.len() > crate::owners::MAX_PATHS;
    let ours_tree = g.find_commit(ours).map_err(|e| e.to_string())?.tree().map_err(|e| e.to_string())?;
    let theirs_tree = g.find_commit(theirs).map_err(|e| e.to_string())?.tree().map_err(|e| e.to_string())?;
    let at = |t: &gix::Tree<'_>, p: &str| -> Result<Option<(ObjectId, u16)>, String> {
        Ok(t.lookup_entry_by_path(p).map_err(|e| e.to_string())?.map(|e| (e.object_id(), e.mode().value())))
    };
    let mut out: Vec<String> = Vec::new();
    let mut truncated = truncated_all;
    for p in changed.into_iter().take(crate::owners::MAX_PATHS) {
        if at(&ours_tree, &p)? == at(&theirs_tree, &p)? {
            continue;
        }
        if out.len() >= max {
            truncated = true;
            break;
        }
        out.push(p);
    }
    Ok(json!({"paths": out, "truncated": truncated}))
}

/// `overlap-paths`: `held` for each of `pairs` (≤ MEASURE_PAIRS of `{ours, theirs}`), each answered
/// `{paths, truncated, unrelated?}`, `{error}`, or null once MEASURE_TIME is spent (ask again).
pub(crate) fn held_pairs(g: &gix::Repository, o: &serde_json::Value) -> super::Res<serde_json::Value> {
    use serde_json::{Value, json};
    let max = o.get("paths").and_then(Value::as_u64).unwrap_or(PATHS as u64).min(crate::owners::MAX_PATHS as u64) as usize;
    let pairs = o.get("pairs").and_then(Value::as_array).ok_or("missing pairs")?;
    if pairs.len() > MEASURE_PAIRS {
        return Err(format!("at most {MEASURE_PAIRS} pairs").into());
    }
    let start = std::time::Instant::now();
    let mut answers = Vec::with_capacity(pairs.len());
    for p in pairs {
        if start.elapsed() >= MEASURE_TIME {
            answers.push(Value::Null);
            continue;
        }
        let ours = crate::api::oid(p, "ours")?;
        let theirs = crate::api::oid(p, "theirs")?;
        answers.push(held(g, ours, theirs, max).unwrap_or_else(|e| json!({"error": e})));
    }
    Ok(json!({"answers": answers}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::merge::tests::Repo;
    use crate::protect::Both;

    fn paths(r: &Repo, wants: Vec<Want>) -> Vec<TipPaths> {
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        changed(Both { live: &live, new: None }, wants)
    }
    fn want(name: &str, new: ObjectId, against: &[ObjectId]) -> Want {
        Want { name: name.into(), new, against: against.to_vec(), fork: None }
    }
    /// A new branch's: from its merge base with the default tip `tip`.
    fn fork(name: &str, new: ObjectId, tip: ObjectId) -> Want {
        Want { name: name.into(), new, against: Vec::new(), fork: Some(tip) }
    }
    fn list(t: &TipPaths) -> Vec<&str> {
        t.paths.as_ref().unwrap().iter().map(String::as_str).collect()
    }

    #[test]
    fn held_leaves_out_what_the_base_already_has() {
        let r = Repo::new("overlap-held");
        r.write("a.md", "a");
        let base = r.commit("b.md", "b", "base");
        r.git(&["checkout", "-q", "-b", "fix"]);
        r.write("c.md", "c");
        let fix = r.commit("a.md", "a2", "fix");
        r.git(&["checkout", "-q", "main"]);
        let g = r.open();
        let list = |v: serde_json::Value| -> Vec<String> { serde_json::from_value(v["paths"].clone()).unwrap() };
        // Before it lands: both its paths.
        assert_eq!(list(held(&g, base, fix, 100).unwrap()), ["a.md", "c.md"]);
        // Merged in: nothing.
        r.git(&["merge", "-q", "--no-ff", "-m", "land", "fix"]);
        assert_eq!(list(held(&g, r.head(), fix, 100).unwrap()), Vec::<String>::new());
        // Squashed in part: only what main lacks.
        r.git(&["reset", "-q", "--hard", &base.to_string()]);
        let squashed = r.commit("a.md", "a2", "squash a");
        let g = r.open();
        assert_eq!(list(held(&g, squashed, fix, 100).unwrap()), ["c.md"]);
        // Another history holds nothing.
        r.git(&["checkout", "-q", "--orphan", "other"]);
        let orphan = r.commit("z.md", "z", "orphan");
        let g = r.open();
        let v = held(&g, base, orphan, 100).unwrap();
        assert_eq!(v["unrelated"], true);
        assert_eq!(list(v), Vec::<String>::new());
        // A page of pairs.
        let v = held_pairs(&g, &serde_json::json!({"pairs": [{"ours": base.to_string(), "theirs": fix.to_string()}, {"ours": squashed.to_string(), "theirs": fix.to_string()}]})).unwrap();
        assert_eq!(list(v["answers"][0].clone()), ["a.md", "c.md"]);
        assert_eq!(list(v["answers"][1].clone()), ["c.md"]);
    }

    #[test]
    fn branch_paths_ignore_the_default_branchs_own_changes() {
        let r = Repo::new("overlap-paths");
        r.write("AGENTS.md", "rules");
        r.write("src/a.ts", "a");
        let base = r.commit("src/deep/b.ts", "b", "base");
        r.git(&["checkout", "-q", "-b", "fix"]);
        let fix1 = r.commit("src/a.ts", "a2", "fix a");
        r.git(&["checkout", "-q", "main"]);
        let main2 = r.commit("AGENTS.md", "rules 2", "rules");
        // The branch merges main in and changes a file deep down, and deletes one.
        r.git(&["checkout", "-q", "fix"]);
        r.git(&["merge", "-q", "--no-ff", "-m", "merge main", "main"]);
        r.write("src/deep/c.ts", "c");
        r.git(&["rm", "-q", "src/deep/b.ts"]);
        let fix2 = r.commit("src/deep/c.ts", "c", "c");

        let got = paths(&r, vec![
            want("refs/heads/fix", fix1, &[base]),
            want("refs/heads/fix", fix2, &[fix1, main2]),
            want("refs/heads/main", main2, &[base]),
            fork("refs/heads/new", fix2, main2),
        ]);
        assert_eq!(list(&got[0]), ["src/a.ts"], "a new commit's file");
        assert_eq!(list(&got[1]), ["src/deep/b.ts", "src/deep/c.ts"], "not main's AGENTS.md, merged in");
        assert_eq!(list(&got[2]), ["AGENTS.md"], "the default branch: what the push changed");
        assert_eq!(list(&got[3]), ["src/a.ts", "src/deep/b.ts", "src/deep/c.ts"], "a new branch: from its merge base with the default tip (main2, merged in)");
        let first = paths(&r, vec![want("refs/heads/first", base, &[])]);
        assert_eq!(list(&first[0]), ["AGENTS.md", "src/a.ts", "src/deep/b.ts"], "nothing to compare with: every path");
        assert!(got.iter().all(|t| !t.truncated));
        // Merging main in sets AGENTS.md to main's version: listed as set back, which drops a row
        // the branch never had (no harm); a merge can't be told from a revert by trees alone.
        assert_eq!(got[1].reverted, ["AGENTS.md"]);
        assert!([&got[0], &got[2], &got[3]].iter().all(|t| t.reverted.is_empty()));

        // The branch sets src/a.ts back to main's version: no longer its change.
        r.write("src/a.ts", "a");
        let fix3 = r.commit("src/a.ts", "a", "revert a");
        let got = paths(&r, vec![want("refs/heads/fix", fix3, &[fix2, main2])]);
        assert_eq!(list(&got[0]), Vec::<&str>::new());
        assert_eq!(got[0].reverted, ["src/a.ts"]);
    }

    #[test]
    fn each_path_says_its_entry_before_and_after() {
        let r = Repo::new("overlap-oids");
        r.write("keep.md", "k");
        let base = r.commit("notes.md", "one", "base");
        let two = r.commit("notes.md", "two", "edit");
        r.git(&["rm", "-q", "keep.md"]);
        let gone = r.commit("new.md", "n", "add and delete");
        let blob = |c: ObjectId, path: &str| r.git(&["rev-parse", &format!("{c}:{path}")]).trim().to_string();
        let zero = ObjectId::null(gix::hash::Kind::Sha1).to_string();

        let got = paths(&r, vec![want("refs/heads/main", two, &[base])]);
        assert_eq!(list(&got[0]), ["notes.md"]);
        assert_eq!(got[0].oids, [[blob(base, "notes.md"), blob(two, "notes.md")]]);
        // Undone: the same blob as before, so a watch over both pushes sees no change.
        let back = r.commit("notes.md", "one", "undo");
        let got = paths(&r, vec![want("refs/heads/main", back, &[gone])]);
        assert_eq!(list(&got[0]), ["notes.md"]);
        assert_eq!(got[0].oids, [[blob(two, "notes.md"), blob(base, "notes.md")]]);
        // Added and deleted: the zero id on the side without the file.
        let got = paths(&r, vec![want("refs/heads/main", gone, &[two])]);
        assert_eq!(list(&got[0]), ["keep.md", "new.md"]);
        assert_eq!(got[0].oids, [[blob(two, "keep.md"), zero.clone()], [zero, blob(gone, "new.md")]]);
    }

    #[test]
    fn capped_and_budgeted() {
        let r = Repo::new("overlap-cap");
        let base = r.commit("x", "0", "base");
        for i in 0..PATHS + 5 {
            r.write(&format!("d/f{i:03}"), "1");
        }
        let big = r.commit("x", "1", "many");
        let got = paths(&r, vec![want("refs/heads/b", big, &[base])]);
        assert_eq!(got[0].paths.as_ref().unwrap().len(), PATHS);
        assert!(got[0].truncated);
        // Out of budget: unknown, not a short list.
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let mut walk = Walk { db: Both { live: &live, new: None }, budget: &mut 1, out: Vec::new(), truncated: false, back: Vec::new(), out_oids: Vec::new(), back_oids: Vec::new() };
        let (n, o) = (walk.root(big).unwrap(), walk.root(base).unwrap());
        assert_eq!(walk.diff(&mut BString::default(), Some(n), vec![Some(o)], false), None);
    }

    #[test]
    fn which_refs() {
        let id = |c: char| c.to_string().repeat(40);
        let z = "0".repeat(40);
        let head = ObjectId::from_hex(id('a').as_bytes()).unwrap();
        let cmds: Vec<(String, String, String)> = [
            ("refs/heads/main", id('b'), id('c')),
            ("refs/heads/topic", z.clone(), id('c')),
            ("refs/heads/gh-readonly-queue/main/pr-1-x", z.clone(), id('c')),
            ("refs/heads/gone", id('b'), z.clone()),
            ("refs/tags/v1", z.clone(), id('c')),
            ("refs/for/main", z.clone(), id('c')),
            ("refs/for/other", z.clone(), id('c')),
        ]
        .into_iter()
        .map(|(n, o, w)| (n.to_owned(), o, w))
        .collect();
        let w = wants(&cmds, Some(("refs/heads/main", head)));
        let got: Vec<_> = w.iter().map(|w| (w.name.as_str(), w.against.len())).collect();
        assert_eq!(got, [("refs/heads/main", 1), ("refs/heads/topic", 0), ("refs/for/main", 0)]);
        assert_eq!(w[0].against[0].to_string(), id('b'), "the default branch against its old tip");
        assert!(w[1].against.is_empty() && w[1].fork == Some(head), "a new branch from its merge base with the default tip");
        assert!(w[2].against.is_empty() && w[2].fork == Some(head), "a refs/for push too");
    }

    #[test]
    fn a_new_branch_holds_only_what_it_changed_since_it_left() {
        let r = Repo::new("overlap-fork");
        r.write("PRINCIPLES.md", "p");
        let base = r.commit("src/a.ts", "a", "base");
        // The default branch moves on after the branch left it.
        let main2 = r.commit("PRINCIPLES.md", "p2", "principles");
        r.git(&["checkout", "-q", "-b", "old", &base.to_string()]);
        let old = r.commit("src/a.ts", "a2", "fix a");
        // Another history: no commit in common with the default branch.
        r.git(&["checkout", "-q", "--orphan", "rewritten"]);
        r.write("PRINCIPLES.md", "p3");
        let other = r.commit("src/a.ts", "a3", "rewritten");

        let got = paths(&r, vec![fork("refs/heads/old", old, main2), fork("refs/heads/rewritten", other, main2)]);
        assert_eq!(list(&got[0]), ["src/a.ts"], "not the default branch's PRINCIPLES.md, changed after it left");
        assert_eq!(got[1].paths, None, "no common ancestor: unknown, not every file");
        // Out of commit reads: unknown too.
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both { live: &live, new: None };
        assert_eq!(merge_base(db, old, main2, &std::cell::Cell::new(1)), None);
        assert_eq!(merge_base(db, old, main2, &std::cell::Cell::new(100)), Some(base));
    }
}
