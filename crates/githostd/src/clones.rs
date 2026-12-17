//! Clones in an agent's memory that keep only what githost lacks.
//!
//! Off in githostd (runner.rs `remember`): a clone is kept whole, because fetching one back from
//! githost waits on githost building a pack for it, which took up to 14 minutes for githost/program,
//! while the saved folder comes back in a minute or two. What's here still wakes the clones saved
//! this way before, and is ready for when githost serves every whole fetch from stored packs.
//!
//! A clone of a repository on githost is mostly history githost already holds: githost's own `.git`
//! is over 300 MB against under 60 MB of working tree, and the memory (memory.rs) would send it out
//! at the first save and bring it back at every wake. So for such a clone the memory keeps
//! everything but `.git/objects`: the working tree as it is (untracked, ignored and uncommitted work
//! included), the refs, the index, the config. In place of the objects it keeps one pack
//! ([`UNPUSHED`]): every object any ref reaches (local branches, tags, the stash) that origin's
//! remote-tracking refs don't, and what the index holds.
//!
//! At a wake the clone comes back without objects, and [`wake`] puts them back once a session can
//! fetch: origin's history into a repository of its own beside the clone (the clone's refs name
//! objects it doesn't have yet, which a fetch into it would refuse), then the unpushed pack. The
//! agent's refs, remote-tracking ones included, stay exactly as it left them. Until a clone is whole
//! again its saved pack is kept as it was.
//!
//! Lost at a wake: objects nothing references, and commits only a reflog holds. git's own gc drops
//! both anyway.

use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;

/// In `.git`: the objects origin lacks, as a pack.
pub const UNPUSHED: &str = "githost-unpushed.pack";
/// In `.git`: the hash of the list of objects in [`UNPUSHED`], so an unchanged list isn't packed
/// again; and, being saved, what marks a clone kept this way.
pub const LISTED: &str = "githost-unpushed.list";
/// In `.git`: the clone's own refs a wake took off, each with the commit it was at, because their
/// history reached commits origin no longer has.
pub const LOST: &str = "githost-lost-refs";
/// In `.git`: a clone a wake couldn't make whole, and why. It's left a repository git can read, with
/// what was fetched and [`UNPUSHED`] in it, kept whole by saves (what the agent commits there is in
/// its objects), and the next wake tries again.
pub const AGAIN: &str = "githost-wake-again";
/// In `.git`, during a wake: where origin's history is fetched.
const WAKING: &str = "githost-waking";
/// In `.git`: the remote-tracking refs a wake that couldn't finish took off, each with the commit it
/// was at, because the clone doesn't have that commit's history. Every later fetch would otherwise
/// fail on them ("bad object refs/remotes/origin/..."); origin is the truth for them.
pub const DROPPED: &str = "githost-dropped-refs";

/// Whether the folder `repo` is a clone that never finished: git clone was cut off before it wrote
/// a ref or checked anything out. Its `HEAD` still names `refs/heads/.invalid` (what clone writes
/// first), it has no refs, and nothing but `.git` is in the folder, so nothing of anyone's is in it.
pub fn unfinished(repo: &Path) -> bool {
    let g = repo.join(".git");
    if !g.is_dir()
        || !fs::read_to_string(g.join("HEAD")).is_ok_and(|h| h.trim() == "ref: refs/heads/.invalid")
    {
        return false;
    }
    let only_git = fs::read_dir(repo)
        .map(|d| d.flatten().all(|e| e.file_name() == ".git"))
        .unwrap_or(false);
    fn any_file(d: &Path) -> bool {
        fs::read_dir(d).is_ok_and(|l| {
            l.flatten().any(|e| {
                let p = e.path();
                if p.is_dir() { any_file(&p) } else { true }
            })
        })
    }
    let packed = fs::read_to_string(g.join("packed-refs")).unwrap_or_default();
    only_git
        && !any_file(&g.join("refs"))
        && packed
            .lines()
            .all(|l| l.trim().is_empty() || l.starts_with('#'))
}

