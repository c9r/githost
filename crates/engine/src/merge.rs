//! Merging a review into its target: `merge` (fast-forward or a merge commit), `squash` (one
//! commit on the target tip), and `rebase` (each non-merge commit of target..head replayed onto
//! the target tip, as a cherry-pick). Pure object work on a `gix::Repository`: the caller decides
//! where the new objects go (memory for a dry run, the cache and then R2 otherwise).

use std::collections::{HashMap, HashSet};

use gix::ObjectId;
use gix::bstr::BString;

use super::Res;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    Merge,
    Squash,
    Rebase,
}

impl Method {
    pub fn parse(s: Option<&str>) -> Res<Method> {
        Ok(match s.unwrap_or("merge") {
            "merge" => Method::Merge,
            "squash" => Method::Squash,
            "rebase" => Method::Rebase,
            m => return Err(format!("unknown merge method {m:?}").into()),
        })
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Method::Merge => "merge",
            Method::Squash => "squash",
            Method::Rebase => "rebase",
        }
    }
}

pub struct Who {
    pub name: String,
    pub email: String,
}

pub struct Opts {
    pub method: Method,
    /// Fast-forward when the target is an ancestor of the head (merge, rebase). Squash never does.
    pub fast_forward: bool,
    pub message: String,
    /// The committer, and the author unless `author` is given (merge, squash).
    pub merger: Who,
    /// Squash only: the author of the squashed commit.
    pub author: Option<Who>,
    /// Commit time, seconds since the epoch (the caller passes now; tests pass a constant).
    pub now: i64,
    /// When false, nothing is committed: trees only, enough to report conflicts.
    pub write: bool,
    /// Squash only: sessions stored for the pull (push option, API), appended as
    /// `Agent-Session` trailers with those of the squashed commits (provenance).
    pub sessions: Vec<String>,
    /// Rebase only: past this, stop replaying with TooManyToRebase (a check's budget: mergeability
    /// answers rebase alone as unavailable, inside the caller's window). None: no limit.
    pub deadline: Option<std::time::Instant>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The head is already in the target.
    UpToDate,
    /// The target moves to the head.
    FastForward(ObjectId),
    /// New commits; `oid` is the new tip (None on a dry run). `commits` is how many were made.
    /// `rewritten`: rebase only, each replayed commit and its new oid (≤ REBASE_LIMIT). A commit
    /// dropped as already applied has no pair, so it can be shorter than the range.
    Created {
        method: Method,
        oid: Option<ObjectId>,
        commits: usize,
        rewritten: Vec<(ObjectId, ObjectId)>,
    },
    /// Unresolved paths, the first MAX_CONFLICT_PATHS in order, and how many there are; for
    /// rebase, the head-side commit whose replay conflicted.
    Conflict {
        paths: Vec<String>,
        total: usize,
        commit: Option<ObjectId>,
    },
}

/// Most conflicting paths an outcome names; `total` counts them all.
pub const MAX_CONFLICT_PATHS: usize = 100;

/// Most commits a rebase replays in one request.
pub const REBASE_LIMIT: usize = 5_000;

/// The merge base walked past compare's caps (code.rs merge_base): the 422 body to answer with.
/// Typed, so mergeability and merge answer it as compare does rather than as a failure.
#[derive(Debug)]
pub struct MergeBaseTooFar(pub serde_json::Value);

impl std::fmt::Display for MergeBaseTooFar {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0["error"].as_str().unwrap_or("Timeout"))
    }
}

impl std::error::Error for MergeBaseTooFar {}

pub fn run(g: &gix::Repository, ours: ObjectId, theirs: ObjectId, o: &Opts) -> Res<Outcome> {
    run_within(g, ours, theirs, o, &|b, h| crate::code::merge_base(g, b, h))
}

