//! Keeping an ended session's work: whatever it hadn't pushed, on one branch,
//! `ended/<agent>/<time>`, in each of its repositories on this githost.
//!
//! **Nothing the agent controls runs** (handover E32). The agent wrote this folder's `.git/config`,
//! hooks and attributes, so the runner never runs git here. It reads with gix, which runs no hooks,
//! no filter drivers and no fsmonitor, and nothing on the paths used below starts a process. It
//! walks the worktree itself without following symlinks, writes the objects as an undeltified pack
//! and pushes them over smart HTTP with the agent's own session token. The agent's config is read
//! only for remote URLs, and the runner pushes only to URLs on its own githost, so a planted URL
//! can't get the token sent anywhere else. Object stores that reach outside the folder
//! (alternates, a `.git` file or symlink, `commondir`) are refused, so one agent can't push
//! another's objects as its own.
//!
//! What lands: a single commit whose tree is the worktree as it was (tracked files, plus untracked
//! files that aren't ignored). Its first parent is HEAD and its further parents are the tips of
//! every other local branch that githost doesn't have, so one branch holds everything. When the
//! worktree is clean and only one tip is unpushed, the branch points at that tip itself.
//!
//! When githost refuses the push (too big, a write fault, githost away), the same pack goes into a
//! git bundle in the agent's folder, [`KEPT_DIR`], saved with it and named in the answer and the
//! next session's first words. A clone whose history githost no longer has (a rewritten remote)
//! has nothing githost holds to build on, so that bundle holds all of it; its size says so.

use githost_commit::{Obj, encode_tree, pack};
use gix::ObjectId;
use gix::objs::Kind;
use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

pub type Res<T> = Result<T, String>;

fn e(x: impl std::fmt::Display) -> String {
    x.to_string()
}

/// Caps on what one ended worktree may add, so a folder full of build output can't fill memory.
#[derive(Clone, Copy)]
pub struct Limits {
    pub file_bytes: u64,
    pub total_bytes: u64,
    pub files: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            file_bytes: 50 << 20,
            total_bytes: 512 << 20,
            files: 200_000,
        }
    }
}

/// Who, where and why, for one ended session.
pub struct Ctx<'a> {
    /// githost's base URL, e.g. `http://127.0.0.1:7800`.
    pub host: &'a str,
    pub login: &'a str,
    /// The agent's commit identity, as githost gives it.
    pub name: &'a str,
    pub email: &'a str,
    /// The session token the agent's pushes use.
    pub token: &'a str,
    /// The branch, without `refs/heads/`: `ended/<login>/<yyyymmddThhmmssZ>`.
    pub branch: &'a str,
    /// One line for the commit message: which session, and why it ended.
    pub why: &'a str,
    /// Seconds since the epoch, for the commit.
    pub now: i64,
    pub limits: Limits,
}

/// What happened to one repository.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Kept {
    /// The repository folder, relative to the agent's folder.
    pub repo: String,
    /// The githost URL it was pushed to, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// `kept` (pushed), `nothing` (all pushed, worktree clean), `skipped` (not pushed: see `note`),
    /// or `failed`.
    pub result: &'static str,
    #[serde(rename = "ref", skip_serializing_if = "Option::is_none")]
    pub ref_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    /// When githost refused the push: the bundle in the agent's folder (relative to it) holding
    /// just what wasn't pushed, and its size, so the work is found in one place.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_bytes: Option<u64>,
}

/// Where in an agent's folder an end keeps, as git bundles, what githost wouldn't take.
pub const KEPT_DIR: &str = ".githost-kept";

/// Room a bundle leaves free on the disk, so writing it never fills the disk the session's
/// memory is saved from.
const BUNDLE_HEADROOM: u64 = 256 << 20;