/// What githostd's own git takes over from an agent's clone's config, which the agent wrote: a
/// hook, an fsmonitor, a submodule, a transport that runs a command (`ext::`, ssh) or an automatic
/// gc would otherwise run a program here, outside any sandbox. A session under Remote Control can't
/// change an existing clone's config or hooks (Claude Code's sandbox keeps them read-only), but in
/// one command it could put a clone of its own making in one's place. Settings given on git's
/// command line win over every file. Credential helpers are set the same way by the callers, and
/// the transports by [`PROTOCOLS`].
pub const UNTRUSTED: &[&str] = &[
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.sshCommand=false",
    "-c",
    "submodule.recurse=false",
    "-c",
    "fetch.recurseSubmodules=false",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
];

/// The transports githostd's git may use in an agent's clone, whatever its config says
/// (`GIT_ALLOW_PROTOCOL` wins over every `protocol.*` setting): githost's own. Not `ext::`, which
/// runs a command, nor ssh or a local path, which run the `uploadpack` the config names. A
/// caller's `env` may say otherwise (tests reaching a local origin).
pub const PROTOCOLS: (&str, &str) = ("GIT_ALLOW_PROTOCOL", "https:http");

/// git, quietly, in `git_dir`, with `env` added. Its output, or what it said on failing.
fn git(
    git_dir: &Path,
    args: &[&str],
    env: &[(String, String)],
    input: Option<&[u8]>,
) -> Res<Vec<u8>> {
    let mut c = Command::new("git");
    c.args(UNTRUSTED)
        .arg("--git-dir")
        .arg(git_dir)
        .args(args)
        .env(PROTOCOLS.0, PROTOCOLS.1)
        .envs(env.iter().map(|(k, v)| (k, v)))
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| format!("git: {e}"))?;
    let writer = input.map(|b| {
        let b = b.to_vec();
        let mut stdin = child.stdin.take();
        std::thread::spawn(move || {
            if let Some(s) = stdin.as_mut() {
                let _ = s.write_all(&b);
            }
        })
    });
    let out = child.wait_with_output().map_err(|e| format!("git: {e}"))?;
    if let Some(w) = writer {
        let _ = w.join();
    }
    if !out.status.success() {
        return Err(format!(
            "git {}: {}",
            args.first().copied().unwrap_or(""),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(out.stdout)
}

/// How long a wake gives one clone's fetch before it's stopped and the clone left readable but not
/// whole, to be tried again. A fetch githost streams from its stored packs takes seconds, but one it
/// has to build in its engine took about 145 s for githost/githost unloaded, and several times that
/// when many agents wake together. A session waits for its clones, but a clone that runs out of time
/// stops nothing, so the bound only trades that wait against the clone coming back whole.
pub const FETCH_LIMIT: Duration = Duration::from_secs(600);
/// How long a wake first waits before asking githost again when it says to; doubled each time, so
/// a dozen agents woken at once don't each set githost building packs for the same repository
/// every few seconds.
const AGAIN_IN: Duration = Duration::from_secs(5);

/// git, like [`git`], stopped once it has run for `limit`.
fn git_within(git_dir: &Path, args: &[&str], env: &[(String, String)], limit: Duration) -> Res<()> {
    let mut child = Command::new("git")
        .args(UNTRUSTED)
        .arg("--git-dir")
        .arg(git_dir)
        .args(args)
        .env(PROTOCOLS.0, PROTOCOLS.1)
        .envs(env.iter().map(|(k, v)| (k, v)))
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("git: {e}"))?;
    let mut stderr = child.stderr.take();
    let said = std::thread::spawn(move || {
        let mut b = String::new();
        if let Some(e) = stderr.as_mut() {
            let _ = e.read_to_string(&mut b);
        }
        b
    });
    let began = Instant::now();
    let status = loop {
        if let Some(st) = child.try_wait().map_err(|e| format!("git: {e}"))? {
            break st;
        }
        if began.elapsed() >= limit {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "git {} didn't finish in time, and was stopped",
                args.iter()
                    .find(|a| !a.starts_with('-') && !a.contains('='))
                    .copied()
                    .unwrap_or("")
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let said = said.join().unwrap_or_default();
    if !status.success() {
        return Err(format!(
            "git {}: {}",
            args.first().copied().unwrap_or(""),
            said.trim()
        ));
    }
    Ok(())
}

fn text(b: Vec<u8>) -> String {
    String::from_utf8_lossy(&b).into_owned()
}

/// A setting of the clone's own, read from its file: git doesn't take a `.git` without `objects`
/// for a repository.
fn config(git_dir: &Path, key: &str) -> String {
    Command::new("git")
        .args(["config", "--file"])
        .arg(git_dir.join("config"))
        .args(["--get", key])
        .output()
        .map(|o| text(o.stdout).trim().to_string())
        .unwrap_or_default()
}

/// Whether the folder `git_dir` (a `.git`) is a clone kept without its objects: its origin is at
/// `from` (githost's address, with its trailing slash), and it isn't a partial clone, whose objects
/// come and go on demand. A shallow one is: its `shallow` file is kept, and a wake fetches as deep.
pub fn kept_lean(git_dir: &Path, from: &str) -> bool {
    if git_dir.file_name().is_none_or(|n| n != ".git") || git_dir.join(AGAIN).exists() {
        return false;
    }
    config(git_dir, "remote.origin.url").starts_with(from)
        && config(git_dir, "extensions.partialclone").is_empty()
        && config(git_dir, "remote.origin.promisor").is_empty()
}

/// A clone that's waiting for its objects: they weren't kept, and no wake has put them all back.
pub fn waiting(git_dir: &Path) -> bool {
    git_dir.join(LISTED).is_file()
        && (!git_dir.join("objects").is_dir() || git_dir.join(AGAIN).is_file())
}

/// Before a save: [`UNPUSHED`] made anew, if what origin lacks changed since. An error (a clone
/// that's waiting, or that git can't read) leaves the pack that's there, so the save keeps it.
pub fn pack_unpushed(git_dir: &Path) -> Res<()> {
    if waiting(git_dir) {
        return Err("its objects aren't back yet".into());
    }
    // Every ref but origin's own, and what the index holds (its tree, which also covers the trees
    // the index's cache names; or, mid-merge, where no tree can be written, its blobs).
    let mut tips = String::new();
    match git(git_dir, &["write-tree"], &[], None) {
        Ok(tree) => tips.push_str(&text(tree)),
        Err(_) => {
            for line in text(git(git_dir, &["ls-files", "--stage"], &[], None)?).lines() {
                let mut f = line.split_whitespace();
                // A submodule's commit is the submodule's, not this repository's.
                if let (Some(mode), Some(id)) = (f.next(), f.next())
                    && mode != "160000"
                {
                    tips.push_str(id);
                    tips.push('\n');
                }
            }
        }
    }
    // Less what origin's branches reach: their commits, and their trees too, which a commit
    // doesn't exclude from a tree given on its own (the index's).
    let seen = seen_at_origin(git_dir, &[])?;
    for id in &seen {
        tips.push_str(&format!("^{id}\n^{id}^{{tree}}\n"));
    }
    let objects = git(
        git_dir,
        &["rev-list", "--objects", "--all", "--stdin"],
        &[],
        Some(tips.as_bytes()),
    )?;
    let listed = format!("{:x}\n", Sha256::digest(&objects));
    let pack = git_dir.join(UNPUSHED);
    let list = git_dir.join(LISTED);
    if pack.is_file() && fs::read_to_string(&list).is_ok_and(|l| l == listed) {
        return Ok(());
    }
    let bytes = git(
        git_dir,
        &["pack-objects", "--stdout", "-q", "--threads=1"],
        &[],
        Some(&objects),
    )?;
    let at = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    let tmp = git_dir.join(format!("{UNPUSHED}.tmp"));
    fs::write(&tmp, &bytes).map_err(|e| at(&tmp, e))?;
    fs::rename(&tmp, &pack).map_err(|e| at(&pack, e))?;
    fs::write(&list, listed).map_err(|e| at(&list, e))
}

/// The commits of origin's branches as the clone last saw them, each once (origin/HEAD names one
/// again).
fn seen_at_origin(git_dir: &Path, env: &[(String, String)]) -> Res<Vec<String>> {
    let refs = text(git(
        git_dir,
        &[
            "for-each-ref",
            "--format=%(objectname)",
            "refs/remotes/origin/",
        ],
        env,
        None,
    )?);
    let set: std::collections::BTreeSet<&str> = refs.lines().collect();
    Ok(set.into_iter().map(String::from).collect())
}

/// The clones under `root` that are waiting for their objects, by their `.git`. Only folders the
/// memory keeps are looked in: `known` is every path it restored, relative to `root`.
pub fn waiting_in<'a>(root: &Path, known: impl Iterator<Item = &'a String>) -> Vec<PathBuf> {
    let tail = format!(".git/{LISTED}");
    known
        .filter_map(|rel| rel.strip_suffix(&tail))
        .map(|repo| root.join(repo).join(".git"))
        .filter(|g| waiting(g))
        .collect()
}

/// Which of `ids` the repository at `git_dir` holds.
fn held(git_dir: &Path, ids: &[&str], env: &[(String, String)]) -> Res<Vec<bool>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let out = text(git(
        git_dir,
        &["cat-file", "--batch-check=%(objectname)"],
        env,
        Some(format!("{}\n", ids.join("\n")).as_bytes()),
    )?);
    Ok(out.lines().map(|l| !l.ends_with(" missing")).collect())
}

/// Each ref of `prefixes` that isn't symbolic, with the object it names.
fn refs_of(
    git_dir: &Path,
    prefixes: &[&str],
    env: &[(String, String)],
) -> Res<Vec<(String, String)>> {
    let mut args = vec![
        "for-each-ref",
        "--format=%(refname) %(objectname) %(symref)",
    ];
    args.extend(prefixes);
    Ok(text(git(git_dir, &args, env, None)?)
        .lines()
        .filter_map(|l| {
            let mut f = l.split(' ');
            let (name, id, sym) = (f.next()?, f.next()?, f.next().unwrap_or(""));
            sym.is_empty().then(|| (name.to_string(), id.to_string()))
        })
        .collect())
}

/// Put a waiting clone's objects back: origin's branches and tags, fetched with `env` (the
/// session's credential), and any commit the clone saw there that they no longer reach, by its id,
/// all within `limit`; then the pack of what origin lacked.
/// Never shallow, even for a shallow clone (whose own `shallow` file still says where its history
/// stops): githost streams a fetch with no depth and no haves from the packs it stores, and builds a
/// pack for one with a depth (apps/repo's git-fetch.ts), which took 248 s on githost/program.
///
/// A commit origin no longer has at all (pushed over, then gone) doesn't hold the rest back: a
/// remote-tracking ref at it moves to where origin's branch is now, or goes with the branch, as a
/// fetch would; a branch of the clone's own whose history reaches it is taken off, its name and tip
/// kept in [`LOST`], its own commits still in the repository. What's returned says so, for the
/// agent: empty when nothing was lost. An error, and the clone left waiting, when origin can't be
/// reached in time or the history still isn't whole.
pub fn wake(git_dir: &Path, env: &[(String, String)], limit: Duration) -> Res<Vec<String>> {
    match wake_into(git_dir, env, limit) {
        Ok(said) => {
            let _ = fs::remove_file(git_dir.join(AGAIN));
            Ok(said)
        }
        Err(e) => {
            let dropped = readable(git_dir, &e);
            if dropped.is_empty() {
                Err(e)
            } else {
                Err(format!(
                    "{e}. Its remote-tracking refs whose history it doesn't have were taken off, so \
                     `git fetch` works again: {} (listed in {})",
                    dropped.join(", "),
                    git_dir.join(DROPPED).display()
                ))
            }
        }
    }
}

/// A clone a wake couldn't make whole, left one git can read: what was fetched (or nothing) as its
/// objects, with what origin lacked indexed into them, and marked to be tried again. Its
/// remote-tracking refs whose history it doesn't have are taken off, which git's next fetch puts
/// back from origin: kept, any of them makes every fetch fail (`bad object`). What's returned is
/// the refs taken off. The clone's own branches stay as they are: their tips are in what origin
/// lacked.
fn readable(git_dir: &Path, why: &str) -> Vec<String> {
    let objects = git_dir.join("objects");
    let staged = git_dir.join("objects.waking");
    let _ = fs::remove_dir_all(git_dir.join(WAKING));
    if !objects.is_dir() {
        if staged.is_dir() {
            let _ = fs::rename(&staged, &objects);
        } else {
            let _ = fs::create_dir_all(objects.join("pack"));
            let _ = fs::create_dir_all(objects.join("info"));
        }
    }
    let _ = fs::remove_dir_all(&staged);
    if let Ok(bytes) = fs::read(git_dir.join(UNPUSHED))
        && !bytes.is_empty()
    {
        let _ = git(git_dir, &["index-pack", "--stdin"], &[], Some(&bytes));
    }
    let _ = fs::write(git_dir.join(AGAIN), format!("{why}\n"));
    drop_broken_remotes(git_dir)
}

/// The tips of the refs of the repository at `git_dir` whose history it has, each once: one walk of
/// them all, and only when that fails, one each.
fn whole_tips(git_dir: &Path) -> Vec<String> {
    let Ok(refs) = refs_of(git_dir, &[], &[]) else {
        return Vec::new();
    };
    let ids: std::collections::BTreeSet<&str> = refs.iter().map(|(_, id)| id.as_str()).collect();
    let ids: Vec<&str> = ids.into_iter().collect();
    let Ok(have) = held(git_dir, &ids, &[]) else {
        return Vec::new();
    };
    let present: Vec<&str> = ids
        .iter()
        .zip(have)
        .filter_map(|(id, h)| h.then_some(*id))
        .collect();
    let walks = |ids: &[&str]| {
        let tips: String = ids.iter().map(|id| format!("{id}\n")).collect();
        git(
            git_dir,
            &["rev-list", "--quiet", "--stdin"],
            &[],
            Some(tips.as_bytes()),
        )
        .is_ok()
    };
    if walks(&present) {
        return present.into_iter().map(String::from).collect();
    }
    present
        .into_iter()
        .filter(|id| walks(&[*id]))
        .map(String::from)
        .collect()
}

/// Take off the remote-tracking refs whose commits, or the history before them, the repository at
/// `git_dir` doesn't have, noting each in [`DROPPED`]. The names taken off.
fn drop_broken_remotes(git_dir: &Path) -> Vec<String> {
    let Ok(remotes) = refs_of(git_dir, &["refs/remotes/"], &[]) else {
        return Vec::new();
    };
    let ids: Vec<&str> = remotes.iter().map(|(_, id)| id.as_str()).collect();
    let Ok(have) = held(git_dir, &ids, &[]) else {
        return Vec::new();
    };
    let mut broken: Vec<&(String, String)> = Vec::new();
    let mut whole_tips: Vec<&(String, String)> = Vec::new();
    for (r, h) in remotes.iter().zip(have) {
        if h {
            whole_tips.push(r)
        } else {
            broken.push(r)
        }
    }
    // One walk of them all, and only when that fails, one each: a clone of githost sees thousands.
    let all = |rs: &[&(String, String)]| {
        let tips: String = rs.iter().map(|(_, id)| format!("{id}\n")).collect();
        git(
            git_dir,
            &["rev-list", "--quiet", "--stdin"],
            &[],
            Some(tips.as_bytes()),
        )
        .is_ok()
    };
    if !whole_tips.is_empty() && !all(&whole_tips) {
        broken.extend(whole_tips.into_iter().filter(|r| !all(&[*r])));
    }
    let mut noted = String::new();
    let mut names = Vec::new();
    for (name, id) in broken {
        if git(
            git_dir,
            &["update-ref", "-d", "--no-deref", name],
            &[],
            None,
        )
        .is_ok()
        {
            noted.push_str(&format!("{name} {id}\n"));
            names.push(name.clone());
        }
    }
    if !noted.is_empty() {
        let f = git_dir.join(DROPPED);
        let before = fs::read_to_string(&f).unwrap_or_default();
        let _ = fs::write(&f, before + &noted);
    }
    names
}

fn wake_into(git_dir: &Path, env: &[(String, String)], limit: Duration) -> Res<Vec<String>> {
    let at = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    let url = config(git_dir, "remote.origin.url");
    let waking = git_dir.join(WAKING);
    let _ = fs::remove_dir_all(&waking);
    // A bare repository of its own: the clone's refs name objects it lacks, and a fetch into it
    // would refuse them.
    let init = Command::new("git")
        .args(["init", "-q", "--bare"])
        .arg(&waking)
        .output()
        .map_err(|e| format!("git init: {e}"))?;
    if !init.status.success() {
        return Err(format!(
            "git init: {}",
            String::from_utf8_lossy(&init.stderr).trim()
        ));
    }
    // A clone an earlier wake left readable has objects, often all of them by now (the agent
    // fetched since). Whole, it needs nothing: fetching origin's history again into an empty
    // repository took longer than the bound on every wake, for ever (keys-lead's program clones).
    // Not whole, its whole refs go to the new repository as what it has, over its objects, so the
    // fetch brings only what's missing.
    let objects = git_dir.join("objects");
    if objects.is_dir() {
        if git(
            git_dir,
            &["rev-list", "--objects", "--all", "--quiet"],
            &[],
            None,
        )
        .is_ok()
        {
            let _ = fs::remove_dir_all(&waking);
            return Ok(Vec::new());
        }
        let info = waking.join("objects/info");
        fs::create_dir_all(&info).map_err(|e| at(&info, e))?;
        let alt = info.join("alternates");
        fs::write(&alt, format!("{}\n", objects.display())).map_err(|e| at(&alt, e))?;
        for (i, id) in whole_tips(git_dir).iter().enumerate() {
            git(
                &waking,
                &["update-ref", &format!("refs/had/{i}"), id],
                &[],
                None,
            )?;
        }
    }
    let in_waking = [(
        "GIT_OBJECT_DIRECTORY".to_string(),
        waking.join("objects").display().to_string(),
    )];
    let r = (|| {
        // Fetched even when it saw nothing there: a wake that couldn't finish may have taken its
        // remote-tracking refs off (DROPPED), and its own branches still stand on origin's history.
        let seen = seen_at_origin(git_dir, &in_waking)?;
        // Origin's branches and tags by name first: githost serves the tips it advertises from
        // the packs it stores (its cover), and builds a pack in the engine for a want that's an
        // older commit (apps/repo's git-fetch.ts, packs/cover-ops.ts).
        let began = Instant::now();
        let mut pause = AGAIN_IN;
        // githost answers "try again" when the repository moved while it built the pack a clone
        // streams (apps/repo's git-routes.ts): asked again, in what's left of the time.
        loop {
            let r = git_within(
                &waking,
                &[
                    "-c",
                    "fetch.unpackLimit=1",
                    "fetch",
                    "-q",
                    "--no-tags",
                    "--no-write-fetch-head",
                    &url,
                    "+refs/heads/*:refs/heads/*",
                    "+refs/tags/*:refs/tags/*",
                ],
                env,
                limit.saturating_sub(began.elapsed()),
            );
            match r {
                Ok(()) => break,
                Err(e) if e.contains("try again") && began.elapsed() + pause < limit => {
                    std::thread::sleep(pause);
                    pause *= 2;
                }
                Err(e) => {
                    return Err(format!(
                        "fetching origin failed (out of reach, or not within {} s): {e}",
                        limit.as_secs()
                    ));
                }
            }
        }
        let branches = refs_of(&waking, &["refs/heads/"], &[])?;
        // Then what the clone had seen there that origin's branches no longer reach (pushed over,
        // or a branch deleted), by id, in what's left of the time: together, or, when one of them
        // is gone from origin altogether, each alone, skipping those.
        let ids: Vec<&str> = seen.iter().map(String::as_str).collect();
        let gone: Vec<&str> = ids
            .iter()
            .zip(held(&waking, &ids, &[])?)
            .filter_map(|(id, h)| (!h).then_some(*id))
            .collect();
        let left = || limit.saturating_sub(began.elapsed());
        let by_id = |ids: &[&str]| {
            let mut args = vec![
                "-c",
                "fetch.unpackLimit=1",
                "fetch",
                "-q",
                "--no-tags",
                "--no-write-fetch-head",
                &url,
            ];
            args.extend(ids);
            git_within(&waking, &args, env, left())
        };
        let mut skipped = Vec::new();
        if !gone.is_empty() && by_id(&gone).is_err() {
            for id in &gone {
                if let Err(e) = by_id(&[id]) {
                    if left().is_zero() {
                        return Err(format!(
                            "fetching the commits it had seen at origin took too long: {e}"
                        ));
                    }
                    skipped.push(id.to_string());
                }
            }
        }
        Ok((skipped, branches))
    })();
    let (skipped, branches) = r?;
    // Origin's objects become the clone's, then what origin lacked joins them. A clone a wake
    // left readable has objects already, the agent's since among them: origin's packs join them.
    let objects = git_dir.join("objects");
    let again = objects.is_dir();
    let staged = if again {
        objects.clone()
    } else {
        git_dir.join("objects.waking")
    };
    if again {
        let into = objects.join("pack");
        fs::create_dir_all(&into).map_err(|e| at(&into, e))?;
        let from = waking.join("objects/pack");
        for f in fs::read_dir(&from).map_err(|e| at(&from, e))?.flatten() {
            let to = into.join(f.file_name());
            if !to.exists() {
                fs::rename(f.path(), &to).map_err(|e| at(&to, e))?;
            }
        }
    } else {
        let _ = fs::remove_dir_all(&staged);
        fs::rename(waking.join("objects"), &staged).map_err(|e| at(&staged, e))?;
    }
    let _ = fs::remove_dir_all(&waking);
    let pack = git_dir.join(UNPUSHED);
    let mut said = Vec::new();
    let whole = (|| {
        let bytes = fs::read(&pack).map_err(|e| at(&pack, e))?;
        // Indexed into the staged objects, so the clone has no `objects` (and is still waiting)
        // until they're whole.
        let env = [(
            "GIT_OBJECT_DIRECTORY".to_string(),
            staged.display().to_string(),
        )];
        if !bytes.is_empty() {
            git(git_dir, &["index-pack", "--stdin"], &env, Some(&bytes))?;
        }
        let all_whole = || {
            git(
                git_dir,
                &["rev-list", "--objects", "--all", "--quiet"],
                &env,
                None,
            )
        };
        if !skipped.is_empty() {
            said.push(format!(
                "origin no longer has {} commit(s) it had last shown it: {}",
                skipped.len(),
                skipped.join(", ")
            ));
            // Origin's own refs, as a fetch would leave them.
            for (name, id) in refs_of(git_dir, &["refs/remotes/origin/"], &env)? {
                if !skipped.contains(&id) {
                    continue;
                }
                let branch = name.trim_start_matches("refs/remotes/origin/");
                let now = branches
                    .iter()
                    .find(|(b, _)| b.trim_start_matches("refs/heads/") == branch);
                match now {
                    Some((_, to)) => {
                        git(git_dir, &["update-ref", &name, to], &env, None)?;
                        said.push(format!("origin/{branch} is now where origin's {branch} is"));
                    }
                    None => {
                        git(git_dir, &["update-ref", "-d", &name], &env, None)?;
                        said.push(format!("origin/{branch} is gone, as origin's {branch} is"));
                    }
                }
            }
        }
        if all_whole().is_err() {
            // The clone's own refs whose history reaches what's gone.
            let mut lost = String::new();
            for (name, id) in refs_of(git_dir, &[], &env)? {
                if name.starts_with("refs/remotes/")
                    || git(
                        git_dir,
                        &["rev-list", "--objects", "--quiet", &id],
                        &env,
                        None,
                    )
                    .is_ok()
                {
                    continue;
                }
                git(
                    git_dir,
                    &["update-ref", "-d", "--no-deref", &name],
                    &env,
                    None,
                )?;
                lost.push_str(&format!("{name} {id}\n"));
                said.push(format!(
                    "{name} reached history that's gone, so it's taken off. It was at {id}: that \
                     commit and the ones before it that origin never had are still in the \
                     repository, but their history breaks at a commit that's gone, so `git log`, \
                     rebase and cherry-pick stop there. Rebuild them by hand from `git show` of \
                     each, starting at {id}"
                ));
            }
            if !lost.is_empty() {
                let f = git_dir.join(LOST);
                let before = fs::read_to_string(&f).unwrap_or_default();
                fs::write(&f, before + &lost).map_err(|e| at(&f, e))?;
            }
        }
        if !skipped.is_empty() {
            // Reflog entries at what's gone, which git's checks count as broken; the rest stay.
            git(
                git_dir,
                &[
                    "reflog",
                    "expire",
                    "--stale-fix",
                    "--expire=never",
                    "--expire-unreachable=never",
                    "--all",
                ],
                &env,
                None,
            )?;
        }
        all_whole().map_err(|e| format!("its history isn't whole: {e}"))?;
        // The remote-tracking refs an earlier wake took off, back where origin's branches are now,
        // as the agent's next fetch would put them.
        let dropped = git_dir.join(DROPPED);
        if let Ok(list) = fs::read_to_string(&dropped) {
            for name in list.lines().filter_map(|l| l.split(' ').next()) {
                let Some(branch) = name.strip_prefix("refs/remotes/origin/") else {
                    continue;
                };
                if let Some((_, to)) = branches
                    .iter()
                    .find(|(b, _)| b.trim_start_matches("refs/heads/") == branch)
                {
                    git(git_dir, &["update-ref", name, to], &env, None)?;
                }
            }
            let _ = fs::remove_file(&dropped);
        }
        Ok::<(), String>(())
    })();
    whole?;
    if !again {
        fs::rename(&staged, &objects).map_err(|e| at(&objects, e))?;
    }
    Ok(said)
}

/// For the agent: what a wake of the clone at `git_dir` couldn't bring back.
pub fn lost(git_dir: &Path, said: &[String]) -> String {
    let repo = git_dir.parent().unwrap_or(git_dir).display().to_string();
    // The file is named only when the wake wrote it: some losses are remote-tracking refs moved.
    let listed = if git_dir.join(LOST).is_file() {
        format!(
            " Your own branches taken off are listed in {}.",
            git_dir.join(LOST).display()
        )
    } else {
        String::new()
    };
    format!(
        "\n\nYour clone {repo} is back, without what its origin no longer has: {}.{listed}",
        said.join("; ")
    )
}

/// For the agent: a clone still waiting for its objects after a wake tried, why, and where what
/// origin lacked is kept.
pub fn still_waiting(git_dir: &Path, why: &str) -> String {
    let repo = git_dir.parent().unwrap_or(git_dir).display().to_string();
    let pack = git_dir.join(UNPUSHED).display().to_string();
    format!(
        "\n\nYour clone {repo} came back from your saved folder without all of its history: {why}. \
         It's a repository git can read, with your files, branches and index as you left them and \
         your unpushed commits, stash and staged files in it (also kept as {pack}), but some of its \
         refs name commits it doesn't have yet, so commands that walk history may fail. githost \
         fetches the rest again each time you start, and keeps what you commit there meanwhile."
    )
}