/// `run` with the merge-base walk given (tests narrow its caps). The walk is capped, and gix's
/// merge_commits below finds the same base over the same commits, so it is bounded by it too.
pub(crate) fn run_within(
    g: &gix::Repository,
    ours: ObjectId,
    theirs: ObjectId,
    o: &Opts,
    merge_base: &dyn Fn(ObjectId, ObjectId) -> Result<Option<ObjectId>, serde_json::Value>,
) -> Res<Outcome> {
    let mb = merge_base(ours, theirs).map_err(MergeBaseTooFar)?;
    if mb == Some(theirs) {
        return Ok(Outcome::UpToDate);
    }
    let ff = mb == Some(ours);
    if ff && o.fast_forward && o.method != Method::Squash {
        return Ok(Outcome::FastForward(theirs));
    }
    match o.method {
        Method::Merge => {
            let Some(tree) = merged_tree(g, ours, theirs)? else {
                return conflict(g, ours, theirs);
            };
            let oid = commit(
                g,
                o,
                &o.merger,
                tree,
                vec![ours, theirs],
                o.message.clone().into(),
            )?;
            Ok(Outcome::Created {
                method: Method::Merge,
                oid,
                commits: 1,
                rewritten: Vec::new(),
            })
        }
        Method::Squash => {
            let tree = if ff {
                g.find_commit(theirs)?.tree_id()?.detach()
            } else {
                match merged_tree(g, ours, theirs)? {
                    Some(t) => t,
                    None => return conflict(g, ours, theirs),
                }
            };
            let author = o.author.as_ref().unwrap_or(&o.merger);
            let message = if o.write { squash_message(g, ours, theirs, o)? } else { o.message.clone() };
            let oid = commit(g, o, author, tree, vec![ours], message.into())?;
            Ok(Outcome::Created {
                method: Method::Squash,
                oid,
                commits: 1,
                rewritten: Vec::new(),
            })
        }
        Method::Rebase => rebase(g, ours, theirs, o),
    }
}

/// The squash message with one `Agent-Session` trailer per distinct session of the squashed
/// commits (ours..theirs, at most REBASE_LIMIT read) and of the pull (`o.sessions`), ≤20, so the
/// session follows the change through plain git too (session.rs).
fn squash_message(g: &gix::Repository, ours: ObjectId, theirs: ObjectId, o: &Opts) -> Res<String> {
    // The pull's own sessions first, then the commits' in walk order; deduplicated and capped
    // by append_trailers (≤20, then Agent-Session-Truncated).
    let mut all = o.sessions.iter().filter_map(|s| crate::session::validate(s).ok()).collect::<Vec<_>>();
    let mut read = 0;
    let mut truncated = false;
    for info in g.rev_walk([theirs]).with_hidden([ours]).all()? {
        let info = info?;
        read += 1;
        if read > REBASE_LIMIT {
            truncated = true;
            break;
        }
        all.extend(crate::session::trailers(g.find_commit(info.id)?.decode()?.message).0);
    }
    Ok(crate::session::append_trailers(&o.message, &all, truncated))
}

/// The tree of merging `theirs` into `ours` (written to the object store), or None on conflict.
fn merged_tree(g: &gix::Repository, ours: ObjectId, theirs: ObjectId) -> Res<Option<ObjectId>> {
    let opts: gix::merge::commit::Options = g.tree_merge_options()?.into();
    let mut out = g.merge_commits(
        ours,
        theirs,
        labels(),
        opts.with_allow_missing_merge_base(true),
    )?;
    if out.tree_merge.has_unresolved_conflicts(how()) {
        return Ok(None);
    }
    Ok(Some(out.tree_merge.tree.write()?.detach()))
}

fn conflict(g: &gix::Repository, ours: ObjectId, theirs: ObjectId) -> Res<Outcome> {
    let opts: gix::merge::commit::Options = g.tree_merge_options()?.into();
    let out = g.merge_commits(
        ours,
        theirs,
        labels(),
        opts.with_allow_missing_merge_base(true),
    )?;
    let (paths, total) = paths(&out.tree_merge);
    Ok(Outcome::Conflict {
        paths,
        total,
        commit: None,
    })
}

fn labels() -> gix::merge::blob::builtin_driver::text::Labels<'static> {
    gix::merge::blob::builtin_driver::text::Labels {
        ancestor: Some("base".into()),
        current: Some("target".into()),
        other: Some("review".into()),
    }
}

fn how() -> gix::merge::tree::TreatAsUnresolved {
    gix::merge::tree::TreatAsUnresolved::git()
}

/// The unresolved paths, sorted: the first MAX_CONFLICT_PATHS, and how many.
fn paths(t: &gix::merge::tree::Outcome<'_>) -> (Vec<String>, usize) {
    let mut p: Vec<String> = t
        .conflicts
        .iter()
        .filter(|c| c.is_unresolved(how()))
        .map(|c| c.ours.location().to_string())
        .collect();
    p.sort();
    p.dedup();
    let total = p.len();
    p.truncate(MAX_CONFLICT_PATHS);
    (p, total)
}

fn signature(w: &Who, now: i64) -> gix::actor::Signature {
    gix::actor::Signature {
        name: w.name.as_str().into(),
        email: w.email.as_str().into(),
        time: gix::date::Time::new(now, 0),
    }
}

/// Write a commit unless this is a dry run. The committer is always the merger.
fn commit(
    g: &gix::Repository,
    o: &Opts,
    author: &Who,
    tree: ObjectId,
    parents: Vec<ObjectId>,
    message: BString,
) -> Res<Option<ObjectId>> {
    let author = signature(author, o.now);
    commit_with(g, o, author, tree, parents, message, None)
}

