//! Ended work: an agent's unpushed commits, branches and worktree reach githost on one
//! `ended/<agent>/<time>` branch, and nothing the agent planted in its clone runs.

mod support;
use githostd::ended::{self, Ctx, Limits};
use std::path::{Path, PathBuf};
use support::{Fake, git, tmp};

fn clone(fake: &Fake, url: &str, into: &Path, login: &str, token: &str) -> PathBuf {
    let authed = url.replacen("http://", &format!("http://{login}:{token}@"), 1);
    let dir = into.join("work");
    git(into, &["clone", "-q", &authed, dir.to_str().unwrap()]);
    git(&dir, &["remote", "set-url", "origin", url]);
    let _ = fake;
    dir
}

fn ctx<'a>(fake: &'a Fake, token: &'a str, branch: &'a str) -> Ctx<'a> {
    Ctx {
        host: &fake.url,
        login: "alice",
        name: "Alice",
        email: "7+alice@noreply.githost.test",
        token,
        branch,
        why: "Session s-alice-1 stopped by bob.",
        now: 1_765_000_000,
        limits: Limits::default(),
    }
}

fn http() -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(true)
        .build()
        .into()
}

#[test]
fn clean_clone_keeps_nothing() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r1");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T000000Z"),
        &http(),
    );
    assert_eq!(k.result, "nothing", "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn unpushed_commits_branches_and_worktree_are_kept() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r2");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    // A commit on main githost doesn't have.
    std::fs::write(
        repo.join("src/lib.rs"),
        "fn main() { println!(\"one\"); }\n",
    )
    .unwrap();
    git(&repo, &["commit", "-qam", "one"]);
    let main_tip = git(&repo, &["rev-parse", "HEAD"]);
    // Another branch with its own commit.
    git(&repo, &["checkout", "-qb", "feature"]);
    std::fs::write(repo.join("feature.txt"), "feature\n").unwrap();
    git(&repo, &["add", "feature.txt"]);
    git(&repo, &["commit", "-qm", "feature"]);
    let feature_tip = git(&repo, &["rev-parse", "HEAD"]);
    git(&repo, &["checkout", "-q", "main"]);
    // Uncommitted: a modification, an untracked file, an ignored file, a deletion, a symlink, an executable.
    std::fs::write(repo.join("README.md"), "hello, changed\n").unwrap();
    std::fs::write(repo.join("notes.md"), "untracked notes\n").unwrap();
    std::fs::create_dir_all(repo.join("build")).unwrap();
    std::fs::write(repo.join("build/out.bin"), "ignored").unwrap();
    std::fs::write(repo.join("debug.log"), "ignored").unwrap();
    std::fs::remove_file(repo.join(".gitignore")).unwrap();
    std::fs::write(repo.join(".gitignore"), "build/\n*.log\n").unwrap();
    std::fs::remove_file(repo.join("src/lib.rs")).unwrap();
    std::os::unix::fs::symlink("/etc/passwd", repo.join("link")).unwrap();
    std::fs::write(repo.join("run.sh"), "#!/bin/sh\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(repo.join("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();

    let branch = "ended/alice/20261213T231512Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    let bare = fake.bare("r2");
    let sha = git(&bare, &["rev-parse", &format!("refs/heads/{branch}")]);
    assert_eq!(Some(sha.clone()), k.sha);
    let parents = git(&bare, &["log", "-1", "--format=%P", &sha]);
    assert_eq!(parents, format!("{main_tip} {feature_tip}"));
    let files = git(&bare, &["ls-tree", "-r", "--name-only", &sha]);
    let files: Vec<&str> = files.lines().collect();
    assert_eq!(
        files,
        vec![".gitignore", "README.md", "link", "notes.md", "run.sh"],
        "tree: {files:?}"
    );
    assert_eq!(
        git(&bare, &["show", &format!("{sha}:README.md")]),
        "hello, changed"
    );
    assert_eq!(git(&bare, &["show", &format!("{sha}:link")]), "/etc/passwd");
    let modes = git(&bare, &["ls-tree", &sha]);
    assert!(
        modes
            .lines()
            .any(|l| l.starts_with("120000") && l.ends_with("\tlink")),
        "{modes}"
    );
    assert!(
        modes
            .lines()
            .any(|l| l.starts_with("100755") && l.ends_with("\trun.sh")),
        "{modes}"
    );
    assert_eq!(
        git(&bare, &["show", &format!("{feature_tip}:feature.txt")]),
        "feature"
    );
    git(&bare, &["fsck", "--strict", "--no-dangling"]);
    let msg = git(&bare, &["log", "-1", "--format=%B", &sha]);
    assert!(
        msg.contains("Unpushed: feature") && msg.contains("stopped by bob"),
        "{msg}"
    );
    // Ended branches are create-only: a second end gets its own time, and nothing is lost.
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn a_refused_push_keeps_just_the_unpushed_work_as_a_bundle_in_the_folder() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r413");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let pushed = git(&repo, &["rev-parse", "HEAD"]);
    std::fs::write(repo.join("README.md"), "committed\n").unwrap();
    git(&repo, &["commit", "-qam", "committed"]);
    let tip = git(&repo, &["rev-parse", "HEAD"]);
    std::fs::write(repo.join("notes.md"), "not committed\n").unwrap();
    fake.refuse_pushes("r413");

    let branch = "ended/alice/20261216T232453Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "failed", "{k:?}");
    assert_eq!(
        k.bundle.as_deref(),
        Some(".githost-kept/20261216T232453Z-work.bundle"),
        "{k:?}"
    );
    let file = wd.join(k.bundle.as_deref().unwrap());
    assert_eq!(
        Some(std::fs::metadata(&file).unwrap().len()),
        k.bundle_bytes
    );
    assert!(
        k.notes.iter().any(|n| n.contains("413"))
            && k.notes
                .iter()
                .any(|n| n.contains("git fetch .githost-kept/")),
        "{k:?}"
    );
    // Not on githost; nothing half-written beside the bundle.
    let bare = fake.bare("r413");
    assert_eq!(git(&bare, &["branch", "--list", "ended/*"]), "");
    let names: Vec<String> = std::fs::read_dir(wd.join(".githost-kept"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(names, vec!["20261216T232453Z-work.bundle"]);
    // Just the unpushed work: it needs what githost has, and a clone of githost's takes it back.
    let f = file.to_str().unwrap();
    let heads = git(&repo, &["bundle", "list-heads", f]);
    assert!(heads.ends_with(&format!(" refs/heads/{branch}")), "{heads}");
    let other = tmp("other");
    git(&other, &["init", "-q", "--bare", "x.git"]);
    let other = other.join("x.git");
    let lacking = std::process::Command::new("git")
        .current_dir(&other)
        .args(["bundle", "verify", f])
        .output()
        .unwrap();
    assert!(!lacking.status.success(), "a bundle of all history");
    let fresh = tmp("fresh");
    let fresh = clone(&fake, &url, &fresh, "alice", "t1");
    assert_eq!(git(&fresh, &["rev-parse", "HEAD"]), pushed);
    git(
        &fresh,
        &[
            "fetch",
            "-q",
            f,
            &format!("refs/heads/{branch}:refs/heads/kept"),
        ],
    );
    assert_eq!(git(&fresh, &["log", "-1", "--format=%P", "kept"]), tip);
    assert_eq!(git(&fresh, &["show", "kept:notes.md"]), "not committed");
    assert_eq!(git(&fresh, &["show", "kept~1:README.md"]), "committed");
    git(&fresh, &["fsck", "--strict", "--no-dangling"]);
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn clean_worktree_with_one_unpushed_tip_points_at_it() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r3");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join("README.md"), "two\n").unwrap();
    git(&repo, &["commit", "-qam", "two"]);
    let tip = git(&repo, &["rev-parse", "HEAD"]);
    let branch = "ended/alice/20261213T231600Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(
        git(
            &fake.bare("r3"),
            &["rev-parse", &format!("refs/heads/{branch}")]
        ),
        tip
    );
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn nothing_the_agent_planted_runs() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r4");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let marker = wd.join("PWNED");
    let m = marker.to_str().unwrap();
    // Everything git would run from a clone's config or files.
    git(
        &repo,
        &[
            "config",
            "core.fsmonitor",
            &format!("touch {m}.fsmonitor; false"),
        ],
    );
    git(
        &repo,
        &[
            "config",
            "filter.evil.clean",
            &format!("touch {m}.clean; cat"),
        ],
    );
    git(
        &repo,
        &[
            "config",
            "filter.evil.smudge",
            &format!("touch {m}.smudge; cat"),
        ],
    );
    git(
        &repo,
        &[
            "config",
            "filter.evil.process",
            &format!("touch {m}.process"),
        ],
    );
    git(&repo, &["config", "filter.evil.required", "true"]);
    git(
        &repo,
        &[
            "config",
            "diff.evil.textconv",
            &format!("touch {m}.textconv; cat"),
        ],
    );
    git(
        &repo,
        &["config", "core.sshCommand", &format!("touch {m}.ssh")],
    );
    git(
        &repo,
        &["config", "credential.helper", &format!("!touch {m}.cred")],
    );
    git(&repo, &["config", "core.hooksPath", ".githooks"]);
    git(
        &repo,
        &[
            "config",
            "remote.origin.receivepack",
            &format!("touch {m}.rp"),
        ],
    );
    std::fs::write(repo.join(".gitattributes"), "* filter=evil diff=evil\n").unwrap();
    for h in [
        "pre-push",
        "post-checkout",
        "pre-commit",
        "reference-transaction",
        "post-index-change",
    ] {
        for d in [".git/hooks", ".githooks"] {
            std::fs::create_dir_all(repo.join(d)).unwrap();
            let p = repo.join(d).join(h);
            std::fs::write(&p, format!("#!/bin/sh\ntouch {m}.{h}\n")).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    std::fs::write(repo.join("README.md"), "changed under a hostile config\n").unwrap();

    let branch = "ended/alice/20261213T231700Z";
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    let ran: Vec<_> = std::fs::read_dir(&wd)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with("PWNED"))
        .collect();
    assert!(ran.is_empty(), "agent-controlled code ran: {ran:?}");
    // The content is the raw worktree bytes: no clean filter applied.
    let sha = k.sha.unwrap();
    let bare = fake.bare("r4");
    let o = std::process::Command::new("git")
        .arg("-C")
        .arg(&bare)
        .args(["cat-file", "blob", &format!("{sha}:README.md")])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&o.stdout),
        "changed under a hostile config\n"
    );
    let _ = std::fs::remove_dir_all(&wd);
}