/// The pack that couldn't be pushed, as a git bundle (v2) in [`KEPT_DIR`]: `prereqs` are the
/// commits githost has that it builds on, and `refname` names `target`. `git fetch <bundle>
/// <refname>` in the clone (or any clone of the same repository) takes it back. Written beside and
/// renamed, so a bundle that's there is whole. Ok: its path relative to the folder, and its size.
fn write_bundle(
    workdir: &Path,
    name: &str,
    prereqs: &[ObjectId],
    target: ObjectId,
    refname: &str,
    pack: &[u8],
) -> Res<(String, u64)> {
    let mut head = String::from("# v2 git bundle\n");
    for p in prereqs {
        head += &format!("-{p}\n");
    }
    head += &format!("{target} {refname}\n\n");
    let bytes = (head.len() + pack.len()) as u64;
    let dir = workdir.join(KEPT_DIR);
    let free = crate::disk::free(workdir);
    if free != u64::MAX && free < bytes.saturating_add(BUNDLE_HEADROOM) {
        return Err(format!(
            "no room for a bundle of it ({} needed, {} free)",
            crate::disk::human(bytes),
            crate::disk::human(free)
        ));
    }
    std::fs::create_dir_all(&dir).map_err(e)?;
    let file = dir.join(format!("{name}.bundle"));
    let part = dir.join(format!("{name}.bundle.part"));
    let wrote = (|| {
        use std::io::Write;
        let mut f = std::fs::File::create(&part)?;
        f.write_all(head.as_bytes())?;
        f.write_all(pack)?;
        f.sync_all()?;
        std::fs::rename(&part, &file)
    })();
    if let Err(x) = wrote {
        let _ = std::fs::remove_file(&part);
        return Err(format!("its bundle couldn't be written: {x}"));
    }
    Ok((format!("{KEPT_DIR}/{name}.bundle"), bytes))
}

/// A file name from free text: letters, digits, `-` and `_`, the rest as `-`.
fn file_name(s: &str) -> String {
    let n: String = s
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    n.trim_matches('-').to_string()
}

/// Every git repository in an agent's folder: the folder itself or directories up to three deep
/// holding a `.git`, without following symlinks and without looking inside a repository.
pub fn find_repos(workdir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    fn walk(d: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        if std::fs::symlink_metadata(d.join(".git")).is_ok() {
            out.push(d.to_path_buf());
            return;
        }
        if depth == 0 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(d) else { return };
        let mut dirs: Vec<PathBuf> = rd
            .filter_map(|x| x.ok())
            .filter(|x| x.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .filter(|x| x.file_name() != "node_modules" && x.file_name() != "target")
            // A clone coming back from the saved memory, not whole yet.
            .filter(|x| {
                !x.file_name()
                    .to_string_lossy()
                    .ends_with(crate::memory::RESTORING)
            })
            .map(|x| x.path())
            .collect();
        dirs.sort();
        for c in dirs {
            walk(&c, depth - 1, out);
        }
    }
    walk(workdir, 3, &mut out);
    // Linked worktrees are found from the repository they share: an agent makes them beside its
    // clone or inside it (where the walk doesn't look). Each names its own folder in
    // `.git/worktrees/<name>/gitdir`; those outside the agent's folder are left alone.
    let root = workdir
        .canonicalize()
        .unwrap_or_else(|_| workdir.to_path_buf());
    let mut linked = Vec::new();
    for r in &out {
        let Ok(rd) = std::fs::read_dir(r.join(".git").join("worktrees")) else {
            continue;
        };
        for w in rd.flatten() {
            let Ok(text) = std::fs::read_to_string(w.path().join("gitdir")) else {
                continue;
            };
            let Some(dir) = Path::new(text.trim()).parent() else {
                continue;
            };
            if let Ok(dir) = dir.canonicalize()
                && dir.starts_with(&root)
                && std::fs::symlink_metadata(dir.join(".git")).is_ok_and(|m| m.is_file())
            {
                let dir = workdir.join(dir.strip_prefix(&root).unwrap_or(&dir));
                if !out.contains(&dir) && !linked.contains(&dir) {
                    linked.push(dir);
                }
            }
        }
    }
    out.extend(linked);
    out.sort();
    out
}

/// Keep one repository's unpushed work. Never panics on a hostile folder: every refusal is a
/// `skipped` with a note.
pub fn keep(workdir: &Path, repo_dir: &Path, ctx: &Ctx, http: &ureq::Agent) -> Kept {
    let rel = repo_dir
        .strip_prefix(workdir)
        .unwrap_or(repo_dir)
        .to_string_lossy()
        .into_owned();
    let rel = if rel.is_empty() { ".".to_string() } else { rel };
    let mut k = Kept {
        repo: rel,
        url: None,
        result: "skipped",
        ref_name: None,
        sha: None,
        notes: Vec::new(),
        bundle: None,
        bundle_bytes: None,
    };
    match keep_inner(workdir, repo_dir, ctx, http, &mut k) {
        Ok(()) => {}
        Err(m) => {
            if k.result != "skipped" {
                k.result = "failed";
            }
            k.notes.push(m);
        }
    }
    k
}

/// Where a `.git` file points (`gitdir: <path>`, as a linked worktree's or a submodule's does),
/// resolved against the folder it's in.
fn gitdir_of(dot_git: &Path) -> Res<PathBuf> {
    let text = std::fs::read_to_string(dot_git).map_err(e)?;
    let to = text
        .strip_prefix("gitdir:")
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .ok_or(".git is a file that doesn't say `gitdir:`; not read")?;
    let to = Path::new(to);
    Ok(if to.is_absolute() {
        to.to_path_buf()
    } else {
        dot_git.parent().unwrap_or(Path::new(".")).join(to)
    })
}

/// Whether the folder is a linked worktree (or a submodule): its `.git` a file pointing elsewhere.
fn linked(repo_dir: &Path) -> bool {
    std::fs::symlink_metadata(repo_dir.join(".git")).is_ok_and(|m| m.is_file())
}

/// Refuse object stores that reach outside the agent's folder. A linked worktree's `.git` is a file
/// naming its git folder, whose `commondir` names the repository it shares objects and refs with:
/// all of them must be in the agent's folder too.
fn contained(workdir: &Path, repo_dir: &Path) -> Res<PathBuf> {
    let root = workdir.canonicalize().map_err(e)?;
    let dot_git = repo_dir.join(".git");
    let md = std::fs::symlink_metadata(&dot_git).map_err(e)?;
    let inside = |p: &Path, what: &str| -> Res<PathBuf> {
        let c = p.canonicalize().map_err(e)?;
        if c.starts_with(&root) {
            Ok(c)
        } else {
            Err(format!(
                "{what} resolves outside the agent's folder; not read"
            ))
        }
    };
    let (git, common) = if md.is_dir() {
        if std::fs::symlink_metadata(dot_git.join("commondir")).is_ok() {
            return Err(
                ".git/commondir exists: its objects could come from outside the agent's folder; not read"
                    .into(),
            );
        }
        (dot_git.clone(), dot_git.clone())
    } else if md.is_file() {
        let git = inside(&gitdir_of(&dot_git)?, "the git folder its .git names")?;
        let common = match std::fs::read_to_string(git.join("commondir")) {
            Ok(c) => inside(&git.join(c.trim()), "its commondir")?,
            Err(_) => git.clone(),
        };
        (git, common)
    } else {
        return Err(".git is a symlink; not read".into());
    };
    for f in ["objects/info/alternates", "objects/info/http-alternates"] {
        if std::fs::symlink_metadata(common.join(f)).is_ok() {
            return Err(format!(
                ".git/{f} exists: its objects could come from outside the agent's folder; not read"
            ));
        }
    }
    for (p, d) in [
        (common.join("objects"), "objects"),
        (common.join("refs"), "refs"),
        (git.clone(), "."),
    ] {
        inside(&p, &format!(".git/{d}"))?;
    }
    // Nor anything in them: a link at one ref or one folder of objects reaches out as well.
    let mut dirs = vec![common, git.clone()];
    while let Some(d) = dirs.pop() {
        for x in std::fs::read_dir(&d).map_err(e)?.flatten() {
            let t = x.file_type().map_err(e)?;
            if t.is_symlink() {
                inside(&x.path(), &x.path().display().to_string())?;
            } else if t.is_dir() {
                dirs.push(x.path());
            }
        }
    }
    Ok(git)
}

/// `scheme://host[:port]` of a URL, for comparing with githost's own.
fn origin_of(url: &gix::Url) -> Option<String> {
    let scheme = url.scheme.as_str();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = url.host()?;
    Some(match url.port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    })
}

