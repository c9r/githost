//! Path grants (program project/platform issues/path-grants.md): for a writer whose grant names the
//! folders and files it may change, the paths each pushed branch or tag *introduces* that lie outside
//! them, computed inside the receive-pack call the gateway makes anyway, so a push gains no request.
//! The gateway sends the scopes (`x-githost-paths`) only for a path-limited writer; everyone else's
//! push costs what it did.
//!
//! What a push introduces on a branch: the paths where the new tip differs from the old tip, from
//! the default branch's tip and from their merge base. So merging the default branch in, or
//! rebasing onto it, never counts its changes as the writer's, even when it has moved on since. On
//! the default branch itself: the paths where the new tip differs from the old.
//!
//! Bounded, and closed when it can't tell: a fixed budget of tree reads and commits walked per push.
//! Past either, the ref's answer is `unknown`, and the gateway refuses it saying so.
use std::collections::{HashSet, VecDeque};

use gix::ObjectId;
use gix::bstr::{BString, ByteSlice};
use gix::objs::{Find, FindExt};
use serde::{Deserialize, Serialize};

/// Tree reads per push, over every ref.
pub const BUDGET: usize = 20_000;
/// Commits walked per push to find merge bases, over every ref.
pub const COMMITS: usize = 20_000;
/// Refs checked per push, at most; past it the rest are `unknown`.
pub const REFS: usize = 21;
/// Paths outside the scopes collected per ref before the merge base is consulted; past it `unknown`.
pub const CANDIDATES: usize = 1000;
/// Paths outside the scopes reported per ref (the refusal names the first).
pub const REPORT: usize = 5;
/// Tag objects followed from a ref to its commit, at most; past it `unknown`.
const TAGS: usize = 8;
/// Scopes, and entries per scope, at most (the gateway refuses a grant past these).
pub const SCOPES: usize = 16;
pub const ENTRIES: usize = 64;

/// The scopes, as the gateway sends them (`x-githost-paths`, URI-encoded JSON): each a list of
/// entries, folders ending in `/` and files; a path must lie inside every scope. And `n`, entries the
/// writer may not change whatever its scopes (a CI job's token and the workflows): a path must lie in
/// none. Either may be empty, not both.
#[derive(Deserialize, Debug, Default)]
pub struct Spec {
    pub s: Vec<Vec<String>>,
    #[serde(default)]
    pub n: Vec<String>,
}

/// Whether the file at `path` is the entry `e`, or lies in it when it's a folder.
fn inside(path: &[u8], e: &[u8]) -> bool {
    if e.ends_with(b"/") {
        path.starts_with(e)
    } else {
        path == e
    }
}

impl Spec {
    pub fn parse(header: &str) -> Result<Spec, String> {
        let text = crate::pushhooks::percent_decode(header)
            .map_err(|e| e.replace("x-githost-hooks", "x-githost-paths"))?;
        let spec: Spec =
            serde_json::from_str(&text).map_err(|e| format!("x-githost-paths: {e}"))?;
        if (spec.s.is_empty() && spec.n.is_empty())
            || spec.s.len() > SCOPES
            || spec.s.iter().any(|s| s.len() > ENTRIES)
            || spec.n.len() > ENTRIES
        {
            return Err(format!(
                "x-githost-paths: 1 to {SCOPES} scopes of at most {ENTRIES} entries, or entries not to change"
            ));
        }
        if spec
            .s
            .iter()
            .flatten()
            .chain(&spec.n)
            .any(|e| e.is_empty() || e.starts_with('/') || e.contains("//"))
        {
            return Err("x-githost-paths: an entry is a folder (`a/b/`) or a file (`a/b`)".into());
        }
        Ok(spec)
    }

    /// Whether the file (or link, or submodule) at `path` lies inside every scope.
    fn allows(&self, path: &[u8]) -> bool {
        self.s
            .iter()
            .all(|scope| scope.iter().any(|e| inside(path, e.as_bytes())))
            && !self.n.iter().any(|e| inside(path, e.as_bytes()))
    }