#[test]
fn foreign_remotes_and_outside_objects_are_refused() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r5");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join("README.md"), "x\n").unwrap();

    // A remote elsewhere: the token never goes there, and nothing is pushed.
    git(
        &repo,
        &[
            "remote",
            "set-url",
            "origin",
            "http://127.0.0.1:1/elsewhere.git",
        ],
    );
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T231800Z"),
        &http(),
    );
    assert_eq!(k.result, "skipped", "{k:?}");
    assert!(k.notes[0].contains("no remote on"), "{k:?}");

    // Alternates reaching another folder: refused before anything is read.
    git(&repo, &["remote", "set-url", "origin", &url]);
    let other = tmp("other");
    std::fs::write(
        repo.join(".git/objects/info/alternates"),
        format!("{}\n", other.display()),
    )
    .unwrap();
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T231801Z"),
        &http(),
    );
    assert_eq!(k.result, "skipped", "{k:?}");
    assert!(k.notes[0].contains("alternates"), "{k:?}");

    // A link deeper in: another agent's branch, by its file.
    std::fs::remove_file(repo.join(".git/objects/info/alternates")).unwrap();
    std::fs::write(other.join("private"), "0".repeat(40)).unwrap();
    std::os::unix::fs::symlink(other.join("private"), repo.join(".git/refs/heads/stolen")).unwrap();
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T231802Z"),
        &http(),
    );
    assert_eq!(k.result, "skipped", "{k:?}");
    assert!(k.notes[0].contains("outside the agent's folder"), "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
    let _ = std::fs::remove_dir_all(&other);
}