fn githost_url(repo: &gix::Repository, host: &str) -> Option<String> {
    let host = host.trim_end_matches('/');
    let mut names: Vec<String> = repo.remote_names().iter().map(|n| n.to_string()).collect();
    names.sort_by_key(|n| (n != "origin", n.clone()));
    for n in names {
        let Ok(r) = repo.find_remote(n.as_str()) else {
            continue;
        };
        for dir in [gix::remote::Direction::Push, gix::remote::Direction::Fetch] {
            if let Some(u) = r.url(dir)
                && origin_of(u).as_deref() == Some(host)
            {
                let path = u.path.to_string();
                return Some(format!(
                    "{host}{}",
                    if path.starts_with('/') {
                        path
                    } else {
                        format!("/{path}")
                    }
                ));
            }
        }
    }
    None
}

fn keep_inner(
    workdir: &Path,
    repo_dir: &Path,
    ctx: &Ctx,
    http: &ureq::Agent,
    k: &mut Kept,
) -> Res<()> {
    contained(workdir, repo_dir)?;
    let repo = gix::open_opts(repo_dir, gix::open::Options::isolated())
        .map_err(|x| format!("not readable as a git repository: {x}"))?;
    let Some(url) = githost_url(&repo, ctx.host) else {
        return Err(format!("no remote on {}; left on disk", ctx.host));
    };
    k.url = Some(url.clone());
    k.result = "failed";

    let advertised = match advertise(http, &url, ctx) {
        Ok(a) => a,
        // Not this agent's to write (read only in its grant, or not at all): its work stays on
        // disk, and a person can save it by hand. githost's refusal is the authority.
        Err((Some(403 | 404), why)) => {
            k.result = "skipped";
            return Err(format!(
                "githost won't take a push to {url} from this agent ({why}): its work there is left on disk, for a person to save"
            ));
        }
        Err((_, why)) => return Err(format!("githost refused reading {url}'s refs: {why}")),
    };
    let haves: Vec<ObjectId> = advertised
        .iter()
        .map(|(_, o)| *o)
        .filter(|o| repo.has_object(*o))
        .collect();
    let hidden = commits_from(&repo, &haves);

    // Tips: HEAD first, then every local branch.
    let head = repo.head_id().ok().map(|i| i.detach());
    let head_name = repo
        .head_name()
        .ok()
        .flatten()
        .map(|n| n.shorten().to_string());
    let mut tips: Vec<(String, ObjectId)> = Vec::new();
    if let Some(h) = head {
        tips.push((
            head_name
                .clone()
                .unwrap_or_else(|| "HEAD (detached)".into()),
            h,
        ));
    }
    if let Ok(refs) = repo.references()
        && let Ok(iter) = refs.local_branches()
    {
        for mut r in iter.flatten() {
            let name = r.name().shorten().to_string();
            if let Ok(id) = r.peel_to_id() {
                let id = id.detach();
                if !tips.iter().any(|(_, t)| *t == id) {
                    tips.push((name, id));
                }
            }
        }
    }
    // The folder's branch behind githost's (work pushed another way, through githost's tools,
    // never fetched): the snapshot is the folder as it was, and says so.
    if let (Some(b), Some(h)) = (&head_name, head)
        && let Some((_, rid)) = advertised
            .iter()
            .find(|(n, _)| *n == format!("refs/heads/{b}"))
        && *rid != h
        && !(repo.has_object(*rid) && commits_from(&repo, &[h]).contains(rid))
    {
        k.notes.push(format!(
            "githost's {b} is at {rid}, which this folder's clone doesn't have: commits pushed another way aren't in this snapshot"
        ));
    }
    let unpushed: Vec<(String, ObjectId)> = tips
        .iter()
        .filter(|(_, t)| !hidden.contains(t))
        .cloned()
        .collect();

    // Objects githost certainly has, to leave out of the pack: the trees of pushed commits we touch.
    let mut known: HashSet<ObjectId> = HashSet::new();
    let mut objects: Vec<Obj> = Vec::new();
    let mut queued: HashSet<ObjectId> = HashSet::new();

    // And the commits githost has that what's sent builds on: a bundle's prerequisites.
    let mut prereqs: Vec<ObjectId> = Vec::new();
    let new_commits = commits_between(&repo, unpushed.iter().map(|(_, t)| *t), &hidden, k);
    for c in &new_commits {
        for p in parents(&repo, c) {
            if hidden.contains(&p)
                && let Some(t) = tree_of(&repo, &p)
            {
                mark_known(&repo, t, &mut known);
                if !prereqs.contains(&p) {
                    prereqs.push(p);
                }
            }
        }
    }
    if let Some(h) = head
        && hidden.contains(&h)
        && let Some(t) = tree_of(&repo, &h)
    {
        mark_known(&repo, t, &mut known);
        if !prereqs.contains(&h) {
            prereqs.push(h);
        }
    }
    for c in &new_commits {
        add_object(&repo, *c, &known, &mut queued, &mut objects)?;
        if let Some(t) = tree_of(&repo, c) {
            add_tree(&repo, t, &known, &mut queued, &mut objects)?;
        }
    }

    // The worktree as it was.
    // The runner's own folder in the agent's (session_env's XDG folders) is never the agent's work,
    // though it often sits in the clone: git ignores it through the session's global config,
    // which this isolated read doesn't see.
    let runners = workdir
        .join(RUNNERS_OWN)
        .strip_prefix(repo_dir)
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    let snap = snapshot(
        &repo,
        repo_dir,
        runners.as_deref(),
        ctx.limits,
        &mut k.notes,
    )?;
    let mut snap_objs = Vec::new();
    let snap_tree = build_tree(&snap, "", &mut snap_objs)?;
    let head_tree = head.and_then(|h| tree_of(&repo, &h));
    let dirty = Some(snap_tree) != head_tree;

    let target = if !dirty && unpushed.len() == 1 {
        unpushed[0].1
    } else if !dirty && unpushed.is_empty() {
        k.result = "nothing";
        k.notes
            .push("everything was pushed and the worktree was clean".into());
        return Ok(());
    } else {
        for o in snap_objs {
            if !known.contains(&o.id) && queued.insert(o.id) {
                objects.push(o);
            }
        }
        let mut parent_ids: Vec<ObjectId> = head.into_iter().collect();
        for (_, t) in &unpushed {
            if !parent_ids.contains(t) {
                parent_ids.push(*t);
            }
        }
        let mut msg = format!(
            "Ended work of {}, kept by the runner\n\n{}\n\n",
            ctx.login, ctx.why
        );
        msg += &format!(
            "HEAD: {}{}\n",
            head_name.as_deref().unwrap_or("(none)"),
            head.map(|h| format!(" {h}")).unwrap_or_default()
        );
        msg += &format!(
            "Uncommitted changes: {}\n",
            if dirty {
                "yes, in this commit's tree"
            } else {
                "none"
            }
        );
        for (n, t) in &unpushed {
            msg += &format!("Unpushed: {n} {t}\n");
        }
        for n in &k.notes {
            msg += &format!("Note: {n}\n");
        }
        let mut data = format!("tree {snap_tree}\n");
        for p in &parent_ids {
            data += &format!("parent {p}\n");
        }
        let who = format!("{} <{}> {} +0000", ctx.name, ctx.email, ctx.now);
        data += &format!(
            "author {who}\ncommitter githostd <githostd@localhost> {} +0000\n\n{msg}",
            ctx.now
        );
        let id = hash(Kind::Commit, data.as_bytes())?;
        objects.push(Obj {
            kind: Kind::Commit,
            data: data.into_bytes(),
            id,
        });
        id
    };

    // A linked worktree shares its repository's remote, and so would its ended branch: it gets
    // one of its own, named for its folder.
    let branch = if linked(repo_dir) {
        let name: String = repo_dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        format!("{}-{}", ctx.branch, name.trim_matches('-'))
    } else {
        ctx.branch.to_string()
    };
    let refname = format!("refs/heads/{branch}");
    let (p, _) = pack(&objects)?;
    // Refused (too big for githost, a write fault, githost away): the same commits go into a
    // bundle in the folder, which is saved with it, so they're in one file someone can fetch from.
    if let Err(why) = push(http, &url, ctx, &refname, target, &p) {
        let name = file_name(&format!(
            "{}-{}",
            branch.rsplit('/').next().unwrap_or(&branch),
            k.repo
        ));
        k.ref_name = Some(branch);
        k.sha = Some(target.to_string());
        return Err(
            match write_bundle(workdir, &name, &prereqs, target, &refname, &p) {
                Ok((path, bytes)) => {
                    k.notes.push(format!(
                        "kept instead in {path} ({}): `git fetch {path} {refname}` in this clone takes it back",
                        crate::disk::human(bytes)
                    ));
                    k.bundle = Some(path);
                    k.bundle_bytes = Some(bytes);
                    why
                }
                Err(b) => format!(
                    "{why}; not kept: {b}. The work is still in {} in the agent's folder, as its memory last saved it",
                    k.repo
                ),
            },
        );
    }
    k.result = "kept";
    k.ref_name = Some(branch);
    k.sha = Some(target.to_string());
    Ok(())
}

