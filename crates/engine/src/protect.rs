//! Branch protection checks on a push (projects/collab branch-protection.md, increment 3). For
//! each pushed update (not creations or deletions) the engine reports whether it is a force push
//! (the old tip isn't an ancestor of the new) and whether it brings merge commits (for required
//! linear history); the gateway decides which refs a rule covers, with its one pattern matcher.
//! Computed inside the receive-pack call, natively, over the accepted packs plus the staged one:
//! no extra request. The walks share one budget per push; past it, refs go unchecked, and the
//! gateway refuses unchecked updates of protected refs.
use gix::objs::Exists;
use gix::ObjectId;
use serde::Serialize;

/// Commits walked looking for the old tip before calling the update a force push.
pub const ANCESTRY_CAP: usize = 200_000;
/// Commits walked looking for merges before answering "unknown".
pub const MERGES_CAP: usize = 10_000;
/// Updates checked per push.
pub const MAX_REFS: usize = 1000;
/// Commits walked per push, over every update.
pub const BUDGET: usize = 1_000_000;

/// The accepted packs, then the staged pack (objects only the push brought).
#[derive(Clone, Copy)]
pub struct Both<'a> {
    pub live: &'a gix::odb::Handle,
    pub new: Option<&'a gix::odb::Handle>,
}

impl gix::objs::Find for Both<'_> {
    fn try_find<'a>(&self, id: &gix::oid, buffer: &'a mut Vec<u8>) -> gix::Result<Option<gix::objs::Data<'a>>> {
        if let Some(n) = self.new {
            if !self.live.exists(id) {
                return n.try_find(id, buffer);
            }
        }
        self.live.try_find(id, buffer)
    }
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Check {
    #[serde(rename = "ref")]
    pub name: String,
    /// The old tip is not an ancestor of the new one (or couldn't be found within the cap).
    pub forced: bool,
    /// Commits new..old include a merge; null if more than MERGES_CAP commits came in.
    pub merges: Option<bool>,
}

/// Check one update `old` → `new` (both non-zero) of `name`, spending from `budget` (commits
/// walked); None if the budget ran out first.
pub fn check(db: Both<'_>, name: &str, old: ObjectId, new: ObjectId, budget: &mut usize) -> Option<Check> {
    if *budget == 0 {
        return None;
    }
    let mut forced = true;
    let mut walked = 0usize;
    for info in gix::traverse::commit::Simple::new([new], db) {
        let Ok(info) = info else { break };
        walked += 1;
        if info.id == old {
            forced = false;
            break;
        }
        if walked >= ANCESTRY_CAP.min(*budget) {
            break;
        }
    }
    *budget = budget.saturating_sub(walked);
    let merges = merges(db, old, new, forced, budget);
    Some(Check { name: name.to_owned(), forced, merges })
}

/// One commit's parents and committer time; None if it can't be read as a commit.
fn parse(db: Both<'_>, id: &gix::oid, buf: &mut Vec<u8>) -> Option<(Vec<ObjectId>, i64)> {
    use gix::objs::Find;
    let data = db.try_find(id, buf).ok()??;
    if data.kind != gix::objs::Kind::Commit {
        return None;
    }
    let c = gix::objs::CommitRef::from_bytes(data.data, id.kind()).ok()?;
    Some((c.parents().collect(), c.time().map_or(0, |t| t.seconds)))
}

/// Do the commits `new` brings over `old` (reachable from new, not from old) include a merge?
/// None if more than MERGES_CAP of them (or the budget) come first, or one can't be read.
///
/// The answer is the one `Simple::new([new]).hide([old])` gave, commit for commit and in the
/// same order, without painting old's history first (that cost ~0.2–0.4 ms per pushed commit:
/// 14–72 s for a 100k-commit fast-forward at 1M commits). Until its first merge, new..old is a
/// single-parent chain from `new`, and it ends where that chain enters old's ancestry. So: walk
/// the chain (at most MERGES_CAP + 1 commits, stopping at a merge or a root), then find the
/// first chain commit `old` reaches. For a fast-forward that is `old` itself (if a chain commit
/// were an ancestor of old, old would have to be one of its ancestors too, so the two are the
/// same commit). For a force push, a walk back from `old` newest first, which stops once
/// everything left is older than every chain commit still in question (git's date cut-off, with
/// its five commits of slop for clock skew), and after ANCESTRY_CAP commits answers None.
fn merges(db: Both<'_>, old: ObjectId, new: ObjectId, forced: bool, budget: &mut usize) -> Option<bool> {
    let cap = MERGES_CAP.min(*budget);
    let mut buf = Vec::new();
    // (id, time, merge); None in place of an unreadable commit, which ends the chain.
    let mut chain: Vec<Option<(ObjectId, i64, bool)>> = Vec::new();
    let mut cur = new;
    while chain.len() <= cap && (forced || cur != old) {
        let Some((parents, time)) = parse(db, &cur, &mut buf) else {
            chain.push(None);
            break;
        };
        chain.push(Some((cur, time, parents.len() > 1)));
        match parents.as_slice() {
            [p] => cur = *p,
            _ => break, // a merge (the walk stops at it) or a root
        }
    }
    let hidden = if forced { first_reached(db, old, &chain, budget)? } else { chain.len() };
    let mut n = 0usize;
    let mut out = Some(false);
    for c in &chain[..hidden] {
        let Some((_, _, merge)) = c else {
            out = None;
            break;
        };
        n += 1;
        if n > cap {
            out = None;
            break;
        }
        if *merge {
            out = Some(true);
            break;
        }
    }
    *budget = budget.saturating_sub(n);
    out
}