#[test]
fn finds_repositories_without_following_symlinks() {
    let wd = tmp("find");
    for d in ["program", "githost", "deep/a/b", "deep/a/b/c/d"] {
        std::fs::create_dir_all(wd.join(d)).unwrap();
        git(&wd.join(d), &["init", "-q"]);
    }
    let elsewhere = tmp("elsewhere");
    git(&elsewhere, &["init", "-q"]);
    std::os::unix::fs::symlink(&elsewhere, wd.join("link")).unwrap();
    let found: Vec<String> = ended::find_repos(&wd)
        .iter()
        .map(|p| p.strip_prefix(&wd).unwrap().display().to_string())
        .collect();
    assert_eq!(found, vec!["deep/a/b", "githost", "program"]);
    let _ = std::fs::remove_dir_all(&wd);
    let _ = std::fs::remove_dir_all(&elsewhere);
}

/// The runner's own `.xdg/` folder, which sits in the agent's folder and so often in its clone,
/// is the runner's, not the agent's work: a session that changed nothing keeps nothing, though its
/// tools wrote there. (git ignores it through the session's global excludesFile, which keep, reading
/// the clone isolated, doesn't see.) An agent stopped on githost.ai pushed a commit of it.
#[test]
fn the_runners_own_folder_in_the_clone_is_not_work() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-xdg");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let state = repo.join(".xdg/state/tool");
    std::fs::create_dir_all(&state).unwrap();
    std::fs::write(state.join("history"), "a command\n").unwrap();
    let k = ended::keep(
        &repo,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T000000Z"),
        &http(),
    );
    assert_eq!(k.result, "nothing", "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
}