fn hash(kind: Kind, data: &[u8]) -> Res<ObjectId> {
    gix::objs::compute_hash(gix::hash::Kind::Sha1, kind, data).map_err(e)
}

fn basic(ctx: &Ctx) -> String {
    format!(
        "Basic {}",
        b64(format!("{}:{}", ctx.login, ctx.token).as_bytes())
    )
}

pub fn b64(b: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                s.push(T[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                s.push('=');
            }
        }
    }
    s
}

/// Split a pkt-line stream into its data lines (flushes dropped).
fn pkt_lines(mut b: &[u8]) -> Res<Vec<Vec<u8>>> {
    let mut out = Vec::new();
    while b.len() >= 4 {
        let n = usize::from_str_radix(std::str::from_utf8(&b[..4]).map_err(e)?, 16).map_err(e)?;
        if n < 4 {
            b = &b[4..];
            continue;
        }
        if b.len() < n {
            return Err("truncated pkt-line".into());
        }
        out.push(b[4..n].to_vec());
        b = &b[n..];
    }
    Ok(out)
}

/// githost's refs for the repository: (name, id), as receive-pack advertises them.
/// What githost answered, or why not: a refusal keeps its status and the first line of its reason
/// ("stopped", "not in the grant"), which a bare status hides.
type Response = ureq::http::Response<ureq::Body>;
/// A refusal: githost's status when it answered one, and why.
type Refused = (Option<u16>, String);
fn answered(r: Result<Response, ureq::Error>) -> Result<Response, Refused> {
    let mut r = match r {
        Ok(r) => r,
        Err(ureq::Error::StatusCode(s)) => return Err((Some(s), format!("http status {s}"))),
        Err(x) => return Err((None, x.to_string())),
    };
    let status = r.status().as_u16();
    if status < 400 {
        return Ok(r);
    }
    let body = r.body_mut().read_to_string().unwrap_or_default();
    let why: String = body
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .chars()
        .take(200)
        .collect();
    Err((
        Some(status),
        if why.is_empty() {
            format!("http status {status}")
        } else {
            format!("http status {status}: {why}")
        },
    ))
}