fn commit_with(
    g: &gix::Repository,
    o: &Opts,
    author: gix::actor::Signature,
    tree: ObjectId,
    parents: Vec<ObjectId>,
    message: BString,
    encoding: Option<BString>,
) -> Res<Option<ObjectId>> {
    if !o.write {
        return Ok(None);
    }
    let c = gix::objs::Commit {
        tree,
        parents: parents.into(),
        author,
        committer: signature(&o.merger, o.now),
        encoding,
        message,
        // No signatures or other headers: the commit is new, whatever the original carried.
        extra_headers: Vec::new(),
    };
    Ok(Some(g.write_object(&c)?.detach()))
}

/// A rebase past REBASE_LIMIT, or past its check's deadline (Opts `deadline`). Typed, so
/// mergeability can report the rebase alone as unavailable (merge and squash don't replay commits,
/// so neither says anything about them).
#[derive(Debug)]
pub enum TooManyToRebase {
    Commits,
    Slow,
}

impl std::fmt::Display for TooManyToRebase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TooManyToRebase::Commits => write!(f, "more than {REBASE_LIMIT} commits to rebase"),
            TooManyToRebase::Slow => write!(f, "too many changes to check a rebase in time; merge or squash instead, or rebase the branch and push it"),
        }
    }
}

impl std::error::Error for TooManyToRebase {}

/// Commits of ours..theirs, parents before children, merges left out.
fn to_replay(g: &gix::Repository, ours: ObjectId, theirs: ObjectId) -> Res<Vec<ObjectId>> {
    let mut parents: HashMap<ObjectId, Vec<ObjectId>> = HashMap::new();
    for info in g.rev_walk([theirs]).with_hidden([ours]).all()? {
        let info = info?;
        parents.insert(info.id, info.parent_ids.iter().copied().collect());
        if parents.len() > REBASE_LIMIT {
            return Err(Box::new(TooManyToRebase::Commits));
        }
    }
    // Iterative post-order DFS from the head: every commit after all its (in-range) parents.
    let mut order = Vec::with_capacity(parents.len());
    let mut done: HashSet<ObjectId> = HashSet::new();
    let mut stack = vec![(theirs, false)];
    while let Some((id, expanded)) = stack.pop() {
        if done.contains(&id) || !parents.contains_key(&id) {
            continue;
        }
        if expanded {
            done.insert(id);
            order.push(id);
            continue;
        }
        stack.push((id, true));
        for p in parents[&id].iter().rev() {
            if !done.contains(p) {
                stack.push((*p, false));
            }
        }
    }
    Ok(order
        .into_iter()
        .filter(|id| parents[id].len() <= 1)
        .collect())
}