    /// Whether everything under the folder `dir` may change (so it needn't be walked): it lies inside
    /// every scope, and no entry of `n` holds it or lies under it.
    fn allows_all_under(&self, dir: &[u8]) -> bool {
        let mut folder = dir.to_vec();
        folder.push(b'/');
        if self
            .n
            .iter()
            .any(|e| inside(&folder, e.as_bytes()) || e.as_bytes().starts_with(&folder))
        {
            return false;
        }
        self.s.iter().all(|scope| {
            scope.iter().any(|e| {
                let e = e.as_bytes();
                e.ends_with(b"/")
                    && dir.len() + 1 >= e.len()
                    && dir.starts_with(&e[..e.len() - 1])
                    && (dir.len() + 1 == e.len() || dir[e.len() - 1] == b'/')
            })
        })
    }
}

/// One pushed ref: its name, its old and new tips (None: created), and the default branch's tip
/// (None: this ref is the default branch, or there is none yet).
pub struct Want {
    pub name: String,
    pub old: Option<ObjectId>,
    pub new: ObjectId,
    pub default: Option<ObjectId>,
}

/// Which refs are checked: every branch or tag created or updated (`refs/heads/*`, `refs/tags/*`,
/// deletions aside), and every proposal (`refs/for/*`). A tag counts because it can hold commits no branch has, and CI runs what a
/// pushed tag holds. A tag compares with the default branch, as a branch does.
/// A proposal is never refused for what it changes (that's checked when it's merged), but CI gives one
/// that reaches outside the scopes no secrets.
pub fn wants(commands: &[(String, String, String)], head: Option<(&str, ObjectId)>) -> Vec<Want> {
    let zero = |s: &str| s.bytes().all(|b| b == b'0');
    commands
        .iter()
        .filter(|(name, _, new)| {
            ["refs/heads/", "refs/tags/", "refs/for/"]
                .iter()
                .any(|p| name.starts_with(p))
                && !zero(new)
        })
        .filter_map(|(name, old, new)| {
            let new = ObjectId::from_hex(new.as_bytes()).ok()?;
            let old = (!zero(old))
                .then(|| ObjectId::from_hex(old.as_bytes()).ok())
                .flatten();
            let default = head.filter(|(h, _)| *h != name).map(|(_, t)| t);
            Some(Want {
                name: name.clone(),
                old,
                new,
                default,
            })
        })
        .collect()
}

#[derive(Serialize, Debug, Default, PartialEq)]
pub struct RefCheck {
    #[serde(rename = "ref")]
    pub name: String,
    /// The first paths (sorted, at most REPORT) this push introduces outside the scopes.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub outside: Vec<String>,
    /// How many there are in all (≥ `outside.len()`).
    #[serde(skip_serializing_if = "is_zero")]
    pub count: usize,
    /// Couldn't tell (out of budget, too many paths, an object unreadable): the gateway refuses.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unknown: bool,
    /// Something outside the scopes didn't count because the merge base has it too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excused: Option<Excused>,
}