fn advertise(http: &ureq::Agent, url: &str, ctx: &Ctx) -> Result<Vec<(String, ObjectId)>, Refused> {
    let u = format!("{url}/info/refs?service=git-receive-pack");
    let mut r = answered(http.get(&u).header("Authorization", basic(ctx)).call())?;
    let mut body = Vec::new();
    r.body_mut()
        .as_reader()
        .read_to_end(&mut body)
        .map_err(|x| (None, x.to_string()))?;
    let mut out = Vec::new();
    for l in pkt_lines(&body).map_err(|x| (None, x))? {
        if l.starts_with(b"#") || l.len() < 40 {
            continue;
        }
        if let Ok(id) = ObjectId::from_hex(&l[..40])
            && !id.is_null()
        {
            let rest = String::from_utf8_lossy(&l[40..]);
            let name = rest
                .trim_start()
                .split(['\0', '\n', ' '])
                .next()
                .unwrap_or("")
                .to_string();
            out.push((name, id));
        }
    }
    Ok(out)
}

fn push(
    http: &ureq::Agent,
    url: &str,
    ctx: &Ctx,
    refname: &str,
    new: ObjectId,
    pack: &[u8],
) -> Res<()> {
    let zero = "0".repeat(40);
    let mut body = githost_wire::pkt(
        format!("{zero} {new} {refname}\0report-status agent=githostd/0.1\n").as_bytes(),
    );
    body.extend_from_slice(b"0000");
    body.extend_from_slice(pack);
    let mut r = answered(
        http.post(format!("{url}/git-receive-pack"))
            .header("Authorization", basic(ctx))
            .header("Content-Type", "application/x-git-receive-pack-request")
            .send(&body[..]),
    )
    .map_err(|(_, why)| format!("githost refused the push to {url}: {why}"))?;
    let mut out = Vec::new();
    r.body_mut().as_reader().read_to_end(&mut out).map_err(e)?;
    let lines = pkt_lines(&out)?;
    let text: Vec<String> = lines
        .iter()
        .map(|l| String::from_utf8_lossy(l).trim_end().to_string())
        .collect();
    if text.iter().any(|l| l == "unpack ok") && text.iter().any(|l| l == &format!("ok {refname}")) {
        Ok(())
    } else {
        Err(format!(
            "githost didn't take the push to {url}: {}",
            text.join("; ")
        ))
    }
}

