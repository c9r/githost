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
    let mut merges = Some(false);
    match gix::traverse::commit::Simple::new([new], db).hide([old]) {
        Ok(walk) => {
            let mut n = 0usize;
            for info in walk {
                let Ok(info) = info else {
                    merges = None;
                    break;
                };
                n += 1;
                if n > MERGES_CAP.min(*budget) {
                    merges = None;
                    break;
                }
                if info.parent_ids.len() > 1 {
                    merges = Some(true);
                    break;
                }
            }
            *budget = budget.saturating_sub(n);
        }
        Err(_) => merges = None,
    }
    Some(Check { name: name.to_owned(), forced, merges })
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
}