/// What a check took the merge base's word for: the base, and the first path (sorted).
#[derive(Serialize, Debug, PartialEq)]
pub struct Excused {
    pub base: String,
    pub path: String,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

/// Each wanted ref's paths outside the scopes, spending from one budget of tree reads and one of
/// commits. Refs past REFS are `unknown`.
pub fn check(db: impl Find + Copy, spec: &Spec, wants: Vec<Want>) -> Vec<RefCheck> {
    let mut trees = BUDGET;
    let mut commits = COMMITS;
    wants
        .into_iter()
        .enumerate()
        .map(|(i, w)| {
            let name = w.name.clone();
            if i >= REFS {
                return RefCheck {
                    name,
                    unknown: true,
                    ..Default::default()
                };
            }
            match one(db, spec, &w, &mut trees, &mut commits) {
                Some((mut paths, excused)) => {
                    paths.sort();
                    let count = paths.len();
                    paths.truncate(REPORT);
                    RefCheck {
                        name,
                        outside: paths,
                        count,
                        unknown: false,
                        excused,
                    }
                }
                None => RefCheck {
                    name,
                    unknown: true,
                    ..Default::default()
                },
            }
        })
        .collect()
}

/// The ref's paths outside the scopes, and what its merge base excused of them; None: unknown.
fn one(
    db: impl Find + Copy,
    spec: &Spec,
    w: &Want,
    trees: &mut usize,
    commits: &mut usize,
) -> Option<(Vec<String>, Option<Excused>)> {
    let mut walk = Walk {
        db,
        budget: trees,
        spec,
        out: Vec::new(),
    };
    // An annotated tag names its commit through the tag object; one of anything else is unknown.
    let tip = peel(db, w.new)?;
    let new = walk.root(tip)?;
    let old = match w.old {
        Some(id) => Some(peel(db, id)?),
        None => None,
    };
    let mut against = Vec::new();
    for c in old.iter().chain(w.default.iter()) {
        against.push(Some(walk.root(*c)?));
    }
    if against.is_empty() {
        against.push(None); // the first push to an empty repository: every path is new
    }
    walk.diff(&mut BString::default(), Some(new), against)?;
    let candidates = walk.out;
    if candidates.is_empty() {
        return Some((candidates, None));
    }
    // A branch: what its merge base with the default branch already had isn't the writer's change.
    let Some(default) = w.default else {
        return Some((candidates, None));
    };
    let Some(base) = merge_base(db, tip, default, commits)? else {
        return Some((candidates, None));
    };
    let base_tree = walk_root(db, base)?;
    let new_tree = new;
    let mut out = Vec::new();
    let mut excused: Option<String> = None;
    for p in candidates {
        let at_new = entry_at(db, new_tree, p.as_bytes(), walk.budget)?;
        let at_base = entry_at(db, base_tree, p.as_bytes(), walk.budget)?;
        if at_new != at_base {
            out.push(p);
        } else if excused.as_ref().is_none_or(|e| p < *e) {
            excused = Some(p);
        }
    }
    let base = base.to_string();
    Some((out, excused.map(|path| Excused { base, path })))
}

/// The object `id` names once its tags are followed (at most TAGS of them); None: unreadable.
fn peel(db: impl Find + Copy, mut id: ObjectId) -> Option<ObjectId> {
    let mut buf = Vec::new();
    for _ in 0..TAGS {
        let found = db.try_find(&id, &mut buf).ok()??;
        if found.kind != gix::objs::Kind::Tag {
            return Some(id);
        }
        id = db.find_tag(&id, &mut buf).ok()?.target();
    }
    None
}

fn walk_root(db: impl Find + Copy, commit: ObjectId) -> Option<ObjectId> {
    let mut buf = Vec::new();
    db.find_commit(&commit, &mut buf).ok().map(|c| c.tree())
}

type Entry = (BString, gix::objs::tree::EntryMode, ObjectId);
type E = Option<(gix::objs::tree::EntryMode, ObjectId)>;

fn read_tree(db: impl Find + Copy, id: ObjectId, budget: &mut usize) -> Option<Vec<Entry>> {
    if *budget == 0 {
        return None;
    }
    *budget -= 1;
    let mut buf = Vec::new();
    let t = db.find_tree(&id, &mut buf).ok()?;
    Some(
        t.entries
            .iter()
            .map(|e| (e.filename.to_owned(), e.mode, e.oid.to_owned()))
            .collect(),
    )
}

/// The entry at `path` in the tree `root` (None: absent); outer None: out of budget or unreadable.
fn entry_at(db: impl Find + Copy, root: ObjectId, path: &[u8], budget: &mut usize) -> Option<E> {
    let mut tree = root;
    let mut parts = path.split(|b| *b == b'/').peekable();
    while let Some(part) = parts.next() {
        let entries = read_tree(db, tree, budget)?;
        let Some(e) = entries.iter().find(|e| e.0.as_bytes() == part) else {
            return Some(None);
        };
        if parts.peek().is_none() {
            return Some(Some((e.1, e.2)));
        }
        if !e.1.is_tree() {
            return Some(None);
        }
        tree = e.2;
    }
    Some(None)
}

/// A merge base of `a` and `b`: every ancestor of `b` (breadth-first, at most the budget), then
/// `a`'s ancestors breadth-first until one is among them. Some(None): no common ancestor within
/// what was walked of `a` and all of `b`'s history; None: out of budget (unknown). An older common
/// ancestor than the best counts more paths as the writer's, never fewer: it errs closed.
fn merge_base(
    db: impl Find + Copy,
    a: ObjectId,
    b: ObjectId,
    budget: &mut usize,
) -> Option<Option<ObjectId>> {
    let parents = |id: ObjectId| -> Option<Vec<ObjectId>> {
        let mut buf = Vec::new();
        let c = db.find_commit(&id, &mut buf).ok()?;
        Some(c.parents().collect())
    };
    let mut seen_b = HashSet::new();
    let mut q = VecDeque::from([b]);
    while let Some(id) = q.pop_front() {
        if !seen_b.insert(id) {
            continue;
        }
        if *budget == 0 {
            return None;
        }
        *budget -= 1;
        q.extend(parents(id)?);
    }
    let mut seen_a = HashSet::new();
    let mut q = VecDeque::from([a]);
    while let Some(id) = q.pop_front() {
        if seen_b.contains(&id) {
            return Some(Some(id));
        }
        if !seen_a.insert(id) {
            continue;
        }
        if *budget == 0 {
            return None;
        }
        *budget -= 1;
        q.extend(parents(id)?);
    }
    Some(None)
}

struct Walk<'a, D> {
    db: D,
    budget: &'a mut usize,
    spec: &'a Spec,
    out: Vec<String>,
}

