//! Which of a push's updates carried each of its pack's commits (`carriedBy`, parallel to the
//! receive's `commits`): a commit page says "pushed by X to main" from it.
//!
//! The updates are taken in priority order: the default branch first, then other branches by name,
//! then every other ref by name; deletions carry nothing. From each update's new tip (a tag's
//! peeled), the walk goes through parents among the pack's own commits only: a parent outside the
//! pack ends it, and a commit already given an update isn't walked again. So the cost is the pack's
//! commits, never the history behind them. A commit no update reaches gets -1.

use gix::ObjectId;
use std::collections::HashMap;

/// `commits`: the pack's, as the receive lists them. `updates`: the push's commands as
/// (ref, new), in the order the client sent them (an index is a place in it). `default`: the
/// default branch's ref. `peel`: a tip's commit (a tag's target, peeled), when it's one.
/// `parents`: a pack commit's parents (none when it can't be read).
pub(crate) fn carried_by(
    commits: &[String],
    updates: &[(String, String)],
    default: Option<&str>,
    peel: impl Fn(&str) -> Option<ObjectId>,
    mut parents: impl FnMut(&ObjectId) -> Vec<ObjectId>,
) -> Vec<i32> {
    let mut at: HashMap<ObjectId, usize> = HashMap::with_capacity(commits.len());
    for (i, c) in commits.iter().enumerate() {
        if let Ok(id) = ObjectId::from_hex(c.as_bytes()) {
            at.insert(id, i);
        }
    }
    let mut out = vec![-1i32; commits.len()];
    let rank = |name: &str| {
        if Some(name) == default {
            0
        } else if name.starts_with("refs/heads/") {
            1
        } else {
            2
        }
    };
    let mut order: Vec<usize> = (0..updates.len()).filter(|&i| !updates[i].1.bytes().all(|b| b == b'0')).collect();
    order.sort_by(|&a, &b| (rank(&updates[a].0), &updates[a].0, a).cmp(&(rank(&updates[b].0), &updates[b].0, b)));
    let mut stack = Vec::new();
    for u in order {
        let Ok(index) = i32::try_from(u) else { break };
        let Some(tip) = peel(&updates[u].1) else { continue };
        stack.push(tip);
        while let Some(id) = stack.pop() {
            let Some(&i) = at.get(&id) else { continue };
            if out[i] != -1 {
                continue;
            }
            out[i] = index;
            stack.extend(parents(&id).into_iter().filter(|p| at.get(p).is_some_and(|&j| out[j] == -1)));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u8) -> ObjectId {
        ObjectId::from_hex(format!("{n:02x}").repeat(20).as_bytes()).unwrap()
    }

    /// A history: 1 ← 2 ← 3 (main), 2 ← 4 (topic), 4 ← 5 tagged by tag 9; 0 is outside the pack,
    /// the parent of 1.
    fn run(updates: &[(&str, u8)], default: Option<&str>) -> Vec<i32> {
        let commits: Vec<String> = [1, 2, 3, 4, 5, 6].iter().map(|&n| id(n).to_string()).collect();
        let parents: HashMap<ObjectId, Vec<ObjectId>> =
            [(1, vec![0]), (2, vec![1]), (3, vec![2]), (4, vec![2]), (5, vec![4]), (6, vec![])].into_iter().map(|(c, ps)| (id(c), ps.into_iter().map(id).collect())).collect();
        let updates: Vec<(String, String)> = updates.iter().map(|(r, n)| ((*r).to_owned(), if *n == 0 { "0".repeat(40) } else { id(*n).to_string() })).collect();
        let mut walked = 0;
        let out = carried_by(
            &commits,
            &updates,
            default,
            |t| {
                let t = ObjectId::from_hex(t.as_bytes()).ok()?;
                Some(if t == id(9) { id(5) } else { t })
            },
            |c| {
                walked += 1;
                parents.get(c).cloned().unwrap_or_default()
            },
        );
        assert!(walked <= commits.len(), "each pack commit read once at most");
        out
    }

    #[test]
    fn the_default_branch_takes_what_it_reaches_first_then_branches_then_the_rest_by_name() {
        // Sent: tag, topic, main. main (index 2) takes 1..3; topic (1) takes 4; the tag (0), 5.
        let out = run(&[("refs/tags/v1", 9), ("refs/heads/topic", 4), ("refs/heads/main", 3)], Some("refs/heads/main"));
        assert_eq!(out, vec![2, 2, 2, 1, 0, -1], "6: no update reaches it");
        // With another default, it takes the shared history.
        let out = run(&[("refs/tags/v1", 9), ("refs/heads/topic", 4), ("refs/heads/main", 3)], Some("refs/heads/topic"));
        assert_eq!(out, vec![1, 1, 2, 1, 0, -1]);
        // No default among the updates: branches by name (main before topic).
        let out = run(&[("refs/heads/topic", 5), ("refs/heads/main", 3)], None);
        assert_eq!(out, vec![1, 1, 1, 0, 0, -1]);
    }

    #[test]
    fn a_deletion_carries_nothing_and_a_single_ref_push_carries_what_it_reaches() {
        let out = run(&[("refs/heads/gone", 0), ("refs/heads/main", 5)], Some("refs/heads/main"));
        assert_eq!(out, vec![1, 1, -1, 1, 1, -1]);
    }
}