/// Whether finding renames could change a rebase step's merge (`ours`: the moving tip's tree,
/// `theirs`: the replayed commit's, both from `base`), as git's merge-ort asks before it looks for
/// them: only a path one side deleted that the other side changed. A rename elsewhere comes out the
/// same as a deletion and an addition. Read from the commit's own changes, a few paths, with lookups
/// in the other trees. Without it, every step searched the whole of the target's moves since the
/// branch began for renames: the program's 88-commit design branch, 5,006 commits behind main, took
/// 25 s to check against 0.2 s (2026-12-17, program#401).
fn renames_matter(g: &gix::Repository, base: ObjectId, ours: ObjectId, theirs: ObjectId) -> Res<bool> {
    use gix::bstr::ByteSlice;
    use gix::object::tree::diff::ChangeDetached as C;
    let (base, ours, theirs) = (g.find_tree(base)?, g.find_tree(ours)?, g.find_tree(theirs)?);
    let entry = |t: &gix::Tree<'_>, p: &gix::bstr::BStr| -> Res<Option<(gix::object::tree::EntryMode, ObjectId)>> {
        Ok(t.lookup_entry_by_path(std::path::Path::new(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(p.as_bytes())))?.map(|e| (e.mode(), e.object_id())))
    };
    for c in g.diff_tree_to_tree(Some(&base), Some(&theirs), gix::diff::Options::default().with_rewrites(None))? {
        if c.entry_mode().is_tree() {
            continue;
        }
        let (path, deleted, added) = match &c {
            C::Deletion { location, .. } => (location.as_ref(), true, false),
            C::Addition { location, .. } => (location.as_ref(), false, true),
            C::Modification { location, .. } | C::Rewrite { location, .. } => (location.as_ref(), false, false),
        };
        let was = entry(&base, path)?;
        let now = entry(&ours, path)?;
        // Ours deleted (or moved away) a path the commit changes: the change may belong where it went.
        if was.is_some() && now.is_none() {
            return Ok(true);
        }
        // The commit deleted (or moved away) a path ours changed: ours's change may follow it.
        if deleted && now != was {
            return Ok(true);
        }
        // Directory renames (gix-merge's DirectoryRenames, on as git's `Conflict`: a directory gone
        // from one side, the other adding inside it, relocated and reported). The commit adds under
        // a directory ours removed; or it deletes from a directory ours changed anything under (it
        // may be moving the directory, and ours's addition would follow). Both only ever say yes.
        for dir in ancestors(path) {
            let was = entry(&base, dir)?.filter(|(m, _)| m.is_tree());
            if was.is_none() {
                continue;
            }
            let on_ours = entry(&ours, dir)?;
            if (added && on_ours.is_none()) || (deleted && on_ours != was) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// The directories `path` is in, nearest first: "a/b/c" → "a/b", "a".
fn ancestors(path: &gix::bstr::BStr) -> impl Iterator<Item = &gix::bstr::BStr> {
    use gix::bstr::ByteSlice;
    std::iter::successors(Some(path), |p| p.rfind_byte(b'/').map(|i| p[..i].as_bstr())).skip(1)
}

/// Cherry-pick each commit onto the moving tip: merge_trees(base = the commit's parent tree,
/// ours = the tip's tree, theirs = the commit's tree). A commit whose change is already in the
/// target (the tree doesn't move) is dropped, as `git rebase` does.
fn rebase(g: &gix::Repository, ours: ObjectId, theirs: ObjectId, o: &Opts) -> Res<Outcome> {
    let empty = ObjectId::empty_tree(g.object_hash());
    let mut tip = ours;
    let mut tip_tree = g.find_commit(ours)?.tree_id()?.detach();
    let mut made = 0;
    let mut rewritten = Vec::new();
    for id in to_replay(g, ours, theirs)? {
        if o.deadline.is_some_and(|d| std::time::Instant::now() > d) {
            return Err(Box::new(TooManyToRebase::Slow));
        }
        let c = g.find_commit(id)?;
        let d = c.decode()?;
        let tree = d.tree();
        let base = match d.parents().next() {
            Some(p) => g.find_commit(p)?.tree_id()?.detach(),
            None => empty,
        };
        let new_tree = if base == tip_tree {
            tree
        } else {
            let opts = g.tree_merge_options()?;
            let opts = if renames_matter(g, base, tip_tree, tree)? { opts } else { opts.with_rewrites(None) };
            let mut out = g.merge_trees(base, tip_tree, tree, labels(), opts)?;
            if out.has_unresolved_conflicts(how()) {
                let (paths, total) = paths(&out);
                return Ok(Outcome::Conflict {
                    paths,
                    total,
                    commit: Some(id),
                });
            }
            out.tree.write()?.detach()
        };
        if new_tree == tip_tree && base != tree {
            continue;
        }
        let author: gix::actor::Signature = d.author()?.into();
        if let Some(n) = commit_with(
            g,
            o,
            author,
            new_tree,
            vec![tip],
            d.message.into(),
            d.encoding.map(Into::into),
        )? {
            tip = n;
            rewritten.push((id, n));
        }
        tip_tree = new_tree;
        made += 1;
    }
    Ok(Outcome::Created {
        method: Method::Rebase,
        oid: o.write.then_some(tip),
        commits: made,
        rewritten,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    pub(crate) struct Repo {
        pub(crate) dir: PathBuf,
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    impl Repo {
        pub(crate) fn new(name: &str) -> Repo {
            let dir =
                std::env::temp_dir().join(format!("githost-merge-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let r = Repo { dir };
            r.git(&["init", "-q", "-b", "main"]);
            r
        }
        pub(crate) fn git(&self, args: &[&str]) -> String {
            let out = Command::new("git")
                .args(args)
                .current_dir(&self.dir)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_AUTHOR_NAME", "alice")
                .env("GIT_AUTHOR_EMAIL", "alice@example")
                .env("GIT_COMMITTER_NAME", "alice")
                .env("GIT_COMMITTER_EMAIL", "alice@example")
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        }
        pub(crate) fn write(&self, path: &str, content: &str) {
            let p: &Path = &self.dir.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, content).unwrap();
        }
        pub(crate) fn commit(&self, path: &str, content: &str, msg: &str) -> ObjectId {
            self.write(path, content);
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", msg]);
            self.head()
        }
        pub(crate) fn head(&self) -> ObjectId {
            ObjectId::from_hex(self.git(&["rev-parse", "HEAD"]).as_bytes()).unwrap()
        }
        pub(crate) fn open(&self) -> gix::Repository {
            gix::open_opts(&self.dir, gix::open::Options::isolated()).unwrap()
        }
        pub(crate) fn show(&self, rev: &str) -> String {
            self.git(&["show", "-s", "--format=%an|%cn|%P|%s", rev])
        }
        pub(crate) fn file(&self, rev: ObjectId, path: &str) -> String {
            self.git(&["show", &format!("{rev}:{path}")])
        }
    }

    fn opts(method: Method) -> Opts {
        Opts {
            method,
            fast_forward: true,
            message: "Squashed\n".into(),
            merger: Who {
                name: "bob".into(),
                email: "bob@githost".into(),
            },
            author: None,
            now: 1_700_000_000,
            write: true,
            sessions: Vec::new(),
            deadline: None,
        }
    }

    /// main: a.txt "1\n2\n3\n4\n5\n" then line 1 changed; topic (from the first commit): two
    /// commits changing line 5 then adding b.txt. Returns (repo, main tip, topic tip).
    fn diverged(name: &str) -> (Repo, ObjectId, ObjectId) {
        let r = Repo::new(name);
        r.commit("a.txt", "1\n2\n3\n4\n5\n", "base");
        r.git(&["checkout", "-q", "-b", "topic"]);
        r.commit("a.txt", "1\n2\n3\n4\nFIVE\n", "five");
        let topic = r.commit("b.txt", "b\n", "add b");
        r.git(&["checkout", "-q", "main"]);
        let main = r.commit("a.txt", "ONE\n2\n3\n4\n5\n", "one");
        (r, main, topic)
    }

    fn conflicting(name: &str) -> (Repo, ObjectId, ObjectId) {
        let r = Repo::new(name);
        r.commit("a.txt", "1\n2\n3\n", "base");
        r.git(&["checkout", "-q", "-b", "topic"]);
        r.commit("b.txt", "b\n", "add b");
        let topic = r.commit("a.txt", "1\nTOPIC\n3\n", "topic edits 2");
        r.git(&["checkout", "-q", "main"]);
        let main = r.commit("a.txt", "1\nMAIN\n3\n", "main edits 2");
        (r, main, topic)
    }

    #[test]
    fn a_conflict_names_its_first_paths_and_counts_them_all() {
        let n = MAX_CONFLICT_PATHS + 5;
        let name = |i: usize| format!("f{i:03}.txt");
        let r = Repo::new("many-conflicts");
        for i in 1..n {
            r.write(&name(i), "1\n2\n3\n");
        }
        r.commit(&name(0), "1\n2\n3\n", "base");
        r.git(&["checkout", "-q", "-b", "topic"]);
        for i in 1..n {
            r.write(&name(i), "1\nTOPIC\n3\n");
        }
        let topic = r.commit(&name(0), "1\nTOPIC\n3\n", "topic");
        r.git(&["checkout", "-q", "main"]);
        for i in 1..n {
            r.write(&name(i), "1\nMAIN\n3\n");
        }
        let main = r.commit(&name(0), "1\nMAIN\n3\n", "main");
        let g = r.open();
        for m in [Method::Merge, Method::Rebase] {
            match run(&g, main, topic, &opts(m)).unwrap() {
                Outcome::Conflict { paths, total, .. } => {
                    assert_eq!(total, n, "{m:?}");
                    assert_eq!(paths, (0..MAX_CONFLICT_PATHS).map(name).collect::<Vec<_>>(), "{m:?}");
                }
                o => panic!("{m:?}: expected a conflict, got {o:?}"),
            }
        }
    }

    fn created(o: Outcome) -> (ObjectId, usize) {
        match o {
            Outcome::Created {
                oid: Some(oid),
                commits,
                ..
            } => (oid, commits),
            o => panic!("expected new commits, got {o:?}"),
        }
    }

    #[test]
    fn merge_fast_forwards_or_makes_a_merge_commit() {
        let (r, main, topic) = diverged("merge");
        let g = r.open();
        assert_eq!(
            run(&g, main, main, &opts(Method::Merge)).unwrap(),
            Outcome::UpToDate
        );
        let base = ObjectId::from_hex(r.git(&["rev-parse", "main~1"]).as_bytes()).unwrap();
        assert_eq!(
            run(&g, base, topic, &opts(Method::Merge)).unwrap(),
            Outcome::FastForward(topic)
        );
        let (m, n) = created(run(&g, main, topic, &opts(Method::Merge)).unwrap());
        assert_eq!(n, 1);
        assert_eq!(
            r.show(&m.to_string()),
            format!("bob|bob|{main} {topic}|Squashed")
        );
        assert_eq!(r.file(m, "a.txt"), "ONE\n2\n3\n4\nFIVE");
        // fastForward: false forces a merge commit even when the target is an ancestor.
        let mut o = opts(Method::Merge);
        o.fast_forward = false;
        let (m, _) = created(run(&g, base, topic, &o).unwrap());
        assert_eq!(
            r.show(&m.to_string()).split('|').nth(2).unwrap(),
            format!("{base} {topic}")
        );
    }

    #[test]
    fn squash_makes_one_commit_on_the_target() {
        let (r, main, topic) = diverged("squash");
        let g = r.open();
        let mut o = opts(Method::Squash);
        o.author = Some(Who {
            name: "carol".into(),
            email: "carol@githost".into(),
        });
        let (s, _) = created(run(&g, main, topic, &o).unwrap());
        assert_eq!(r.show(&s.to_string()), format!("carol|bob|{main}|Squashed"));
        assert_eq!(r.file(s, "a.txt"), "ONE\n2\n3\n4\nFIVE");
        assert_eq!(r.file(s, "b.txt"), "b");
        // Even when a fast-forward is possible, squash makes one new commit with the head's tree.
        let base = ObjectId::from_hex(r.git(&["rev-parse", "main~1"]).as_bytes()).unwrap();
        let (s, _) = created(run(&g, base, topic, &opts(Method::Squash)).unwrap());
        assert_eq!(r.show(&s.to_string()), format!("bob|bob|{base}|Squashed"));
        assert_eq!(
            r.git(&["rev-parse", &format!("{s}^{{tree}}")]),
            r.git(&["rev-parse", "topic^{tree}"])
        );
    }

    #[test]
    fn rebase_follows_a_rename_only_where_the_commit_changes_what_moved() {
        let r = Repo::new("rebase-renames");
        let body: String = (0..40).map(|i| format!("line {i}\n")).collect();
        r.write("moved.txt", &body);
        r.write("other.txt", &body.replace("line", "row"));
        let base = r.commit("keep.txt", "k\n", "base");
        r.git(&["checkout", "-q", "-b", "topic"]);
        let topic = r.commit("moved.txt", &format!("{body}topic\n"), "topic edits moved.txt");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["mv", "moved.txt", "renamed.txt"]);
        r.git(&["mv", "other.txt", "elsewhere.txt"]);
        let main = r.commit("keep.txt", "k2\n", "main renames both");
        let g = r.open();
        let tree = |c: ObjectId| g.find_commit(c).unwrap().tree_id().unwrap().detach();
        // A step merged with rename search on or off: (conflicted, tree).
        let step = |base: ObjectId, ours: ObjectId, theirs: ObjectId, renames: bool| {
            let opts = g.tree_merge_options().unwrap();
            let opts = if renames { opts } else { opts.with_rewrites(None) };
            let mut out = g.merge_trees(tree(base), tree(ours), tree(theirs), labels(), opts).unwrap();
            (out.has_unresolved_conflicts(how()), out.tree.write().unwrap().detach())
        };
        // Sound: where the check says renames can't matter, leaving them out merges the same.
        let sound = |base: ObjectId, ours: ObjectId, theirs: ObjectId| {
            let matters = renames_matter(&g, tree(base), tree(ours), tree(theirs)).unwrap();
            assert!(matters || step(base, ours, theirs, false) == step(base, ours, theirs, true), "{base} {ours} {theirs}");
            matters
        };
        // The commit edits what main moved: renames matter, and the edit follows the file.
        assert!(sound(base, main, topic));
        let (t, _) = created(run(&g, main, topic, &opts(Method::Rebase)).unwrap());
        assert_eq!(r.file(t, "renamed.txt"), format!("{body}topic"));
        assert!(r.git(&["ls-tree", "--name-only", &t.to_string()]).lines().all(|p| p != "moved.txt"));
        // A commit touching neither moved file: no search for renames, and the same tree as with one.
        r.git(&["checkout", "-q", "-b", "aside", &base.to_string()]);
        let aside = r.commit("new.txt", "n\n", "aside adds a file");
        assert!(!sound(base, main, aside));
        let (t, _) = created(run(&g, main, aside, &opts(Method::Rebase)).unwrap());
        assert_eq!(r.file(t, "new.txt"), "n");
        assert_eq!(r.file(t, "renamed.txt"), body.trim_end());
        // Main moved a whole directory; a commit adding inside the old one: a directory rename,
        // which git and gix merge as a conflict, so renames matter (and the check finds it).
        r.git(&["checkout", "-q", "-b", "dirs", &base.to_string()]);
        r.write("dir/one.txt", &body);
        let with_dir = r.commit("dir/two.txt", &body.replace("line", "item"), "add dir");
        r.git(&["checkout", "-q", "-b", "dir-moved"]);
        r.git(&["mv", "dir", "folder"]);
        r.git(&["commit", "-q", "-m", "move dir"]);
        let moved = r.head();
        r.git(&["checkout", "-q", "-b", "dir-add", &with_dir.to_string()]);
        let adds = r.commit("dir/three.txt", "3\n", "add inside dir");
        assert!(sound(with_dir, moved, adds));
        assert_ne!(step(with_dir, moved, adds, false), step(with_dir, moved, adds, true));
        assert!(matches!(run(&g, moved, adds, &opts(Method::Rebase)).unwrap(), Outcome::Conflict { .. }));
        // And the other way: the commit moves the directory, main added inside it.
        r.git(&["checkout", "-q", "-b", "dir-main-adds", &with_dir.to_string()]);
        let main_adds = r.commit("dir/four.txt", "4\n", "main adds inside dir");
        assert!(sound(with_dir, main_adds, moved));
        assert_ne!(step(with_dir, main_adds, moved, false), step(with_dir, main_adds, moved, true));
        // The commit deletes what main changed: renames matter (it may have moved it).
        r.git(&["checkout", "-q", "-b", "gone", &base.to_string()]);
        r.git(&["rm", "-q", "keep.txt"]);
        r.git(&["commit", "-q", "-m", "drop keep"]);
        let gone = r.head();
        assert!(sound(base, main, gone));
    }

    #[test]
    fn a_rebase_past_its_deadline_stops_and_says_so() {
        let (r, main, topic) = diverged("rebase-deadline");
        let g = r.open();
        let o = Opts { deadline: Some(std::time::Instant::now()), ..opts(Method::Rebase) };
        let e = run(&g, main, topic, &o).unwrap_err();
        assert!(matches!(e.downcast_ref::<TooManyToRebase>(), Some(TooManyToRebase::Slow)), "{e}");
        // Merge never replays, so a deadline says nothing to it.
        assert!(run(&g, main, topic, &Opts { deadline: Some(std::time::Instant::now()), ..opts(Method::Merge) }).is_ok());
    }

    #[test]
    fn rebase_replays_each_commit_keeping_authors() {
        let (r, main, topic) = diverged("rebase");
        let g = r.open();
        let (t, n) = created(run(&g, main, topic, &opts(Method::Rebase)).unwrap());
        assert_eq!(n, 2);
        assert_eq!(
            r.show(&t.to_string())
                .split('|')
                .map(str::to_owned)
                .collect::<Vec<_>>()[..2],
            ["alice", "bob"]
        );
        assert_eq!(
            r.git(&["log", "--format=%s", &format!("{main}..{t}")]),
            "add b\nfive"
        );
        assert_eq!(r.git(&["rev-parse", &format!("{t}~2")]), main.to_string());
        assert_eq!(r.file(t, "a.txt"), "ONE\n2\n3\n4\nFIVE");
        let first = r.git(&["rev-parse", &format!("{t}~1")]);
        assert_eq!(
            r.git(&["show", &format!("{first}:a.txt")]),
            "ONE\n2\n3\n4\nFIVE"
        );
        // Target an ancestor of the head: fast-forward.
        let base = ObjectId::from_hex(r.git(&["rev-parse", "main~1"]).as_bytes()).unwrap();
        assert_eq!(
            run(&g, base, topic, &opts(Method::Rebase)).unwrap(),
            Outcome::FastForward(topic)
        );
    }

    #[test]
    fn rebase_skips_merges_and_already_applied_changes() {
        let (r, _, _) = diverged("rebase-skip");
        // On topic: merge main in (a merge commit), add c, and also make main's later change
        // (d.txt), which the rebase must drop as already applied.
        r.git(&["checkout", "-q", "topic"]);
        r.git(&["merge", "-q", "--no-edit", "main"]);
        r.commit("c.txt", "c\n", "add c");
        let topic = r.commit("d.txt", "d\n", "add d (topic)");
        r.git(&["checkout", "-q", "main"]);
        let main = r.commit("d.txt", "d\n", "add d (main)");
        let g = r.open();
        let (t, n) = created(run(&g, main, topic, &opts(Method::Rebase)).unwrap());
        assert_eq!(n, 3);
        assert_eq!(
            r.git(&["log", "--format=%s", &format!("{main}..{t}")]),
            "add c\nadd b\nfive"
        );
        assert_eq!(
            r.git(&["rev-list", "--merges", &format!("{main}..{t}")]),
            ""
        );
        assert_eq!(
            r.git(&["ls-tree", "--name-only", &t.to_string()]),
            "a.txt\nb.txt\nc.txt\nd.txt"
        );
    }

    #[test]
    fn conflicts_are_reported_for_every_method_and_dry_runs_write_nothing() {
        let (r, main, topic) = conflicting("conflict");
        let g = r.open();
        for m in [Method::Merge, Method::Squash] {
            assert_eq!(
                run(&g, main, topic, &opts(m)).unwrap(),
                Outcome::Conflict {
                    paths: vec!["a.txt".into()],
                    total: 1,
                    commit: None
                },
                "{m:?}"
            );
        }
        assert_eq!(
            run(&g, main, topic, &opts(Method::Rebase)).unwrap(),
            Outcome::Conflict {
                paths: vec!["a.txt".into()],
                total: 1,
                commit: Some(topic)
            }
        );
        // Dry runs: same answers, nothing written.
        let (r, main, topic) = diverged("dry");
        let before = r.git(&["count-objects"]);
        let g = r.open().with_object_memory();
        for m in [Method::Merge, Method::Squash, Method::Rebase] {
            let mut o = opts(m);
            o.write = false;
            assert_eq!(
                run(&g, main, topic, &o).unwrap(),
                Outcome::Created {
                    method: m,
                    oid: None,
                    commits: if m == Method::Rebase { 2 } else { 1 },
                    rewritten: Vec::new(),
                }
            );
        }
        assert_eq!(r.git(&["count-objects"]), before);
    }

    #[test]
    fn squash_appends_the_sessions_of_the_squashed_commits_and_the_pull() {
        let r = Repo::new("squash-sessions");
        r.commit("a.txt", "1\n", "base");
        r.git(&["checkout", "-q", "-b", "topic"]);
        r.commit("b.txt", "b\n", "b\n\nAgent-Session: https://agents.example/s/1");
        let topic = r.commit("c.txt", "c\n", "c\n\nAgent-Session: https://agents.example/s/2\nAgent-Session: ftp://bad");
        r.git(&["checkout", "-q", "main"]);
        let main = r.commit("a.txt", "2\n", "main");
        let g = r.open();
        let mut o = opts(Method::Squash);
        o.sessions = vec!["https://agents.example/s/0".into(), "https://agents.example/s/1".into()];
        let (oid, _) = created(run(&g, main, topic, &o).unwrap());
        let msg = g.find_commit(oid).unwrap().message_raw().unwrap().to_string();
        assert_eq!(
            msg,
            "Squashed\n\nAgent-Session: https://agents.example/s/0\nAgent-Session: https://agents.example/s/1\nAgent-Session: https://agents.example/s/2\n"
        );
    }

    /// Past the merge base's caps the merge answers MergeBaseTooFar (compare's 422 body), for
    /// every method, rather than walking all of history.
    #[test]
    fn merge_base_past_its_caps_is_a_clear_answer() {
        let r = Repo::new("mb-cap");
        r.commit("a.txt", "base\n", "base");
        r.git(&["checkout", "-q", "-b", "side"]);
        for i in 0..12 {
            r.commit("s.txt", &format!("{i}\n"), "side");
        }
        let theirs = r.head();
        r.git(&["checkout", "-q", "main"]);
        for i in 0..12 {
            r.commit("m.txt", &format!("{i}\n"), "main");
        }
        let ours = r.head();
        let g = r.open();
        let long = std::time::Duration::from_secs(60);
        for method in [Method::Merge, Method::Squash, Method::Rebase] {
            let e = run_within(&g, ours, theirs, &opts(method), &|b, h| {
                crate::code::merge_base_capped(&g, b, h, long, 10)
            })
            .unwrap_err();
            let far = e.downcast::<MergeBaseTooFar>().expect("MergeBaseTooFar");
            assert_eq!(far.0["cap"], "commits", "{}", far.0);
        }
        // Within the caps, the same merge answers as before.
        let ok = run_within(&g, ours, theirs, &opts(Method::Merge), &|b, h| {
            crate::code::merge_base_capped(&g, b, h, long, 1000)
        })
        .unwrap();
        assert!(matches!(ok, Outcome::Created { .. }));
    }

    #[test]
    fn rebase_reports_each_rewritten_commit() {
        let (r, main, topic) = diverged("rebase-rewritten");
        let g = r.open();
        let five = g.find_commit(topic).unwrap().parent_ids().next().unwrap().detach();
        match run(&g, main, topic, &opts(Method::Rebase)).unwrap() {
            Outcome::Created { oid: Some(tip), rewritten, .. } => {
                assert_eq!(rewritten.len(), 2);
                assert_eq!((rewritten[0].0, rewritten[1].0), (five, topic));
                assert_eq!(rewritten[1].1, tip);
            }
            o => panic!("{o:?}"),
        }
    }
}