fn parents(repo: &gix::Repository, c: &ObjectId) -> Vec<ObjectId> {
    match repo.find_object(*c) {
        Ok(o) if o.kind == Kind::Commit => {
            gix::objs::CommitRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1)
                .parent_ids()
                .collect()
        }
        _ => Vec::new(),
    }
}

fn tree_of(repo: &gix::Repository, c: &ObjectId) -> Option<ObjectId> {
    let o = repo.find_object(*c).ok()?;
    if o.kind != Kind::Commit {
        return None;
    }
    gix::objs::CommitRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1)
        .tree_id()
        .ok()
}

/// Every commit reachable from `from` that exists locally.
fn commits_from(repo: &gix::Repository, from: &[ObjectId]) -> HashSet<ObjectId> {
    let mut seen = HashSet::new();
    let mut stack: Vec<ObjectId> = from.to_vec();
    while let Some(c) = stack.pop() {
        if !seen.insert(c) {
            continue;
        }
        stack.extend(parents(repo, &c));
    }
    seen
}

/// Commits reachable from `tips` but not from `hidden`, newest first; a missing parent (a shallow
/// clone) ends the walk there with a note.
fn commits_between(
    repo: &gix::Repository,
    tips: impl Iterator<Item = ObjectId>,
    hidden: &HashSet<ObjectId>,
    k: &mut Kept,
) -> Vec<ObjectId> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut stack: Vec<ObjectId> = tips.collect();
    while let Some(c) = stack.pop() {
        if hidden.contains(&c) || !seen.insert(c) {
            continue;
        }
        if !repo.has_object(c) {
            k.notes.push(format!(
                "commit {c} is missing locally (a shallow clone?); the push may be refused"
            ));
            continue;
        }
        out.push(c);
        stack.extend(parents(repo, &c));
    }
    out
}