impl<D: Find + Copy> Walk<'_, D> {
    fn root(&mut self, commit: ObjectId) -> Option<ObjectId> {
        walk_root(self.db, commit)
    }

    fn tree(&mut self, id: Option<ObjectId>) -> Option<Vec<Entry>> {
        match id {
            None => Some(Vec::new()),
            Some(id) => read_tree(self.db, id, self.budget),
        }
    }

    /// Collect the paths under `prefix` where `new` differs from every tree in `others` and that
    /// lie outside the scopes. A folder wholly inside them isn't walked. None: unknown.
    fn diff(
        &mut self,
        prefix: &mut BString,
        new: Option<ObjectId>,
        others: Vec<Option<ObjectId>>,
    ) -> Option<()> {
        if others.contains(&new) {
            return Some(());
        }
        if !prefix.is_empty() && self.spec.allows_all_under(prefix) {
            return Some(());
        }
        let n = self.tree(new)?;
        let os = others
            .iter()
            .map(|o| self.tree(*o))
            .collect::<Option<Vec<_>>>()?;
        let mut names: Vec<&BString> = n
            .iter()
            .map(|e| &e.0)
            .chain(os.iter().flatten().map(|e| &e.0))
            .collect();
        names.sort();
        names.dedup();
        let find = |t: &[Entry], name: &BString| -> E {
            t.iter().find(|e| &e.0 == name).map(|e| (e.1, e.2))
        };
        let sub = |e: E| e.filter(|(m, _)| m.is_tree()).map(|(_, id)| id);
        let leaf = |e: &E| e.is_some_and(|(m, _)| !m.is_tree());
        for name in names {
            let ne = find(&n, name);
            let oe: Vec<E> = os.iter().map(|t| find(t, name)).collect();
            if oe.contains(&ne) {
                continue; // the same as one side: not introduced here
            }
            let at = prefix.len();
            if !prefix.is_empty() {
                prefix.push(b'/');
            }
            prefix.extend_from_slice(name);
            if (leaf(&ne) || oe.iter().any(leaf)) && !self.spec.allows(prefix) {
                if self.out.len() >= CANDIDATES {
                    return None;
                }
                self.out.push(prefix.to_str_lossy().into_owned());
            }
            let (nt, ots): (Option<ObjectId>, Vec<Option<ObjectId>>) =
                (sub(ne), oe.iter().map(|o| sub(*o)).collect());
            if nt.is_some() || ots.iter().any(Option::is_some) {
                self.diff(prefix, nt, ots)?;
            }
            prefix.truncate(at);
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::merge::tests::Repo;
    use crate::protect::Both;

    fn c(r: &Repo, msg: &str) -> ObjectId {
        r.git(&["add", "-A"]);
        r.git(&["commit", "-q", "-m", msg]);
        r.head()
    }
    fn spec(scopes: &[&[&str]]) -> Spec {
        Spec {
            s: scopes
                .iter()
                .map(|s| s.iter().map(|e| (*e).to_owned()).collect())
                .collect(),
            ..Default::default()
        }
    }
    fn run(r: &Repo, s: &Spec, wants: Vec<Want>) -> Vec<RefCheck> {
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        check(
            Both {
                live: &live,
                new: None,
            },
            s,
            wants,
        )
    }
    fn want(name: &str, old: Option<ObjectId>, new: ObjectId, default: Option<ObjectId>) -> Want {
        Want {
            name: name.into(),
            old,
            new,
            default,
        }
    }

    #[test]
    fn scope_matching() {
        let s = spec(&[&["projects/geo/", "AGENTS.md"]]);
        assert!(s.allows(b"projects/geo/plan.md"));
        assert!(s.allows(b"AGENTS.md"));
        assert!(!s.allows(b"AGENTS.md.bak"));
        assert!(!s.allows(b"projects/geography/plan.md"));
        assert!(
            !s.allows(b"projects/geo"),
            "the folder's own name as a file isn't under it"
        );
        assert!(s.allows_all_under(b"projects/geo"));
        assert!(s.allows_all_under(b"projects/geo/sub"));
        assert!(!s.allows_all_under(b"projects"));
        assert!(!s.allows_all_under(b"projects/geography"));
        // Two scopes: inside both.
        let two = spec(&[&["projects/"], &["projects/geo/", "README.md"]]);
        assert!(two.allows(b"projects/geo/a"));
        assert!(
            !two.allows(b"README.md"),
            "README.md is outside the first scope"
        );
        assert!(!two.allows(b"projects/billing/a"));
    }

    #[test]
    fn a_branch_is_checked_on_what_it_introduces_not_on_main_merged_in() {
        let r = Repo::new("pathgrant-merge");
        r.write("projects/geo/plan.md", "geo");
        r.write("projects/billing/plan.md", "billing");
        let base = c(&r, "base");
        // The worker's branch changes its own project.
        r.git(&["checkout", "-q", "-b", "work"]);
        r.write("projects/geo/plan.md", "geo 2");
        let mine = c(&r, "geo");
        // Meanwhile main changes billing, twice; the worker merges main in after the first.
        r.git(&["checkout", "-q", "main"]);
        r.write("projects/billing/plan.md", "billing 2");
        let main1 = c(&r, "billing 2");
        r.git(&["checkout", "-q", "work"]);
        r.git(&["merge", "-q", "--no-edit", "main"]);
        let merged = r.head();
        r.git(&["checkout", "-q", "main"]);
        r.write("projects/billing/plan.md", "billing 3");
        let main2 = c(&r, "billing 3");
        let s = spec(&[&["projects/geo/"]]);
        let got = run(
            &r,
            &s,
            vec![want("refs/heads/work", Some(mine), merged, Some(main2))],
        );
        assert_eq!(
            got[0],
            RefCheck {
                name: "refs/heads/work".into(),
                excused: Some(Excused {
                    base: main1.to_string(),
                    path: "projects/billing/plan.md".into()
                }),
                ..Default::default()
            },
            "main merged in (and main moved on since) is never the worker's"
        );
        // A change of its own outside the scope is.
        r.git(&["checkout", "-q", "work"]);
        r.write("projects/billing/plan.md", "mine now");
        let bad = c(&r, "billing by the worker");
        let got = run(
            &r,
            &s,
            vec![want("refs/heads/work", Some(merged), bad, Some(main2))],
        );
        assert_eq!(got[0].outside, ["projects/billing/plan.md"]);
        assert_eq!(got[0].count, 1);
        // A new branch from base, inside its scope: nothing outside.
        let _ = base;
        let got = run(
            &r,
            &s,
            vec![want("refs/heads/fresh", None, mine, Some(main2))],
        );
        assert!(got[0].outside.is_empty() && !got[0].unknown, "{got:?}");
    }

    #[test]
    fn the_default_branch_is_checked_on_old_to_new_and_deletions_count() {
        let r = Repo::new("pathgrant-default");
        r.write("projects/geo/a", "1");
        r.write("docs/b", "1");
        let old = c(&r, "one");
        r.write("projects/geo/a", "2");
        std::fs::remove_file(r.dir.join("docs/b")).unwrap();
        let new = c(&r, "two");
        let s = spec(&[&["projects/geo/"]]);
        let got = run(&r, &s, vec![want("refs/heads/main", Some(old), new, None)]);
        assert_eq!(
            got[0].outside,
            ["docs/b"],
            "a deletion outside the scope is a change outside it"
        );
        let all = spec(&[&["projects/", "docs/"]]);
        assert!(
            run(
                &r,
                &all,
                vec![want("refs/heads/main", Some(old), new, None)]
            )[0]
            .outside
            .is_empty()
        );
    }

    #[test]
    fn out_of_budget_or_too_many_refs_is_unknown() {
        let r = Repo::new("pathgrant-caps");
        r.write("x/a", "1");
        let old = c(&r, "one");
        r.write("x/a", "2");
        let new = c(&r, "two");
        let s = spec(&[&["y/"]]);
        let live = gix::odb::at(r.dir.join(".git/objects"), gix::hash::Kind::Sha1).unwrap();
        let db = Both {
            live: &live,
            new: None,
        };
        let mut none = 0;
        let mut commits = COMMITS;
        assert_eq!(
            one(
                db,
                &s,
                &want("refs/heads/main", Some(old), new, None),
                &mut none,
                &mut commits
            ),
            None
        );
        let many: Vec<_> = (0..REFS + 1)
            .map(|i| want(&format!("refs/heads/b{i}"), Some(old), new, None))
            .collect();
        let got = run(&r, &s, many);
        assert!(
            got[..REFS]
                .iter()
                .all(|c| !c.unknown && c.outside == ["x/a"])
        );
        assert!(got[REFS].unknown, "past REFS: unknown, refused");
    }

    #[test]
    fn which_refs() {
        let z = "0".repeat(40);
        let a = "1".repeat(40);
        let head = ObjectId::from_hex(a.as_bytes()).unwrap();
        let cmds = vec![
            ("refs/heads/main".to_owned(), a.clone(), a.clone()),
            ("refs/heads/work".to_owned(), z.clone(), a.clone()),
            ("refs/heads/gone".to_owned(), a.clone(), z.clone()),
            ("refs/for/main".to_owned(), z.clone(), a.clone()),
            ("refs/tags/v1".to_owned(), z.clone(), a.clone()),
        ];
        let w = wants(&cmds, Some(("refs/heads/main", head)));
        let names: Vec<_> = w
            .iter()
            .map(|w| (w.name.as_str(), w.default.is_some()))
            .collect();
        assert_eq!(
            names,
            [
                ("refs/heads/main", false),
                ("refs/heads/work", true),
                ("refs/for/main", true),
                ("refs/tags/v1", true)
            ]
        );
    }

    #[test]
    fn entries_not_to_change_are_refused_and_all_else_passes() {
        let parse = |j: &str| Spec::parse(j);
        let s = parse(r#"{"s":[],"n":[".github/workflows/"]}"#).unwrap();
        assert!(parse(r#"{"s":[],"n":[]}"#).is_err() && parse(r#"{"s":[]}"#).is_err());
        assert!(parse(r#"{"s":[],"n":["/x"]}"#).is_err());
        assert!(s.allows(b"src/a") && s.allows(b".github/dependabot.yml"));
        assert!(!s.allows(b".github/workflows/ci.yml"));
        assert!(s.allows_all_under(b"src") && s.allows_all_under(b".github/workflows-old"));
        assert!(!s.allows_all_under(b".github"));
        assert!(!s.allows_all_under(b".github/workflows"));
        assert!(!s.allows_all_under(b".github/workflows/sub"));
        // Beside scopes, both hold.
        let both = parse(r#"{"s":[[".github/"]],"n":[".github/workflows/"]}"#).unwrap();
        assert!(both.allows(b".github/a") && !both.allows(b"src/a"));
        assert!(!both.allows(b".github/workflows/ci.yml"));

        let r = Repo::new("pathgrant-not");
        r.write("src/a", "1");
        r.write(".github/workflows/ci.yml", "1");
        c(&r, "base");
        r.git(&["checkout", "-q", "-b", "work"]);
        r.write("src/a", "2");
        c(&r, "work");
        // main's own change to a workflow, merged in, isn't this writer's.
        r.git(&["checkout", "-q", "main"]);
        r.write(".github/workflows/ci.yml", "2");
        let main = c(&r, "main's");
        r.git(&["checkout", "-q", "work"]);
        r.git(&["merge", "-q", "--no-edit", "main"]);
        let merged = r.head();
        r.write(".github/workflows/new.yml", "mine");
        let bad = c(&r, "mine");
        let got = run(
            &r,
            &s,
            vec![
                want("refs/heads/work", None, merged, Some(main)),
                want("refs/heads/work", Some(merged), bad, Some(main)),
            ],
        );
        assert!(got[0].outside.is_empty() && !got[0].unknown, "{got:?}");
        assert_eq!(got[1].outside, [".github/workflows/new.yml"]);
    }

    #[test]
    fn what_only_the_merge_base_excuses_is_said_with_the_base() {
        let r = Repo::new("pathgrant-excused");
        r.write("docs/a", "1");
        let root = c(&r, "root");
        // One push of two commits: a workflow, then the workflow gone and the docs changed.
        r.write(".github/workflows/ci.yml", "steal");
        let middle = c(&r, "adds a workflow");
        std::fs::remove_file(r.dir.join(".github/workflows/ci.yml")).unwrap();
        r.write("docs/a", "2");
        let tip = c(&r, "takes it out again");
        let s = spec(&[&["docs/"]]);
        let got = run(
            &r,
            &s,
            vec![
                want("refs/heads/main", Some(root), tip, None),
                want("refs/heads/x", None, middle, Some(tip)),
                want("refs/for/main", None, middle, Some(tip)),
                want("refs/heads/y", None, root, Some(tip)),
            ],
        );
        assert!(
            got[0].outside.is_empty() && got[0].excused.is_none(),
            "{got:?}"
        );
        for g in &got[1..3] {
            assert!(g.outside.is_empty() && !g.unknown, "{got:?}");
            assert_eq!(
                g.excused,
                Some(Excused {
                    base: middle.to_string(),
                    path: ".github/workflows/ci.yml".into()
                })
            );
        }
        assert!(
            got[3].excused.is_none(),
            "the same as the tip outside: {got:?}"
        );
    }

    #[test]
    fn a_tag_is_checked_like_a_branch_through_its_tag_object() {
        let r = Repo::new("pathgrant-tags");
        r.write("docs/a", "1");
        r.write(".github/workflows/ci.yml", "1");
        let old = c(&r, "one");
        r.write(".github/workflows/ci.yml", "2");
        let main = c(&r, "two");
        // A commit no branch has, with a workflow of its own.
        r.git(&["checkout", "-q", "--detach", "main"]);
        r.write(".github/workflows/ci.yml", "mine");
        let bad = c(&r, "mine");
        r.git(&["tag", "-a", "-m", "x", "bad"]);
        r.git(&["tag", "-a", "-m", "x", "good", &old.to_string()]);
        let id =
            |name: &str| ObjectId::from_hex(r.git(&["rev-parse", name]).trim().as_bytes()).unwrap();
        let (bad_tag, good_tag) = (id("bad"), id("good"));
        let blob = id("main:docs/a");
        assert_ne!(bad_tag, bad, "an annotated tag is an object of its own");
        let s = spec(&[&["docs/"]]);
        let got = run(
            &r,
            &s,
            vec![
                want("refs/tags/light", None, bad, Some(main)),
                want("refs/tags/bad", None, bad_tag, Some(main)),
                want("refs/tags/good", None, good_tag, Some(main)),
                want("refs/tags/moved", Some(good_tag), bad_tag, Some(main)),
                want("refs/tags/blob", None, blob, Some(main)),
            ],
        );
        for i in [0, 1, 3] {
            assert_eq!(got[i].outside, [".github/workflows/ci.yml"], "{got:?}");
        }
        assert!(
            got[2].outside.is_empty() && !got[2].unknown,
            "a tag on the default branch's history introduces nothing: {got:?}"
        );
        assert!(
            got[4].unknown,
            "a tag of something that isn't a commit: {got:?}"
        );
    }
}