/// The index of the first `chain` commit reachable from `old` (chain.len() if none), by a walk
/// back from `old` in committer-time order; None past ANCESTRY_CAP (or the budget) commits.
fn first_reached(db: Both<'_>, old: ObjectId, chain: &[Option<(ObjectId, i64, bool)>], budget: &mut usize) -> Option<usize> {
    use std::collections::{BinaryHeap, HashMap, HashSet};
    let index: HashMap<ObjectId, usize> = chain.iter().enumerate().filter_map(|(i, c)| c.map(|(id, ..)| (id, i))).collect();
    // The oldest committer time among chain[..first]: below it, nothing in question is reachable.
    let floor = |first: usize| chain[..first].iter().flatten().map(|&(_, t, _)| t).min().unwrap_or(i64::MIN);
    let mut first = chain.len();
    let mut below = floor(first);
    let cap = ANCESTRY_CAP.min(*budget);
    let mut buf = Vec::new();
    let mut queue = BinaryHeap::new();
    let mut seen = HashSet::new();
    let Some((_, t)) = parse(db, &old, &mut buf) else { return Some(first) };
    queue.push((t, old));
    seen.insert(old);
    let (mut walked, mut slop) = (0usize, 5);
    while let Some((_, id)) = queue.pop() {
        if let Some(&i) = index.get(&id)
            && i < first
        {
            first = i;
            below = floor(first);
        }
        if first == 0 {
            break;
        }
        walked += 1;
        if walked > cap {
            *budget = budget.saturating_sub(walked);
            return None;
        }
        // Unreadable history can't reach the chain as far as this walk can tell; the earlier
        // walk likewise stopped painting there.
        let Some((parents, _)) = parse(db, &id, &mut buf) else { continue };
        for p in parents {
            if seen.insert(p) {
                let t = parse(db, &p, &mut buf).map_or(i64::MIN, |(_, t)| t);
                queue.push((t, p));
            }
        }
        if queue.peek().is_none_or(|&(t, _)| t < below) {
            slop -= 1;
            if slop == 0 {
                break;
            }
        } else {
            slop = 5;
        }
    }
    *budget = budget.saturating_sub(walked);
    Some(first)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::merge::tests::Repo;

    #[test]
    fn force_pushes_and_merges() {
        let r = Repo::new("protect");
        let base = r.commit("a", "1", "base");
        let ff = r.commit("a", "2", "ff");
        r.git(&["checkout", "-q", "-b", "side", &base.to_string()]);
        let side = r.commit("b", "1", "side");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["merge", "-q", "--no-ff", "-m", "merge", "side"]);
        let merged = r.head();
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both { live: &live, new: None };
        let b = &mut BUDGET.clone();
        let c = check(db, "refs/heads/main", base, ff, b).unwrap();
        assert_eq!((c.forced, c.merges), (false, Some(false)), "fast-forward");
        let c = check(db, "refs/heads/main", ff, side, b).unwrap();
        assert_eq!((c.forced, c.merges), (true, Some(false)), "rewrite");
        let c = check(db, "refs/heads/main", ff, merged, b).unwrap();
        assert_eq!((c.forced, c.merges), (false, Some(true)), "merge commit");
        assert!(check(db, "refs/heads/main", base, ff, &mut 0).is_none(), "no budget: unchecked");
    }

    /// The check as it was before the bounded walk (8292b2c): the merge scan hid `old`.
    fn reference(db: Both<'_>, old: ObjectId, new: ObjectId) -> (bool, Option<bool>) {
        let forced = !gix::traverse::commit::Simple::new([new], db).take(ANCESTRY_CAP).any(|i| i.is_ok_and(|i| i.id == old));
        let mut merges = Some(false);
        let mut n = 0usize;
        for info in gix::traverse::commit::Simple::new([new], db).hide([old]).unwrap() {
            let Ok(info) = info else {
                merges = None;
                break;
            };
            n += 1;
            if n > MERGES_CAP {
                merges = None;
                break;
            }
            if info.parent_ids.len() > 1 {
                merges = Some(true);
                break;
            }
        }
        (forced, merges)
    }

    /// `commits` (parents as indices into it) by git fast-import, committer times increasing.
    fn dag(r: &Repo, commits: &[Vec<usize>]) -> Vec<ObjectId> {
        let mut s = String::new();
        for (i, parents) in commits.iter().enumerate() {
            s += &format!("commit refs/heads/c{i}\nmark :{}\ncommitter c <c@x> {} +0000\ndata {}\n{i}\n", i + 1, 1_600_000_000 + i, format!("{i}").len());
            for (k, p) in parents.iter().enumerate() {
                s += &format!("{} :{}\n", if k == 0 { "from" } else { "merge" }, p + 1);
            }
            s += &format!("M 100644 inline f\ndata {}\n{i}\n\n", format!("{i}").len());
        }
        s += "done\n";
        let marks = r.dir.join("marks");
        let mut child = std::process::Command::new("git")
            .args(["fast-import", "--quiet", "--done", &format!("--export-marks={}", marks.display())])
            .current_dir(&r.dir)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        use std::io::Write;
        child.stdin.take().unwrap().write_all(s.as_bytes()).unwrap();
        assert!(child.wait().unwrap().success());
        let mut ids = vec![ObjectId::null(gix::hash::Kind::Sha1); commits.len()];
        for l in std::fs::read_to_string(marks).unwrap().lines() {
            let (m, id) = l.split_once(' ').unwrap();
            ids[m[1..].parse::<usize>().unwrap() - 1] = ObjectId::from_hex(id.as_bytes()).unwrap();
        }
        ids
    }

    /// The bounded walk answers as the hide walk did, for every pair of commits in random
    /// histories with branches, merges, octopus merges and several roots.
    #[test]
    fn same_answers_as_the_hide_walk() {
        let mut seed = 0x2545f491u32;
        let mut rnd = |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as usize % n
        };
        for round in 0..6 {
            let r = Repo::new(&format!("protect-dag-{round}"));
            let mut commits: Vec<Vec<usize>> = vec![vec![]];
            for i in 1..40 {
                let parents = match rnd(10) {
                    0 if i > 3 => vec![],
                    1 | 2 => vec![rnd(i), rnd(i), rnd(i)],
                    3 | 4 => vec![i - 1, rnd(i)],
                    _ => vec![if rnd(3) == 0 { rnd(i) } else { i - 1 }],
                };
                let mut d = vec![];
                for p in parents {
                    if !d.contains(&p) {
                        d.push(p);
                    }
                }
                commits.push(d);
            }
            let ids = dag(&r, &commits);
            let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
            let db = Both { live: &live, new: None };
            for &old in &ids {
                for &new in &ids {
                    let c = check(db, "refs/heads/x", old, new, &mut BUDGET.clone()).unwrap();
                    assert_eq!((c.forced, c.merges), reference(db, old, new), "round {round}: {old} -> {new}");
                }
            }
        }
    }

    /// A fast-forward over more than MERGES_CAP commits is unknown, as before, and costs about
    /// MERGES_CAP commits of walk, not the whole push.
    #[test]
    fn long_fast_forwards_stop_at_the_cap() {
        let r = Repo::new("protect-long");
        let n = MERGES_CAP + 50;
        let commits: Vec<Vec<usize>> = (0..n).map(|i| if i == 0 { vec![] } else { vec![i - 1] }).collect();
        let ids = dag(&r, &commits);
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both { live: &live, new: None };
        for (old, new) in [(0, n - 1), (n - 1 - MERGES_CAP, n - 1), (n - MERGES_CAP, n - 1), (n - 1, 0), (n - 10, 5)] {
            let mut b = BUDGET;
            let c = check(db, "refs/heads/x", ids[old], ids[new], &mut b).unwrap();
            assert_eq!((c.forced, c.merges), reference(db, ids[old], ids[new]), "{old} -> {new}");
            assert!(BUDGET - b <= 2 * n + 2, "walked {} commits", BUDGET - b);
        }
    }
}