fn mark_known(repo: &gix::Repository, tree: ObjectId, known: &mut HashSet<ObjectId>) {
    let mut stack = vec![tree];
    while let Some(t) = stack.pop() {
        if !known.insert(t) {
            continue;
        }
        let Ok(o) = repo.find_object(t) else { continue };
        for en in gix::objs::TreeRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1).flatten() {
            if en.mode.is_tree() {
                stack.push(en.oid.to_owned());
            } else if !en.mode.is_commit() {
                known.insert(en.oid.to_owned());
            }
        }
    }
}

fn add_object(
    repo: &gix::Repository,
    id: ObjectId,
    known: &HashSet<ObjectId>,
    queued: &mut HashSet<ObjectId>,
    out: &mut Vec<Obj>,
) -> Res<bool> {
    if known.contains(&id) || !queued.insert(id) {
        return Ok(false);
    }
    let o = repo
        .find_object(id)
        .map_err(|x| format!("object {id}: {x}"))?;
    out.push(Obj {
        kind: o.kind,
        data: o.data.clone(),
        id,
    });
    Ok(true)
}

fn add_tree(
    repo: &gix::Repository,
    tree: ObjectId,
    known: &HashSet<ObjectId>,
    queued: &mut HashSet<ObjectId>,
    out: &mut Vec<Obj>,
) -> Res<()> {
    let mut stack = vec![tree];
    while let Some(t) = stack.pop() {
        if !add_object(repo, t, known, queued, out)? {
            continue;
        }
        let o = repo.find_object(t).map_err(e)?;
        for en in gix::objs::TreeRefIter::from_bytes(&o.data, gix::hash::Kind::Sha1).flatten() {
            let id = en.oid.to_owned();
            if en.mode.is_tree() {
                stack.push(id);
            } else if !en.mode.is_commit() {
                add_object(repo, id, known, queued, out)?;
            }
        }
    }
    Ok(())
}

/// A worktree file as git would record it: (mode, object id), with its data kept for the pack.
struct Snap {
    files: BTreeMap<String, (u32, ObjectId)>,
    data: BTreeMap<ObjectId, Vec<u8>>,
}

/// Read the worktree: tracked paths from the index, plus untracked paths that aren't ignored.
/// Symlinks are recorded as links, never followed; nested repositories are left out.
/// The runner's folder inside each agent's folder: see session_env.
pub const RUNNERS_OWN: &str = ".xdg";