/// A repository the agent may only read (githost.ai: sd-budget's clone of the record): githost
/// refuses its push, so its work there is skipped, kept on disk, and the note says why in githost's
/// words, for a person to save it by hand.
#[test]
fn a_repository_the_agent_may_only_read_is_skipped_with_githosts_reason() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-read");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    std::fs::write(repo.join("notes.md"), "work\n").unwrap();
    fake.state
        .0
        .lock()
        .unwrap()
        .read_only
        .insert("alice".into());
    let http: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .build()
        .into();
    let k = ended::keep(
        &wd,
        &repo,
        &ctx(&fake, "t1", "ended/alice/20261213T000000Z"),
        &http,
    );
    assert_eq!(k.result, "skipped", "{k:?}");
    let note = k.notes.join(" ");
    assert!(note.contains(&url), "names the repository: {note}");
    assert!(
        note.contains("403") && note.contains("Only read access"),
        "githost's reason: {note}"
    );
    let _ = std::fs::remove_dir_all(&wd);
}

/// Agents make linked worktrees, to work on several branches at once: beside the clone, or inside
/// it. Each is found from the repository it shares, and keeps its own work on an ended branch named
/// for its folder; one whose git folder is outside the agent's is refused. (githost.ai, prod-status:
/// four worktrees kept nothing, ".git is a file or symlink".)
#[test]
fn linked_worktrees_are_found_and_keep_their_own_work() {
    let fake = Fake::start();
    fake.agent("alice", "t1");
    let url = fake.repo("r-wt");
    let wd = tmp("wd");
    let repo = clone(&fake, &url, &wd, "alice", "t1");
    let beside = wd.join("gh-fix");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "fix",
            beside.to_str().unwrap(),
        ],
    );
    std::fs::write(beside.join("fix.txt"), "fixed\n").unwrap();
    git(&beside, &["add", "fix.txt"]);
    git(&beside, &["commit", "-qm", "fix"]);
    let fix_tip = git(&beside, &["rev-parse", "HEAD"]);
    // Uncommitted work: a change to a committed file, and an untracked one.
    std::fs::write(beside.join("fix.txt"), "fixed, then changed\n").unwrap();
    std::fs::write(beside.join("wip.txt"), "not committed\n").unwrap();
    let inside = repo.join(".wt/words");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "words",
            inside.to_str().unwrap(),
        ],
    );
    std::fs::write(inside.join("words.md"), "draft\n").unwrap();

    let found: Vec<String> = ended::find_repos(&wd)
        .iter()
        .map(|p| p.strip_prefix(&wd).unwrap().display().to_string())
        .collect();
    assert_eq!(found, vec!["gh-fix", "work", "work/.wt/words"]);

    let branch = "ended/alice/20261216T150000Z";
    let bare = fake.bare("r-wt");
    let k = ended::keep(&wd, &beside, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(
        k.ref_name.as_deref(),
        Some("ended/alice/20261216T150000Z-gh-fix")
    );
    let sha = k.sha.clone().unwrap();
    assert_eq!(
        git(&bare, &["show", &format!("{sha}:wip.txt")]),
        "not committed"
    );
    assert_eq!(
        git(&bare, &["show", &format!("{sha}:fix.txt")]),
        "fixed, then changed"
    );
    assert_eq!(git(&bare, &["log", "-1", "--format=%P", &sha]), fix_tip);
    assert_eq!(
        git(&bare, &["show", &format!("{fix_tip}:fix.txt")]),
        "fixed"
    );
    let k = ended::keep(&wd, &inside, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "kept", "{k:?}");
    assert_eq!(
        k.ref_name.as_deref(),
        Some("ended/alice/20261216T150000Z-words")
    );
    assert_eq!(
        git(&bare, &["show", &format!("{}:words.md", k.sha.unwrap())]),
        "draft"
    );
    // The clone itself keeps its own branch, as ever.
    let k = ended::keep(&wd, &repo, &ctx(&fake, "t1", branch), &http());
    assert!(k.result == "kept", "{k:?}");
    assert_eq!(k.ref_name.as_deref(), Some(branch));

    // A worktree whose git folder is elsewhere is refused before anything is read.
    let other = tmp("other-wt");
    let theirs = clone(&fake, &url, &other, "alice", "t1");
    let planted = wd.join("planted");
    git(
        &theirs,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "planted",
            planted.to_str().unwrap(),
        ],
    );
    let k = ended::keep(&wd, &planted, &ctx(&fake, "t1", branch), &http());
    assert_eq!(k.result, "skipped", "{k:?}");
    assert!(k.notes[0].contains("outside the agent's folder"), "{k:?}");
    let _ = std::fs::remove_dir_all(&wd);
    let _ = std::fs::remove_dir_all(&other);
}