fn snapshot(
    repo: &gix::Repository,
    root: &Path,
    runners: Option<&str>,
    lim: Limits,
    notes: &mut Vec<String>,
) -> Res<Snap> {
    let index = repo.index_or_empty().map_err(e)?;
    let mut snap = Snap {
        files: BTreeMap::new(),
        data: BTreeMap::new(),
    };
    let mut total: u64 = 0;
    let mut tracked: HashSet<String> = HashSet::new();
    let mut gitlinks: BTreeMap<String, ObjectId> = BTreeMap::new();
    for en in index.entries() {
        let p = en.path(&index).to_string();
        if en.mode == gix::index::entry::Mode::COMMIT {
            gitlinks.insert(p.clone(), en.id);
        }
        tracked.insert(p);
    }
    let mut excludes = repo
        .excludes(
            &index,
            None,
            gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped,
        )
        .map_err(e)?;
    let mut skipped_big = 0usize;
    let mut skipped_cap = 0usize;
    let mut nested = Vec::new();

    let mut read_file = |rel: &str, snap: &mut Snap, total: &mut u64| -> Res<()> {
        let path = root.join(rel);
        let Ok(md) = std::fs::symlink_metadata(&path) else {
            return Ok(());
        };
        let (mode, data) = if md.file_type().is_symlink() {
            let t = std::fs::read_link(&path).map_err(e)?;
            (0o120000, t.as_os_str().as_encoded_bytes().to_vec())
        } else if md.is_file() {
            if md.len() > lim.file_bytes {
                skipped_big += 1;
                return Ok(());
            }
            if *total + md.len() > lim.total_bytes || snap.files.len() >= lim.files {
                skipped_cap += 1;
                return Ok(());
            }
            use std::os::unix::fs::PermissionsExt;
            let mode = if md.permissions().mode() & 0o111 != 0 {
                0o100755
            } else {
                0o100644
            };
            // Not through a link put there since it was looked at.
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&path)
                .map_err(e)?;
            let mut data = Vec::new();
            f.read_to_end(&mut data).map_err(e)?;
            (mode, data)
        } else {
            return Ok(());
        };
        *total += data.len() as u64;
        let id = hash(Kind::Blob, &data)?;
        snap.files.insert(rel.to_string(), (mode, id));
        snap.data.insert(id, data);
        Ok(())
    };

    // Tracked paths, as they are now (deleted ones drop out).
    let mut tracked_sorted: Vec<&String> = tracked.iter().collect();
    tracked_sorted.sort();
    for rel in tracked_sorted {
        if let Some(id) = gitlinks.get(rel) {
            if root.join(rel).is_dir() {
                snap.files.insert(rel.clone(), (0o160000, *id));
            }
            continue;
        }
        read_file(rel, &mut snap, &mut total)?;
    }

    // Untracked paths that aren't ignored.
    let mut stack: Vec<String> = vec![String::new()];
    while let Some(dir) = stack.pop() {
        let abs = if dir.is_empty() {
            root.to_path_buf()
        } else {
            root.join(&dir)
        };
        let Ok(rd) = std::fs::read_dir(&abs) else {
            continue;
        };
        let mut names: Vec<_> = rd.filter_map(|x| x.ok()).collect();
        names.sort_by_key(|x| x.file_name());
        for ent in names {
            let name = ent.file_name().to_string_lossy().into_owned();
            if name == ".git" {
                continue;
            }
            let rel = if dir.is_empty() {
                name.clone()
            } else {
                format!("{dir}/{name}")
            };
            let Ok(ft) = ent.file_type() else { continue };
            if ft.is_dir() {
                if gitlinks.contains_key(&rel) || runners == Some(rel.as_str()) {
                    continue;
                }
                let excluded = excludes
                    .at_entry(rel.as_str(), Some(gix::index::entry::Mode::DIR))
                    .map(|p| p.is_excluded())
                    .unwrap_or(false);
                if excluded {
                    continue;
                }
                if std::fs::symlink_metadata(ent.path().join(".git")).is_ok() {
                    nested.push(rel);
                    continue;
                }
                stack.push(rel);
            } else if !tracked.contains(&rel) {
                let excluded = excludes
                    .at_entry(rel.as_str(), None)
                    .map(|p| p.is_excluded())
                    .unwrap_or(false);
                if !excluded {
                    read_file(&rel, &mut snap, &mut total)?;
                }
            }
        }
    }
    if skipped_big > 0 {
        notes.push(format!(
            "{skipped_big} file(s) over {} MiB left out",
            lim.file_bytes >> 20
        ));
    }
    if skipped_cap > 0 {
        notes.push(format!(
            "{skipped_cap} file(s) left out past the {} MiB / {} file cap",
            lim.total_bytes >> 20,
            lim.files
        ));
    }
    if !nested.is_empty() {
        notes.push(format!(
            "nested repositories left out (kept on their own): {}",
            nested.join(", ")
        ));
    }
    Ok(snap)
}

/// Build the tree for directory `prefix` (`""` for the root) from the snapshot, pushing the new
/// trees and blobs onto `out`.
fn build_tree(snap: &Snap, prefix: &str, out: &mut Vec<Obj>) -> Res<ObjectId> {
    let mut entries: Vec<(String, u32, ObjectId)> = Vec::new();
    let mut subdirs: Vec<String> = Vec::new();
    let start = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    for (path, (mode, id)) in snap.files.range(start.clone()..) {
        let Some(rest) = path.strip_prefix(&start) else {
            break;
        };
        match rest.split_once('/') {
            Some((d, _)) => {
                if subdirs.last().map(|s| s.as_str()) != Some(d) {
                    subdirs.push(d.to_string());
                }
            }
            None => {
                entries.push((rest.to_string(), *mode, *id));
                if let Some(data) = snap.data.get(id) {
                    out.push(Obj {
                        kind: Kind::Blob,
                        data: data.clone(),
                        id: *id,
                    });
                }
            }
        }
    }
    subdirs.dedup();
    for d in subdirs {
        let sub = if prefix.is_empty() {
            d.clone()
        } else {
            format!("{prefix}/{d}")
        };
        let id = build_tree(snap, &sub, out)?;
        entries.push((d, 0o040000, id));
    }
    let data = encode_tree(entries.iter().map(|(n, m, i)| (n.as_str(), *m, *i)))?;
    let id = hash(Kind::Tree, &data)?;
    out.push(Obj {
        kind: Kind::Tree,
        data,
        id,
    });
    Ok(id)
}
