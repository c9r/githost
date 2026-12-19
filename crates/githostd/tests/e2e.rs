//! githostd end to end: the real binary, a fake githost (real git behind it) and a fake `claude`
//! that behaves as Claude Code's docs describe. One agent is started, goes to sleep, is woken,
//! stopped and retired, and each step is checked from githost's side.

mod support;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use support::{Fake, git};

struct Runner {
    child: Child,
    home: PathBuf,
}

impl Drop for Runner {
    fn drop(&mut self) {
        unsafe { libc::kill(self.child.id() as i32, libc::SIGTERM) };
        let _ = self.child.wait();
        // The fake's sessions and what they left running outlive githostd, as Claude Code's do:
        // the fake kills every process group it started, whatever state the test left.
        let _ = Command::new(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.ts"))
            .arg("reap")
            .env("CLAUDE_CONFIG_DIR", self.home.join("claude"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if std::thread::panicking() {
            eprintln!(
                "--- runner log ---\n{}",
                std::fs::read_to_string(self.home.join("runner.log")).unwrap_or_default()
            );
        }
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

/// A short home: a Unix socket path must fit in about 100 bytes.
fn home() -> PathBuf {
    let base = if Path::new("/tmp/claude").is_dir() {
        PathBuf::from("/tmp/claude")
    } else {
        std::env::temp_dir()
    };
    let h = base.join(format!(
        "gd-{}-{}",
        std::process::id(),
        githostd::util::hex(&githostd::util::rand_bytes::<3>())
    ));
    std::fs::create_dir_all(&h).unwrap();
    h.canonicalize().unwrap()
}

fn start_runner(fake: &Fake, extra: serde_json::Value, knobs: serde_json::Value) -> Runner {
    start_runner_in(home(), fake, extra, knobs)
}

fn start_runner_in(
    home: PathBuf,
    fake: &Fake,
    extra: serde_json::Value,
    knobs: serde_json::Value,
) -> Runner {
    let exe = Path::new(env!("CARGO_BIN_EXE_githostd"));
    start_program(exe, home, fake, extra, knobs)
}

fn start_program(
    exe: &Path,
    home: PathBuf,
    fake: &Fake,
    extra: serde_json::Value,
    knobs: serde_json::Value,
) -> Runner {
    let fake_claude = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.ts");
    let mut cfg = json!({
        "host": fake.url,
        "capacity": 2,
        "claude": fake_claude,
        "min_free_bytes": 0,
        "tick_secs": 1,
        "report_secs": 2,
        "wake_check_secs": 6,
        "pass_env": ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
        // This sandbox refuses to bind Unix sockets; the owner's machine uses the default.
        "helper": "tcp:127.0.0.1:0",
    });
    for (k, v) in extra.as_object().unwrap() {
        cfg[k] = v.clone();
    }
    std::fs::write(home.join("config.json"), cfg.to_string()).unwrap();
    std::fs::write(home.join("runner-token"), &fake.runner_token).unwrap();
    std::fs::create_dir_all(home.join("claude/fake")).unwrap();
    std::fs::write(home.join("claude/fake/knobs.json"), knobs.to_string()).unwrap();
    // A Claude Code login that has run once; `githostd trust` marks the agents' folder trusted,
    // as register and join do (the fake refuses an untrusted folder, as `claude --bg` does).
    std::fs::write(home.join("claude/.claude.json"), r#"{"numStartups": 1}"#).unwrap();
    // `"untrusted": true` among the knobs is a computer whose folder nobody has trusted yet.
    if knobs["untrusted"] != true {
        trust(&home);
    }
    // Stand-ins for what Claude Code's sandbox runs on Linux, which a CI machine may not have or
    // let run. `"bwrap": "refuses"` among the knobs is a computer where it's installed and can't start.
    let bin = home.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let bwrap = if knobs["bwrap"] == "refuses" {
        "[ \"$1\" = --version ] || { echo 'bwrap: setting up uid map: Permission denied' >&2; exit 1; }"
    } else {
        "exit 0"
    };
    for (name, does) in [("bwrap", bwrap), ("socat", "exit 0")] {
        use std::os::unix::fs::PermissionsExt;
        let f = bin.join(name);
        std::fs::write(&f, format!("#!/bin/sh\n{does}\n")).unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let path = format!(
        "{}:{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let child = Command::new(exe)
        .args(["run", "--home"])
        .arg(&home)
        .env("PATH", path)
        .env("CLAUDE_CONFIG_DIR", home.join("claude"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("CLAUDECODE", "1")
        .env("CLAUDE_CODE_SESSION_ID", "the-outer-session")
        .stdout(Stdio::null())
        .stderr(std::fs::File::create(home.join("runner.log")).unwrap())
        .spawn()
        .unwrap();
    Runner { child, home }
}

/// `githostd trust`, as register and join run it.
fn trust(home: &Path) {
    let t = Command::new(env!("CARGO_BIN_EXE_githostd"))
        .args(["trust", "--home"])
        .arg(home)
        .env("CLAUDE_CONFIG_DIR", home.join("claude"))
        .output()
        .unwrap();
    assert!(
        t.status.success() && String::from_utf8_lossy(&t.stdout).contains("now trusts"),
        "githostd trust: {}{}",
        String::from_utf8_lossy(&t.stdout),
        String::from_utf8_lossy(&t.stderr)
    );
}

fn ack_of(fake: &Fake, job: &str, secs: u64) -> serde_json::Value {
    fake.wait_call(secs, |c| c.1 == format!("/api/runner/jobs/{job}/ack"))
        .2
}

/// Running, as a person would say: a process that has exited but whose parent hasn't reaped it (a
/// zombie) isn't. In a container whose process 1 reaps nothing, as CI's job containers, every
/// orphan killed stays one.
fn alive(pid: i32) -> bool {
    if unsafe { libc::kill(pid, 0) } != 0 {
        return false;
    }
    // Linux: the state follows the command's closing parenthesis. Elsewhere, no /proc: kill says.
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|s| {
            s.rsplit_once(')')
                .map(|(_, rest)| rest.trim_start().starts_with('Z'))
        })
        .map(|zombie| !zombie)
        .unwrap_or(true)
}

fn records(r: &Runner) -> Vec<serde_json::Value> {
    std::fs::read_to_string(r.home.join("records.jsonl"))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

#[test]
fn an_agent_starts_sleeps_wakes_stops_and_retires() {
    let fake = Fake::start();
    fake.agent("alice", "unused-until-minted");
    let url = fake.repo("work");
    // A dirty daemon: another session's environment, which the session would take as its own.
    let r = start_runner(
        &fake,
        json!({}),
        json!({ "daemonEnv": {
            "TMPDIR": "/leak/tmp", "TMPPREFIX": "/leak/zsh", "CLAUDE_ENV_FILE": "/leak/env.sh",
            "GIT_CONFIG_GLOBAL": "/leak/gitconfig", "XDG_CONFIG_HOME": "/leak/xdg",
            "AI_AGENT": "another-agent", "PROGRAM_BROWSER": "ws://leak"
        } }),
    );
    let folder = r.home.join("agents/alice");
    std::fs::create_dir_all(&folder).unwrap();
    // What the fake session does: commit and push a branch (git asks githostd for the agent's
    // credential), leave an uncommitted file, and leave a process running.
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({
            // githostd clones `work` after the session is launched: a start never waits on a clone.
            "waitFor": ["work"],
            "write": { "work/new.txt": "pushed\n", "work/scratch.txt": "not committed\n" },
            "git": [["-C", "work", "checkout", "-q", "-b", "topic"], ["-C", "work", "add", "new.txt"], ["-C", "work", "commit", "-qm", "topic"], ["-C", "work", "push", "-q", "origin", "topic"]],
            "sh": ["env > env-seen.txt"],
            "leave": ["sleep", "300"],
            "idleMs": 1500
        })
        .to_string(),
    )
    .unwrap();

    // Start.
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": "alice", "name": "Alice", "email": "7+alice@noreply.githost.test" }, "session": "s-alice-1", "goal": { "repo": "work", "number": 1 }, "message": "Fix the thing.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let native = a["native_id"].as_str().unwrap().to_string();
    assert_eq!(a["workdir"].as_str().unwrap(), folder.display().to_string());

    // The session pushed with the credential the runner handed it.
    let bare = fake.bare("work");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-alice-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(
        git(
            &bare,
            &["log", "-1", "--format=%an <%ae>", "refs/heads/topic"]
        ),
        "Alice <7+alice@noreply.githost.test>"
    );

    // githost's MCP is where githost said, which isn't the host its API is on.
    let mcp: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("sessions/s-alice-1/mcp.json")).unwrap())
            .unwrap();
    assert_eq!(mcp["mcpServers"]["githost"]["url"], support::MCP_URL);

    // The session's settings: the platform's, built from nothing.
    let settings: serde_json::Value = serde_json::from_slice(
        &std::fs::read(r.home.join("sessions/s-alice-1/settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(settings["autoMemoryEnabled"], false);
    assert_eq!(settings["worktree"]["bgIsolation"], "none");
    let tmp = r.home.join("tmp/s-alice-1");
    assert_eq!(
        settings["sandbox"]["filesystem"]["allowWrite"],
        json!([folder.display().to_string(), tmp.display().to_string()])
    );
    // And Claude Code's shared scratch, unless githostd's own folder is in it, as it may be here.
    let shared: Vec<String> = githostd::walls::shared_tmp()
        .into_iter()
        .filter(|d| {
            let d = Path::new(d).canonicalize().unwrap_or_else(|_| d.into());
            !r.home.canonicalize().unwrap().starts_with(&d)
        })
        .collect();
    let mut deny_write = json!([folder.join(".claude"), folder.join(".mcp.json")]);
    deny_write.as_array_mut().unwrap().extend(shared.iter().map(|d| json!(d)));
    assert_eq!(settings["sandbox"]["filesystem"]["denyWrite"], deny_write);
    // It reads its own part of githostd's folder and no more (walls.rs), and leaves the sandbox never.
    let reads = &settings["sandbox"]["filesystem"];
    assert!(
        reads["denyRead"]
            .as_array()
            .unwrap()
            .contains(&json!(r.home))
    );
    assert!(
        reads["allowRead"]
            .as_array()
            .unwrap()
            .contains(&json!(folder))
    );
    assert_eq!(settings["sandbox"]["allowUnsandboxedCommands"], false);
    assert_eq!(settings["sandbox"]["failIfUnavailable"], true);
    let deny = settings["permissions"]["deny"].as_array().unwrap();
    assert!(deny.contains(&json!("EnterWorktree")));
    assert!(deny.contains(&json!(format!("Read(/{}/runner-token)", r.home.display()))));
    assert_eq!(settings["env"]["CLAUDE_CODE_DISABLE_FILE_MENTIONS"], "1");
    let guard = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        .as_str()
        .unwrap();
    assert!(
        guard.contains(" guard --rules ") && guard.ends_with("|| exit 2"),
        "{guard}"
    );
    assert_eq!(
        settings["env"]["TMPPREFIX"],
        format!("{}/zsh", tmp.display())
    );
    // githost is reachable from the session's sandbox (the first real run's git failed at connect).
    let hostport = fake.url.trim_start_matches("http://").to_string();
    // And githostd's helper, through the sandbox's proxy, where it's on loopback as here.
    let helper = std::fs::read_to_string(r.home.join("helper-addr")).unwrap();
    assert_eq!(
        settings["sandbox"]["network"]["allowedDomains"],
        json!([hostport, helper.trim_start_matches("tcp:")])
    );
    assert_eq!(settings["sandbox"]["network"]["allowLocalBinding"], true);
    let env = settings["env"].as_object().unwrap();
    assert!(
        !env.contains_key("CLAUDE_CONFIG_DIR") && env.keys().all(|k| !k.contains("OAUTH")),
        "{env:?}"
    );
    // What the session's shell saw: its own, not the daemon's.
    let seen = std::fs::read_to_string(folder.join("env-seen.txt")).unwrap();
    assert!(
        !seen.contains("/leak"),
        "the daemon's environment reached the session: {seen}"
    );
    assert!(
        seen.contains(&format!("TMPDIR={}\n", tmp.display())),
        "{seen}"
    );
    assert!(seen.contains("\nAI_AGENT=\n"), "{seen}");
    assert!(seen.contains("\nPROGRAM_BROWSER=\n"), "{seen}");
    assert!(
        !settings.to_string().contains("tok-"),
        "a token was written into the session's settings"
    );
    let roster: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
            .unwrap();
    let row = &roster[0];
    assert_eq!(row["sessionId"], native.as_str());
    assert!(
        row["prompt"]
            .as_str()
            .unwrap()
            .contains("Your goal: work#1.")
            && row["prompt"]
                .as_str()
                .unwrap()
                .contains("From owner, who started you:\n> Fix the thing."),
        "{row}"
    );
    assert_eq!(row["flags"]["noChrome"], true);
    // On a person's computer, with no mode set, it's started in acceptEdits.
    assert_eq!(row["flags"]["permissionMode"], "acceptEdits");

    // Asleep: what it left running was stopped, with a record.
    let swept = records(&r)
        .into_iter()
        .find(|v| v["state"] == "asleep")
        .unwrap();
    let pids: Vec<i32> = swept["swept"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["pid"].as_i64().unwrap() as i32)
        .collect();
    assert!(!pids.is_empty(), "nothing swept: {swept}");
    assert!(
        swept["swept"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["command"].as_str().unwrap().contains("sleep 300")),
        "{swept}"
    );
    // A slow machine takes a moment to deliver the kill.
    for _ in 0..100 {
        if pids.iter().all(|p| !alive(*p)) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(
        pids.iter().all(|p| !alive(*p)),
        "leftover still running: {pids:?}"
    );

    // Its transcript reached githost, and it shows the MCP connection got its token.
    let t = String::from_utf8(
        fake.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-alice-1")
            .cloned()
            .unwrap_or_default(),
    )
    .unwrap();
    assert!(
        t.contains("\"type\":\"mcp\"") && t.contains("\"ok\":true"),
        "transcript: {t}"
    );

    // The agent made its folder a repository of its own, as agents do (`git init`, or a clone into
    // `.`): trust in the agents' root no longer covers it, and Claude Code refuses an untrusted one.
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&folder)
            .status()
            .unwrap()
            .success()
    );
    // Wake: resumed by full id, and the MCP came back (no wake-check warning).
    fake.push_job(json!({ "id": "j2", "kind": "wake", "agent": { "login": "alice" }, "session": "s-alice-1" }));
    let a = ack_of(&fake, "j2", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-alice-1/state" && c.2["state"] == "running"
    });
    let t_len = |f: &Fake| {
        f.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-alice-1")
            .map(|v| {
                String::from_utf8_lossy(v)
                    .matches("\"type\":\"mcp\"")
                    .count()
            })
            .unwrap_or(0)
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while t_len(&fake) < 2 && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    assert_eq!(t_len(&fake), 2, "the woken session didn't connect to MCP");
    std::fs::remove_dir_all(folder.join(".git")).unwrap();

    // Stop: the unpushed work is on ended/alice/<time>.
    fake.push_job(json!({ "id": "j3", "kind": "stop", "agent": { "login": "alice" }, "session": "s-alice-1", "by": "owner" }));
    let a = ack_of(&fake, "j3", 60);
    assert_eq!(a["ok"], true, "{a}");
    let kept = &a["kept"][0];
    assert_eq!(kept["repo"], "work", "{a}");
    assert_eq!(kept["result"], "kept", "{a}");
    let branch = kept["ref"].as_str().unwrap();
    assert!(branch.starts_with("ended/alice/20"), "{branch}");
    assert_eq!(
        git(
            &bare,
            &["show", &format!("refs/heads/{branch}:scratch.txt")]
        ),
        "not committed"
    );
    let msg = git(
        &bare,
        &["log", "-1", "--format=%B", &format!("refs/heads/{branch}")],
    );
    assert!(msg.contains("Session s-alice-1 stopped by owner."), "{msg}");
    assert_eq!(
        git(
            &bare,
            &[
                "log",
                "-1",
                "--format=%an <%ae>",
                &format!("refs/heads/{branch}")
            ]
        ),
        "Alice <7+alice@noreply.githost.test>"
    );
    assert!(
        fake.state
            .0
            .lock()
            .unwrap()
            .finals
            .contains(&"s-alice-1".to_string()),
        "transcript not closed"
    );

    // Started again after the stop: a new session continues the stopped one's conversation in
    // its folder, launched with the old settings paths, which now carry the new session's token.
    fake.push_job(json!({ "id": "j3r", "kind": "resume", "agent": { "login": "alice", "name": "Alice", "email": "7+alice@noreply.githost.test" }, "session": "s-alice-2", "resumes": "s-alice-1", "native_id": native, "message": "Carry on.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j3r", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["resumed"], true, "{a}");
    assert_eq!(a["native_id"].as_str(), Some(native.as_str()), "{a}");
    assert!(
        folder.join("work/scratch.txt").exists(),
        "the folder isn't as it was left"
    );
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-alice-2/state" && c.2["state"] == "asleep"
    });
    let t2 = |f: &Fake| {
        f.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-alice-2")
            .map(|v| String::from_utf8_lossy(v).to_string())
            .unwrap_or_default()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while !t2(&fake).contains("done for now") && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let t = t2(&fake);
    assert!(
        t.contains("who started you again:\\n> Carry on."),
        "the resume's prompt: {t}"
    );
    assert!(
        !t.contains("Fix the thing."),
        "the stopped session's transcript was sent again: {t}"
    );
    assert!(
        t.contains("\"type\":\"mcp\",\"server\":\"githost\",\"ok\":true"),
        "the resumed session's MCP got no token: {t}"
    );
    fake.push_job(json!({ "id": "j3s", "kind": "stop", "agent": { "login": "alice" }, "session": "s-alice-2", "by": "owner" }));
    let a = ack_of(&fake, "j3s", 60);
    assert_eq!(a["ok"], true, "{a}");

    // And again: however many sessions continue it, Claude Code starts the conversation with the
    // first one's paths, and won't start where they're missing.
    fake.push_job(json!({ "id": "j3t", "kind": "resume", "agent": { "login": "alice", "name": "Alice", "email": "7+alice@noreply.githost.test" }, "session": "s-alice-2b", "resumes": "s-alice-2", "native_id": native, "message": "Once more.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j3t", 60);
    assert_eq!(a["resumed"], true, "{a}");
    assert!(
        r.home.join("sessions/s-alice-1/settings.json").exists(),
        "the conversation's own settings are missing"
    );
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-alice-2b/state" && c.2["state"] == "asleep"
    });
    fake.push_job(json!({ "id": "j3u", "kind": "stop", "agent": { "login": "alice" }, "session": "s-alice-2b", "by": "owner" }));
    assert_eq!(ack_of(&fake, "j3u", 60)["ok"], true);

    // A resume this runner can't do starts fresh in the same folder, and says why.
    fake.push_job(json!({ "id": "j3x", "kind": "resume", "agent": { "login": "alice" }, "session": "s-alice-3", "resumes": "s-alice-2b", "native_id": "00000000-0000-4000-8000-000000000000", "by": "owner" }));
    let a = ack_of(&fake, "j3x", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["resumed"], false, "{a}");
    assert!(
        a["why"].as_str().unwrap().starts_with("no conversation"),
        "{a}"
    );
    assert_ne!(a["native_id"].as_str(), Some(native.as_str()), "{a}");
    fake.push_job(json!({ "id": "j3y", "kind": "stop", "agent": { "login": "alice" }, "session": "s-alice-3", "by": "owner" }));
    assert_eq!(ack_of(&fake, "j3y", 60)["ok"], true);

    // Retire: the folder is removed, with a record.
    fake.push_job(
        json!({ "id": "j4", "kind": "retire", "agent": { "login": "alice" }, "by": "owner" }),
    );
    let a = ack_of(&fake, "j4", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(a["reclaimed"]["bytes"].as_u64().unwrap() > 0, "{a}");
    assert!(!folder.exists());

    // The reconcile reported to githost.
    let rep = fake.wait_call(10, |c| c.1 == "/api/runner/report");
    assert!(rep.2["disk_free"].as_u64().is_some(), "{rep:?}");
}

#[test]
fn a_session_keeps_its_guard_and_credential_through_an_upgrade_of_githostd() {
    // As Homebrew lays it out: a folder for each version, and a link to the one that's installed.
    // Not under /tmp/claude, as `home` may be: agents can write there, so a link in it isn't used.
    let brew = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("brew-{}", std::process::id()));
    let version = |v: &str| {
        let at = brew.join("Cellar/githostd").join(v).join("bin/githostd");
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::copy(env!("CARGO_BIN_EXE_githostd"), &at).unwrap();
        at
    };
    let link = brew.join("githostd");
    std::os::unix::fs::symlink(version("1"), &link).unwrap();

    let fake = Fake::start();
    fake.agent("ivy", "unused-until-minted");
    let url = fake.repo("work");
    let r = start_program(&link, home(), &fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/ivy")).unwrap();
    std::fs::write(
        r.home.join("agents/ivy/.fake-claude.json"),
        json!({ "idleMs": 60000 }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": "ivy", "name": "Ivy", "email": "9+ivy@noreply.githost.test" }, "session": "s-ivy-1", "goal": { "repo": "work", "number": 1 }, "message": "Go.", "by": "owner", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");

    // The upgrade, with the old githostd still running and its session at work.
    let new = version("2");
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(new, &link).unwrap();
    std::fs::remove_dir_all(brew.join("Cellar/githostd/1")).unwrap();

    let settings: serde_json::Value = serde_json::from_slice(
        &std::fs::read(r.home.join("sessions/s-ivy-1/settings.json")).unwrap(),
    )
    .unwrap();
    let guard = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        .as_str()
        .unwrap();
    let asked = |file: PathBuf| {
        let mut c = Command::new("sh")
            .args(["-c", guard])
            .stdin(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let call = json!({ "tool_name": "Read", "tool_input": { "file_path": file }, "cwd": r.home.join("agents/ivy") });
        std::io::Write::write_all(&mut c.stdin.take().unwrap(), call.to_string().as_bytes())
            .unwrap();
        c.wait().unwrap().code()
    };
    assert_eq!(
        asked(r.home.join("agents/ivy/notes.md")),
        Some(0),
        "{guard}"
    );
    assert_eq!(asked(r.home.join("runner-token")), Some(2), "{guard}");

    // Its git's helper is the last of the credential helpers in its environment.
    let env = settings["env"].as_object().unwrap();
    let helper = env
        .values()
        .filter_map(|v| v.as_str())
        .find(|v| v.contains(" credential --socket "))
        .unwrap();
    let mut c = Command::new("sh")
        .args(["-c", &format!("{} get", helper.trim_start_matches('!'))])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let (scheme, host) = fake.url.split_once("://").unwrap();
    std::io::Write::write_all(
        &mut c.stdin.take().unwrap(),
        format!("protocol={scheme}\nhost={host}\n\n").as_bytes(),
    )
    .unwrap();
    let out = c.wait_with_output().unwrap();
    assert!(
        String::from_utf8_lossy(&out.stdout).contains("password="),
        "{helper}: {}",
        out.status
    );
    drop(r);
    std::fs::remove_dir_all(&brew).unwrap();
}

#[test]
fn a_wake_that_loses_the_mcp_is_reported_and_a_copy_is_followed() {
    let fake = Fake::start();
    fake.agent("bob", "x");
    let r = start_runner(
        &fake,
        json!({ "wake_check_secs": 3 }),
        json!({ "resumeCopy": true }),
    );
    std::fs::create_dir_all(r.home.join("agents/bob")).unwrap();
    std::fs::write(
        r.home.join("agents/bob/.fake-claude.json"),
        json!({ "idleMs": 800 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "b1", "kind": "start", "agent": { "login": "bob" }, "session": "s-bob-1", "transcripts": false }),
    );
    let a = ack_of(&fake, "b1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let first = a["native_id"].as_str().unwrap().to_string();
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-bob-1/state" && c.2["state"] == "asleep"
    });

    // Resume continues as a copy under a new id (Claude Code prints a `note:` line), and this
    // time the session never asks for its token.
    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "resumeCopy": true, "skipMcp": true }).to_string(),
    )
    .unwrap();
    std::fs::write(
        r.home.join("agents/bob/.fake-claude.json"),
        json!({ "idleMs": 20000 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "b2", "kind": "wake", "agent": { "login": "bob" }, "session": "s-bob-1" }),
    );
    let a = ack_of(&fake, "b2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_ne!(
        a["native_id"].as_str().unwrap(),
        first,
        "the copy's id wasn't followed"
    );
    let w = fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-bob-1/state"
            && c.2["why"]
                .as_str()
                .map(|w| w.contains("hasn't asked for its token"))
                .unwrap_or(false)
    });
    assert!(
        w.2["why"]
            .as_str()
            .unwrap()
            .contains("resume_repeats_flags"),
        "{w:?}"
    );

    // Stop it; nothing to keep (no repositories), and the folder stays for a later start.
    fake.push_job(
        json!({ "id": "b3", "kind": "stop", "agent": { "login": "bob" }, "session": "s-bob-1" }),
    );
    let a = ack_of(&fake, "b3", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(r.home.join("agents/bob").exists());
    // Its program turned transcripts off: nothing went up, through sleep, wake and stop.
    assert!(
        fake.calls("/api/runner/sessions/s-bob-1/transcript")
            .is_empty(),
        "a transcript went up for a session whose program said off"
    );
}

#[test]
fn a_finished_session_sleeps_once_idle_but_not_during_a_long_tool_call() {
    // Claude Code keeps a finished background session's process for about an hour; githostd
    // stops it once the harness says it isn't working and its transcript has been quiet a while.
    // A long tool call is quiet too, but the harness says it's working, so it runs on.
    let fake = Fake::start();
    fake.agent("dora", "x");
    let r = start_runner(&fake, json!({ "idle_sleep_secs": 2 }), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    std::fs::write(
        r.home.join("agents/dora/.fake-claude.json"),
        json!({ "busyMs": 7000, "stayAlive": true }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dora" }, "session": "s-dora-1" }),
    );
    let a = ack_of(&fake, "d1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let started = std::time::Instant::now();
    let asleep = fake.wait_call(40, |c| {
        c.1 == "/api/runner/sessions/s-dora-1/state" && c.2["state"] == "asleep"
    });
    assert!(
        started.elapsed() >= std::time::Duration::from_secs(6),
        "it was put to sleep during its 7 s tool call ({:?})",
        started.elapsed()
    );
    let _ = asleep;
    let roster: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
            .unwrap();
    let row = &roster[0];
    assert_eq!(row["state"], "stopped", "githostd didn't stop it: {row}");
    assert!(
        row["pid"].is_null(),
        "the finished process is still there: {row}"
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !records(&r)
        .iter()
        .any(|x| x["session"] == "s-dora-1" && x["state"] == "asleep")
    {
        assert!(std::time::Instant::now() < deadline, "no asleep record");
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

#[test]
fn a_woken_session_isnt_put_back_to_sleep_for_how_long_it_slept() {
    let fake = Fake::start();
    fake.agent("dora", "x");
    let r = start_runner(&fake, json!({ "idle_sleep_secs": 12 }), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    std::fs::write(
        r.home.join("agents/dora/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dora" }, "session": "s-dora-1" }),
    );
    assert_eq!(ack_of(&fake, "d1", 60)["ok"], true);
    let slept = |fake: &Fake| {
        fake.calls("/api/runner/sessions/s-dora-1/state")
            .iter()
            .filter(|c| c.2["state"] == "asleep")
            .count()
    };
    let wait_slept = |n: usize| {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(40);
        while slept(&fake) < n {
            assert!(std::time::Instant::now() < deadline, "it didn't sleep");
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    };
    wait_slept(1);
    // Its conversation was last written before it slept. Woken, it has as long as any to begin.
    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "resumeQuiet": true }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d2", "kind": "wake", "agent": { "login": "dora" }, "session": "s-dora-1" }),
    );
    assert_eq!(ack_of(&fake, "d2", 60)["ok"], true);
    let woke = std::time::Instant::now();
    wait_slept(2);
    assert!(
        woke.elapsed() >= std::time::Duration::from_secs(11),
        "put back to sleep {:?} after it woke",
        woke.elapsed()
    );
}

/// Claude Code keeps a background session's options in a record of its own. Should that be lost, a
/// resume brings back neither githost's MCP server nor the plugin, so nothing keeps the budget.
#[test]
fn a_session_with_a_budget_that_woke_without_the_plugin_is_stopped() {
    let fake = Fake::start();
    fake.agent("dora", "x");
    let plugin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins/githost");
    let r = start_runner(
        &fake,
        // Long enough for the first start's plugin to ask for its token on a loaded machine (at 3 s
        // the full suite sometimes took longer, so the start counted as without the plugin, and
        // the wake below was refused "Renew it").
        json!({ "plugin_dir": plugin, "wake_check_secs": 15 }),
        json!({}),
    );
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    let script = r.home.join("agents/dora/.fake-claude.json");
    std::fs::write(&script, json!({ "idleMs": 500 }).to_string()).unwrap();
    let job = |id: &str, kind: &str| json!({ "id": id, "kind": kind, "agent": { "login": "dora", "budget": true }, "session": "s-dora-1" });
    let asleep = |c: &(String, String, serde_json::Value)| {
        c.1 == "/api/runner/sessions/s-dora-1/state" && c.2["state"] == "asleep"
    };
    fake.push_job(job("d1", "start"));
    assert_eq!(ack_of(&fake, "d1", 60)["ok"], true);
    fake.wait_call(60, asleep);
    // The start came with the plugin: what the wake below rests on.
    let records = std::fs::read_to_string(r.home.join("records.jsonl")).unwrap_or_default();
    assert!(
        !records.contains("hasn't asked for its token"),
        "the first start's plugin didn't ask for its token in time: {records}"
    );

    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "skipMcp": true }).to_string(),
    )
    .unwrap();
    std::fs::write(&script, json!({ "busyMs": 60000 }).to_string()).unwrap();
    fake.state.0.lock().unwrap().calls.clear();
    fake.push_job(job("d2", "wake"));
    let a = ack_of(&fake, "d2", 60);
    assert_eq!(a["ok"], true, "{a}");
    // Stopped though it's in the middle of a turn, and not woken into the same again.
    fake.wait_call(90, asleep);
    fake.push_job(job("d3", "wake"));
    let a = ack_of(&fake, "d3", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(a["error"].as_str().unwrap().contains("Renew it"), "{a}");
}

/// The plugin reports a session's use in batches, from inside it: stopped from outside, the turns
/// since its last report would go with it. What it noted is sent once the session is gone, on the
/// session's own token, each report as noted; a note for another session isn't.
#[test]
fn a_session_stopped_from_outside_has_what_its_plugin_noted_counted() {
    let fake = Fake::start();
    fake.agent("erin", "x");
    let r = start_runner(&fake, json!({ "plugin_dir": plugin() }), json!({}));
    let work = r.home.join("agents/erin");
    std::fs::create_dir_all(&work).unwrap();
    let turn = |id: &str| json!({ "turn": id, "state": "working", "at": "2026-12-16T09:00:00Z", "usage": [{ "model": "claude-opus-5-5", "requests": 1, "input_tokens": 1, "output_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "ephemeral_1h_input_tokens": 0 }] });
    let job = |id: &str, kind: &str, session: &str| json!({ "id": id, "kind": kind, "agent": { "login": "erin", "budget": true }, "session": session });
    let usage =
        |fake: &Fake, session: &str| fake.calls(&format!("/api/v3/user/sessions/{session}/usage"));

    for (session, noted_for, sent) in [("s-erin-1", "s-erin-1", 2), ("s-erin-2", "s-erin-9", 0)] {
        std::fs::write(
            work.join(".fake-claude.json"),
            json!({
                "busyMs": 120000,
                "uncounted": { "session": noted_for, "at": "2026-12-16T09:00:00Z", "reports": [[turn("a"), turn("b")], [turn("c")], []] },
            })
            .to_string(),
        )
        .unwrap();
        fake.push_job(job(&format!("{session}-start"), "start", session));
        assert_eq!(ack_of(&fake, &format!("{session}-start"), 60)["ok"], true);
        let note = r.home.join("sessions").join(session).join("uncounted.json");
        let until = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !note.exists() {
            assert!(
                std::time::Instant::now() < until,
                "the plugin never noted anything"
            );
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        // Mid-turn, nothing reported yet: stopped from outside.
        fake.push_job(job(&format!("{session}-stop"), "stop", session));
        let a = ack_of(&fake, &format!("{session}-stop"), 60);
        assert_eq!(a["ok"], true, "{a}");
        assert_eq!(a["uncounted"]["reports"], sent, "{a}");
        let calls = usage(&fake, session);
        assert_eq!(calls.len(), sent, "{calls:?}");
        if sent > 0 {
            let ids: Vec<_> = calls
                .iter()
                .flat_map(|c| {
                    c.2["turns"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|t| t["turn"].clone())
                })
                .collect();
            assert_eq!(ids, [json!("a"), json!("b"), json!("c")]);
        }
    }
}

#[test]
fn a_stop_is_done_only_once_the_session_is_gone() {
    let fake = Fake::start();
    fake.agent("dora", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    std::fs::write(
        r.home.join("agents/dora/.fake-claude.json"),
        json!({ "busyMs": 120000 }).to_string(),
    )
    .unwrap();
    let knobs = |k: serde_json::Value| {
        std::fs::write(r.home.join("claude/fake/knobs.json"), k.to_string()).unwrap();
    };
    let job = |id: &str, kind: &str, session: &str| json!({ "id": id, "kind": kind, "agent": { "login": "dora" }, "session": session });
    let pid = || {
        let roster: serde_json::Value =
            serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
                .unwrap();
        roster.as_array().unwrap().last().unwrap()["pid"].as_i64()
    };

    // `claude stop` fails, in the middle of a turn: the session is ended all the same.
    fake.push_job(job("s1", "start", "s-1"));
    assert_eq!(ack_of(&fake, "s1", 60)["ok"], true);
    let p = pid().expect("running") as i32;
    knobs(json!({ "failStop": true }));
    fake.push_job(job("s2", "stop", "s-1"));
    let a = ack_of(&fake, "s2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(!alive(p), "said stopped, and process {p} is still there");

    // One that can't be ended isn't said to be, and is still this runner's to stop.
    knobs(json!({}));
    fake.push_job(job("s3", "start", "s-2"));
    let a = ack_of(&fake, "s3", 60);
    assert_eq!(a["ok"], true, "{a}");
    knobs(json!({ "failStop": true, "neverGone": true }));
    fake.push_job(job("s4", "stop", "s-2"));
    let a = ack_of(&fake, "s4", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(
        a["error"].as_str().unwrap().contains("still running"),
        "{a}"
    );
    knobs(json!({}));
    fake.push_job(job("s5", "stop", "s-2"));
    let a = ack_of(&fake, "s5", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert!(a["note"].is_null(), "it had been let go: {a}");

    // What a session starts as it's ended is stopped too.
    let work = r.home.join("agents/dora");
    std::fs::write(
        work.join(".fake-claude.json"),
        json!({
            "stayAlive": true,
            "lastAct": ["/bin/sh", "-c", "echo $$ > late.tmp; mv late.tmp late.pid; exec sleep 300"],
        })
        .to_string(),
    )
    .unwrap();
    fake.push_job(job("s6", "start", "s-3"));
    assert_eq!(ack_of(&fake, "s6", 60)["ok"], true);
    let idle = || -> Option<bool> {
        let roster = std::fs::read(r.home.join("claude/fake/roster.json")).ok()?;
        let rows: serde_json::Value = serde_json::from_slice(&roster).ok()?;
        Some(rows.as_array()?.last()?["status"] == "idle")
    };
    let until = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while idle() != Some(true) {
        assert!(std::time::Instant::now() < until, "its turn never ended");
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    knobs(json!({ "failStop": true }));
    fake.push_job(job("s7", "stop", "s-3"));
    let a = ack_of(&fake, "s7", 60);
    assert_eq!(a["ok"], true, "{a}");
    let late: i32 = std::fs::read_to_string(work.join("late.pid"))
        .expect("it started something as it ended")
        .trim()
        .parse()
        .unwrap();
    assert!(!alive(late), "process {late} is still there: {a}");
}

#[test]
fn refuses_to_start_on_a_full_disk_or_past_capacity() {
    let fake = Fake::start();
    fake.agent("carol", "x");
    let r = start_runner(
        &fake,
        json!({ "min_free_bytes": u64::MAX / 2, "capacity": 1 }),
        json!({}),
    );
    fake.push_job(json!({ "id": "c1", "kind": "start", "agent": { "login": "carol" }, "session": "s-carol-1" }));
    let a = ack_of(&fake, "c1", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(
        a["error"].as_str().unwrap().contains("disk is nearly full"),
        "{a}"
    );
    fake.push_job(json!({ "id": "c2", "kind": "start", "agent": { "login": "../escape" }, "session": "s-carol-2" }));
    let a = ack_of(&fake, "c2", 60);
    assert_eq!(a["ok"], false, "{a}");
    drop(r);
}

#[cfg(target_os = "linux")]
#[test]
fn no_agent_starts_where_claude_codes_sandbox_cant() {
    let fake = Fake::start();
    let r = start_runner(&fake, json!({}), json!({ "bwrap": "refuses" }));
    fake.agent("ada", "unused-until-minted");
    fake.push_job(json!({
        "id": "j1", "kind": "start", "session": "s1", "message": "Hello.", "by": "owner",
        "agent": { "login": "ada", "name": "ada", "email": "1+ada@noreply.githost.test" }, "repos": []
    }));
    let a = ack_of(&fake, "j1", 30);
    assert_eq!(a["ok"], false, "{a}");
    let why = a["error"].as_str().unwrap();
    assert!(
        why.contains("can't start") && why.contains("uid map"),
        "{why}"
    );
    assert!(
        records(&r)
            .iter()
            .any(|x| x["warning"].as_str().is_some_and(|w| w.contains("uid map"))),
        "said as githostd starts too"
    );
}

/// Without githost's plugin nothing counts what a session spends or stops it, so an agent that has
/// a budget isn't run at all, and the job says what to do about it. One without a budget is.
#[test]
fn an_agent_with_a_budget_runs_only_with_the_plugin() {
    let start = |id: &str, budget: bool| json!({ "id": id, "kind": "start", "agent": { "login": "dora", "budget": budget }, "session": format!("s-{id}") });
    let refused = |a: &serde_json::Value, why: &str| {
        assert_eq!(a["ok"], false, "{a}");
        let e = a["error"].as_str().unwrap();
        assert!(e.contains("dora has a budget") && e.contains(why), "{e}");
    };
    let keeps =
        |fake: &Fake| fake.wait_call(30, |c| c.1 == "/api/runner/report").2["budgets"].clone();

    // Without the plugin, githost hears at once that this runner can't keep a budget.
    let fake = Fake::start();
    fake.agent("dora", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    assert_eq!(keeps(&fake), false);
    fake.push_job(start("d1", true));
    refused(&ack_of(&fake, "d1", 60), "has no `plugin_dir`");
    drop(r);

    // Nor does a folder with no plugin in it, another plugin's, or a relative path, which Claude
    // Code would look for in the agent's folder.
    let other = home();
    std::fs::create_dir_all(other.join(".claude-plugin")).unwrap();
    std::fs::write(
        other.join(".claude-plugin/plugin.json"),
        r#"{ "name": "other" }"#,
    )
    .unwrap();
    for (id, dir, why) in [
        ("d2", json!(home()), "has no plugin in it"),
        ("d3", json!(other), "isn't githost's plugin"),
        ("d4", json!("plugins/githost"), "isn't an absolute path"),
    ] {
        let r = start_runner(&fake, json!({ "plugin_dir": dir }), json!({}));
        fake.push_job(start(id, true));
        refused(&ack_of(&fake, id, 60), why);
        drop(r);
    }

    fake.state.0.lock().unwrap().calls.clear();
    let r = start_runner(&fake, json!({ "plugin_dir": plugin() }), json!({}));
    assert_eq!(keeps(&fake), true);
    fake.push_job(start("d5", true));
    let a = ack_of(&fake, "d5", 60);
    assert_eq!(a["ok"], true, "{a}");
    drop(r);
}

fn plugin() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins/githost")
}

/// A session started without the plugin doesn't get it by being resumed, so setting `plugin_dir`
/// afterwards isn't enough for an agent with a budget: its session has to be a new one.
#[test]
fn a_session_started_without_the_plugin_isnt_woken_once_its_agent_has_a_budget() {
    let fake = Fake::start();
    fake.agent("dora", "x");
    let job = |id: &str, kind: &str, session: &str, budget: bool| json!({ "id": id, "kind": kind, "agent": { "login": "dora", "budget": budget }, "session": session });
    let asleep = |fake: &Fake, session: &str| {
        let path = format!("/api/runner/sessions/{session}/state");
        fake.wait_call(30, |c| c.1 == path && c.2["state"] == "asleep");
    };
    let mut r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dora")).unwrap();
    std::fs::write(
        r.home.join("agents/dora/.fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(job("w1", "start", "s-w1", false));
    let native = ack_of(&fake, "w1", 60)["native_id"].clone();
    asleep(&fake, "s-w1");

    // The runner is given the plugin, and the agent a budget.
    unsafe { libc::kill(r.child.id() as i32, libc::SIGTERM) };
    let _ = r.child.wait();
    let home = r.home.clone();
    r.home = PathBuf::from("/nonexistent-kept-for-the-restart");
    let r = start_runner_in(home, &fake, json!({ "plugin_dir": plugin() }), json!({}));
    fake.push_job(job("w2", "wake", "s-w1", true));
    let a = ack_of(&fake, "w2", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(a["error"].as_str().unwrap().contains("Renew it"), "{a}");

    // Stopped and started again: the same conversation would come back without the plugin, so it
    // starts fresh in its folder, and says why.
    fake.push_job(job("w3", "stop", "s-w1", true));
    assert_eq!(ack_of(&fake, "w3", 60)["ok"], true);
    let mut again = job("w4", "resume", "s-w4", true);
    again["resumes"] = json!("s-w1");
    again["native_id"] = native.clone();
    fake.push_job(again);
    let a = ack_of(&fake, "w4", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["resumed"], false, "{a}");
    assert!(
        a["why"]
            .as_str()
            .unwrap()
            .contains("without githost's plugin"),
        "{a}"
    );
    assert_ne!(a["native_id"], native, "{a}");

    // That one has the plugin, so it sleeps and wakes as any other, and resumes after a stop.
    asleep(&fake, "s-w4");
    fake.push_job(job("w5", "wake", "s-w4", true));
    let a = ack_of(&fake, "w5", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.push_job(job("w6", "stop", "s-w4", true));
    assert_eq!(ack_of(&fake, "w6", 60)["ok"], true);
    let mut last = job("w7", "resume", "s-w7", true);
    last["resumes"] = json!("s-w4");
    last["native_id"] = a["native_id"].clone();
    fake.push_job(last);
    let a = ack_of(&fake, "w7", 60);
    assert_eq!(a["resumed"], true, "{a}");
    drop(r);
}

/// What refuses a new session is asked before the old one is ended. On a computer whose Claude Code has
/// since become too old to keep an agent to its own files, the agent goes on in the session it has.
#[test]
fn a_renewal_refused_for_an_old_claude_code_leaves_the_session_running() {
    let fake = Fake::start();
    fake.agent("dana", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dana")).unwrap();
    std::fs::write(
        r.home.join("agents/dana/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dana" }, "session": "s-dana-1" }),
    );
    assert_eq!(ack_of(&fake, "d1", 60)["ok"], true);

    std::fs::create_dir_all(r.home.join("claude/fake")).unwrap();
    std::fs::write(r.home.join("claude/fake/version"), "2.1.0").unwrap();
    fake.push_job(
        json!({ "id": "d2", "kind": "fresh", "agent": { "login": "dana" }, "session": "s-dana-2", "ends": "s-dana-1" }),
    );
    let a = ack_of(&fake, "d2", 60);
    assert_eq!(a["ok"], false, "{a}");
    assert!(a["error"].as_str().unwrap().contains("2.1.0"), "{a}");
    assert!(a.get("ended").is_none(), "{a}");
    let st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("state.json")).unwrap()).unwrap();
    assert_eq!(st["sessions"]["s-dana-1"]["state"], "running", "{st}");
}

/// A renewal done here whose answer githost never heard. Asked for work first, githost would give up
/// on a job long unanswered: it would put back the session that ended, and have the new one stopped.
#[test]
fn a_lost_answer_is_given_again_before_any_more_work_is_asked_for() {
    const TAKE: &str = "/api/runner/jobs/take";
    let fake = Fake::start();
    fake.agent("dana", "x");
    let mut r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dana")).unwrap();
    std::fs::write(
        r.home.join("agents/dana/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    let ack = |id: &str| format!("/api/runner/jobs/{id}/ack");
    let lose = |id: &str| {
        let mut g = fake.state.0.lock().unwrap();
        g.lose_acks.insert(id.into());
    };
    let heard = |id: &str| {
        fake.state.0.lock().unwrap().lose_acks.remove(id);
        ack_heard(&fake, id)
    };
    // Between the first time an answer was lost and the time it was heard, nothing was asked for.
    let took_nothing = |id: &str| {
        let g = fake.state.0.lock().unwrap();
        let at = |m: &str| {
            g.calls
                .iter()
                .position(|c| c.0 == m && c.1 == ack(id))
                .unwrap()
        };
        let between = &g.calls[at("LOST")..at("POST")];
        assert!(between.iter().all(|c| c.1 != TAKE), "{between:?}");
    };
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dana" }, "session": "s-dana-1" }),
    );
    assert_eq!(ack_of(&fake, "d1", 60)["ok"], true);

    // The connection drops as the renewal is answered.
    lose("d2");
    fake.push_job(
        json!({ "id": "d2", "kind": "fresh", "agent": { "login": "dana" }, "session": "s-dana-2", "ends": "s-dana-1" }),
    );
    let tries = |id: &str| {
        let g = fake.state.0.lock().unwrap();
        g.calls
            .iter()
            .filter(|c| c.0 == "LOST" && c.1 == ack(id))
            .count()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while tries("d2") < 2 {
        assert!(std::time::Instant::now() < deadline, "not given again");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let a = heard("d2");
    assert_eq!(
        (&a["ok"], &a["ended"]["ok"]),
        (&json!(true), &json!(true)),
        "{a}"
    );
    took_nothing("d2");

    // It drops again, and githostd restarts before githost is back.
    lose("d3");
    fake.push_job(
        json!({ "id": "d3", "kind": "fresh", "agent": { "login": "dana" }, "session": "s-dana-3", "ends": "s-dana-2" }),
    );
    fake.wait_call(60, |c| c.0 == "LOST" && c.1 == ack("d3"));
    unsafe { libc::kill(r.child.id() as i32, libc::SIGKILL) };
    let _ = r.child.wait();
    let home = std::mem::replace(
        &mut r.home,
        PathBuf::from("/nonexistent-kept-for-the-restart"),
    );
    let r2 = start_runner_in(home, &fake, json!({}), json!({}));
    let a = heard("d3");
    assert_eq!(
        (&a["ok"], &a["ended"]["ok"]),
        (&json!(true), &json!(true)),
        "{a}"
    );
    took_nothing("d3");
    // Heard, it's owed no longer.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let st: serde_json::Value =
            serde_json::from_slice(&std::fs::read(r2.home.join("state.json")).unwrap()).unwrap();
        if st["owed"] == json!({}) {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "{}", st["owed"]);
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// A person's computer stops with two agents running, githostd and Claude Code with it: one in the
/// middle of its turn, one at rest after answering. The githostd that starts next tells githost the
/// first was cut off by its machine (`machine-stopped`), so githost wakes it to carry on, and the
/// second only that it's asleep, so nothing wakes it for a turn it had finished.
#[test]
fn a_turn_its_computer_stopped_under_is_told_apart_from_an_agent_at_rest() {
    let fake = Fake::start();
    fake.agent("erin", "x");
    fake.agent("fern", "y");
    let mut r = start_runner(&fake, json!({}), json!({}));
    for (login, script) in [
        ("erin", json!({ "busyMs": 600_000 })),
        ("fern", json!({ "stayAlive": true })),
    ] {
        std::fs::create_dir_all(r.home.join("agents").join(login)).unwrap();
        std::fs::write(
            r.home.join("agents").join(login).join(".fake-claude.json"),
            script.to_string(),
        )
        .unwrap();
    }
    fake.push_job(
        json!({ "id": "e1", "kind": "start", "agent": { "login": "erin" }, "session": "s-erin" }),
    );
    fake.push_job(
        json!({ "id": "f1", "kind": "start", "agent": { "login": "fern" }, "session": "s-fern" }),
    );
    assert_eq!(ack_of(&fake, "e1", 60)["ok"], true);
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    let roster = |home: &Path| -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(home.join("claude/fake/roster.json")).unwrap())
            .unwrap()
    };
    // fern has answered and waits, its process still up; erin is still at work.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        let rows = roster(&r.home);
        let idle = rows.as_array().unwrap().iter().any(|x| {
            x["cwd"].as_str().is_some_and(|c| c.ends_with("/fern")) && x["status"] == "idle"
        });
        if idle {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "fern never answered: {rows}"
        );
        std::thread::sleep(std::time::Duration::from_millis(100));
    }

    // The computer stops: githostd and both sessions' processes go at once.
    unsafe { libc::kill(r.child.id() as i32, libc::SIGKILL) };
    let _ = r.child.wait();
    for x in roster(&r.home).as_array().unwrap() {
        if let Some(pid) = x["pid"].as_i64() {
            unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        }
    }
    let home = std::mem::replace(
        &mut r.home,
        PathBuf::from("/nonexistent-kept-for-the-restart"),
    );
    let r2 = start_runner_in(home, &fake, json!({}), json!({}));
    // Its asleep: a running one may have been said before the stop.
    let told = |session: &str| {
        fake.wait_call(60, |c| {
            c.0 == "POST"
                && c.1 == format!("/api/runner/sessions/{session}/state")
                && c.2["state"] == "asleep"
        })
        .2
    };
    let erin = told("s-erin");
    assert_eq!(
        (&erin["state"], &erin["status"], &erin["cause"]),
        (
            &json!("asleep"),
            &json!("waiting"),
            &json!("machine-stopped")
        ),
        "{erin}"
    );
    assert!(erin.get("why").is_none(), "{erin}");
    let fern = told("s-fern");
    assert_eq!(fern["state"], "asleep", "{fern}");
    assert!(
        fern.get("cause").is_none() && fern.get("why").is_none(),
        "{fern}"
    );
    let st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r2.home.join("state.json")).unwrap()).unwrap();
    assert_eq!(
        (
            &st["sessions"]["s-erin"]["cut"],
            &st["sessions"]["s-fern"]["cut"]
        ),
        (&json!(true), &json!(false)),
    );
}

/// On a socket, githost hands what it holds unanswered the moment it's accepted. A job done here whose
/// answer was lost is answered then, before anything else handed runs, and isn't run again: at
/// githostd's start, and when the socket comes back.
#[test]
fn a_job_handed_again_as_the_socket_opens_is_answered_and_not_run_again() {
    let fake = Fake::start();
    fake.agent("dana", "x");
    let job = |id: &str, kind: &str, more: serde_json::Value| {
        let mut j =
            json!({ "id": id, "kind": kind, "agent": { "login": "dana", "budget": false } });
        for (k, v) in more.as_object().unwrap() {
            j[k] = v.clone();
        }
        j
    };
    let d1 = job("d1", "start", json!({ "session": "s-dana-1" }));
    let d2 = job("d2", "stop", json!({ "session": "s-dana-1" }));
    let d3 = job("d3", "start", json!({ "session": "s-dana-2" }));
    let d4 = job("d4", "stop", json!({ "session": "s-dana-2" }));
    let ack = |id: &str| format!("/api/runner/jobs/{id}/ack");
    let set = |f: &dyn Fn(&mut support::State)| {
        f(&mut fake.state.0.lock().unwrap());
        fake.state.1.notify_all();
    };
    // `first` was answered once, and before `next`, which came right behind it.
    let answered_once = |first: &str, next: &str| {
        ack_heard(&fake, next);
        let g = fake.state.0.lock().unwrap();
        let heard = |id: &str| -> Vec<usize> {
            let of = g.calls.iter().enumerate();
            of.filter(|(_, c)| c.0 == "POST" && c.1 == ack(id))
                .map(|(i, _)| i)
                .collect()
        };
        let (a, b) = (heard(first), heard(next));
        assert_eq!(a.len(), 1, "{first} was run again: {:?}", g.calls);
        assert!(a[0] < b[0], "{next} ran before {first} was answered");
    };

    let home = home();
    std::fs::create_dir_all(home.join("agents/dana")).unwrap();
    std::fs::write(
        home.join("agents/dana/.fake-claude.json"),
        json!({ "stayAlive": true }).to_string(),
    )
    .unwrap();
    set(&|g| {
        g.lose_acks.insert("d1".into());
        g.sockets.push_back(vec![d1.clone()]);
    });
    let mut r = start_runner_in(home, &fake, json!({}), json!({}));
    fake.wait_call(60, |c| c.0 == "LOST" && c.1 == ack("d1"));
    unsafe { libc::kill(r.child.id() as i32, libc::SIGKILL) };
    let _ = r.child.wait();

    // Started again.
    set(&|g| {
        g.lose_acks.clear();
        g.close = 1;
        g.sockets.push_back(vec![d1.clone(), d2.clone()]);
    });
    let home = std::mem::replace(
        &mut r.home,
        PathBuf::from("/nonexistent-kept-for-the-restart"),
    );
    let mut r2 = start_runner_in(home, &fake, json!({}), json!({}));
    answered_once("d1", "d2");

    // The socket drops, and comes back.
    set(&|g| {
        g.lose_acks.insert("d3".into());
        g.sockets.push_back(vec![d3.clone()]);
        g.close = 2;
    });
    fake.wait_call(60, |c| c.0 == "LOST" && c.1 == ack("d3"));
    set(&|g| {
        g.lose_acks.clear();
        g.sockets.push_back(vec![d3.clone(), d4.clone()]);
        g.close = 3;
    });
    answered_once("d3", "d4");
    assert_eq!(fake.state.0.lock().unwrap().accepted, 4);
    // Stopped, so every job it took is done: each ran once, the restart's included.
    set(&|g| g.close = 4);
    unsafe { libc::kill(r2.child.id() as i32, libc::SIGTERM) };
    let _ = r2.child.wait();
    let records = std::fs::read_to_string(r2.home.join("records.jsonl")).unwrap();
    let ran: Vec<String> = records
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|v| v["kind"].is_string())
        .filter_map(|v| v["job"].as_str().map(String::from))
        .collect();
    assert_eq!(ran, ["d1", "d2", "d3", "d4"]);
}

/// The job's answer, once githost has heard it.
fn ack_heard(fake: &Fake, job: &str) -> serde_json::Value {
    fake.wait_call(90, |c| {
        c.0 == "POST" && c.1 == format!("/api/runner/jobs/{job}/ack")
    })
    .2
}

#[test]
fn a_runner_that_lost_its_record_takes_back_asleep_sessions_from_githost() {
    let fake = Fake::start();
    fake.agent("dana", "x");
    let mut r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/dana")).unwrap();
    std::fs::write(
        r.home.join("agents/dana/.fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "d1", "kind": "start", "agent": { "login": "dana" }, "session": "s-dana-1" }),
    );
    let a = ack_of(&fake, "d1", 60);
    assert_eq!(a["ok"], true, "{a}");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-dana-1/state" && c.2["state"] == "asleep"
    });

    // The runner stops and its own record is lost; githost still has the session asleep.
    unsafe { libc::kill(r.child.id() as i32, libc::SIGTERM) };
    let _ = r.child.wait();
    std::fs::remove_file(r.home.join("state.json")).unwrap();
    let home = r.home.clone();
    r.home = PathBuf::from("/nonexistent-kept-for-the-restart");
    fake.state.0.lock().unwrap().calls.clear();
    // githost also has a session whose folder isn't here: it can't be resumed on this runner.
    fake.state.0.lock().unwrap().sessions.insert("s-erin-1".into(), json!({ "session": "s-erin-1", "agent": "erin", "state": "asleep", "native_id": "00000000-0000-4000-8000-000000000000" }));
    let r2 = start_runner_in(home, &fake, json!({}), json!({}));
    let rep = fake.wait_call(30, |c| c.1 == "/api/runner/report");
    let by: std::collections::BTreeMap<String, serde_json::Value> = rep.2["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["session"].as_str().unwrap().to_string(), s.clone()))
        .collect();
    assert_eq!(by["s-dana-1"]["state"], "asleep", "{rep:?}");
    assert_eq!(by["s-erin-1"]["state"], "ended", "{rep:?}");
    assert!(
        by["s-erin-1"]["why"].as_str().unwrap().contains("folder"),
        "{rep:?}"
    );

    // And it wakes with its conversation: resumed, not started fresh.
    fake.push_job(
        json!({ "id": "d2", "kind": "wake", "agent": { "login": "dana" }, "session": "s-dana-1" }),
    );
    let a = ack_of(&fake, "d2", 60);
    assert_eq!(a["ok"], true, "{a}");
    let roster: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r2.home.join("claude/fake/roster.json")).unwrap())
            .unwrap();
    assert_eq!(roster.as_array().unwrap().len(), 1, "{roster}");
    assert_eq!(roster[0]["runs"], 2, "{roster}");
}

#[test]
fn joins_with_a_runner_token_from_the_web_read_from_stdin() {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    let h = home();
    let join = |token: &str| {
        let mut c = Command::new(env!("CARGO_BIN_EXE_githostd"))
            .args(["join", "--host", &fake.url, "--home"])
            .arg(&h)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        c.stdin
            .take()
            .unwrap()
            .write_all(format!("{token}\n").as_bytes())
            .unwrap();
        c.wait_with_output().unwrap()
    };
    // A token githost doesn't accept writes nothing.
    let o = join("not-a-runner-token");
    assert!(!o.status.success());
    assert!(
        String::from_utf8_lossy(&o.stderr).contains("didn't accept"),
        "{o:?}"
    );
    assert!(!h.join("runner-token").exists());
    // The real one: checked, then saved readable only by this user, with githost's capacity.
    let o = join(&fake.runner_token);
    assert!(o.status.success(), "{o:?}");
    assert!(String::from_utf8_lossy(&o.stdout).contains("githostd run"));
    assert_eq!(
        std::fs::read_to_string(h.join("runner-token")).unwrap(),
        fake.runner_token
    );
    assert_eq!(
        std::fs::metadata(h.join("runner-token"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    let cfg: serde_json::Value =
        serde_json::from_slice(&std::fs::read(h.join("config.json")).unwrap()).unwrap();
    assert_eq!(cfg["host"], fake.url.as_str());
    assert_eq!(cfg["capacity"], 2);
    let _ = std::fs::remove_dir_all(&h);
}

#[test]
fn a_running_sessions_transcript_reaches_githost_once_its_turn_goes_quiet() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "idleMs": 30000 }).to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": { "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" }, "session": "s-finn-1" }));
    let a = ack_of(&fake, "f1", 60);
    assert_eq!(a["ok"], true, "{a}");
    // The turn's lines are written, then the file goes quiet while the session still runs: the
    // live tail has them within a few ticks, long before the session sleeps.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    let has_turn = |f: &Fake| {
        f.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-finn-1")
            .map(|t| String::from_utf8_lossy(t).contains("done for now"))
            .unwrap_or(false)
    };
    while !has_turn(&fake) && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    assert!(
        has_turn(&fake),
        "the turn's end didn't reach githost while the session ran"
    );
    assert!(
        !fake
            .calls("/api/runner/sessions/s-finn-1/state")
            .iter()
            .any(|c| c.2["state"] == "asleep"),
        "it went to sleep first"
    );
    fake.push_job(json!({ "id": "f2", "kind": "stop", "agent": { "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" }, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f2", 60)["ok"], true);
}

/// A turn that writes as it goes, in a session that stays up after it: what the turn wrote last
/// reaches githost when the turn ends, though an upload went while it ran.
#[test]
fn a_long_turns_last_lines_reach_githost_when_it_ends() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "stayAlive": true, "busyMs": 10000, "busyLines": 4 }).to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1" }));
    let a = ack_of(&fake, "f1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let sent = |f: &Fake| {
        f.state
            .0
            .lock()
            .unwrap()
            .transcripts
            .get("s-finn-1")
            .map(|t| String::from_utf8_lossy(t).into_owned())
            .unwrap_or_default()
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(40);
    while !sent(&fake).contains("done for now") && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    let t = sent(&fake);
    assert!(t.contains("step 4") && t.contains("done for now"), "{t}");
    assert!(
        !fake
            .calls("/api/runner/sessions/s-finn-1/state")
            .iter()
            .any(|c| c.2["state"] == "asleep"),
        "it went to sleep first"
    );
    fake.push_job(json!({ "id": "f2", "kind": "stop", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f2", 60)["ok"], true);
}

/// The model gateway refuses with a little of the budget left, so githost's own count never says it's
/// spent: what githostd says of the sleep is all that tells githost to wake the agent once it's funded.
#[test]
fn a_turn_the_gateway_refused_at_the_budget_says_so_as_it_sleeps() {
    let fake = Fake::start();
    fake.agent("finn", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    std::fs::create_dir_all(r.home.join("agents/finn")).unwrap();
    std::fs::write(
        r.home.join("agents/finn/.fake-claude.json"),
        json!({ "stayAlive": true, "answer": { "isApiErrorMessage": true, "apiErrorStatus": 400,
            "message": { "model": "<synthetic>", "content": [{ "type": "text",
                "text": "API Error: 400 This agent's budget is spent, so the call wasn't made" }] } } })
        .to_string(),
    )
    .unwrap();
    let agent = json!({ "login": "finn", "name": "Finn", "email": "9+finn@noreply.githost.test" });
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": agent, "session": "s-finn-1" }));
    assert_eq!(ack_of(&fake, "f1", 60)["ok"], true);
    let (_, _, said) = fake.wait_call(60, |c| {
        c.1 == "/api/runner/sessions/s-finn-1/state" && c.2["state"] == "asleep"
    });
    assert_eq!(said["cause"], "budget", "{said}");
    let why = said["why"].as_str().unwrap_or_default();
    assert!(why.contains("budget is spent"), "{said}");
    assert!(!why.contains("API Error"), "the harness's words: {said}");
}

#[test]
fn a_slow_clone_holds_up_no_other_agents_stop_or_credential() {
    let fake = Fake::start();
    fake.agent("fern", "x");
    fake.agent("gus", "x");
    let quick = fake.repo("quick");
    let slow = fake.repo("slow");
    let r = start_runner(&fake, json!({}), json!({}));
    fake.push_job(json!({ "id": "f1", "kind": "start", "agent": { "login": "fern" }, "session": "s-fern-1", "repos": [{ "url": quick }] }));
    let a = ack_of(&fake, "f1", 60);
    assert_eq!(a["ok"], true, "{a}");

    // gus's start clones a repository githost is slow to serve: held until released. Released
    // however the test ends, before the runner is stopped (a runner stuck behind the clone would
    // never stop): a regression fails here rather than hanging.
    struct Release<'a>(&'a Fake);
    impl Drop for Release<'_> {
        fn drop(&mut self) {
            self.0.release("slow");
        }
    }
    fake.hold("slow");
    let _release = Release(&fake);
    fake.push_job(json!({ "id": "g1", "kind": "start", "agent": { "login": "gus" }, "session": "s-gus-1", "repos": [{ "url": slow }] }));
    fake.wait_held(60);

    // While it's held, fern's credential is answered...
    let state: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("state.json")).unwrap()).unwrap();
    let nonce = state["sessions"]["s-fern-1"]["nonce"].as_str().unwrap();
    let addr = std::fs::read_to_string(r.home.join("helper-addr")).unwrap();
    let mut helper = Command::new(env!("CARGO_BIN_EXE_githostd"))
        .args([
            "credential",
            "get",
            "--socket",
            addr.trim(),
            "--session",
            nonce,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    {
        use std::io::Write;
        let mut stdin = helper.stdin.take().unwrap();
        stdin.write_all(b"protocol=http\nhost=githost\n\n").unwrap();
    }
    let out = helper.wait_with_output().unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(
        said.contains("username=fern\n") && said.contains("password=tok-"),
        "{said}"
    );
    assert_eq!(
        fake.held(),
        1,
        "the clone was released before the credential was answered"
    );

    // ...and fern's stop is done and acked.
    fake.push_job(json!({ "id": "f2", "kind": "stop", "agent": { "login": "fern" }, "session": "s-fern-1", "by": "owner" }));
    let a = ack_of(&fake, "f2", 30);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(
        fake.held(),
        1,
        "the clone was released before the stop was acked"
    );

    // A start never waits on a clone: gus's session is running while its clone is still held, and
    // was told it's coming. The folder isn't there until the clone is whole.
    let a = ack_of(&fake, "g1", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(
        fake.held(),
        1,
        "the clone was released before gus's start was acked"
    );
    let gus = r.home.join("agents/gus");
    assert!(
        !gus.join("slow").exists(),
        "a clone still coming is in the folder"
    );
    // It's made where a save doesn't look (`not_saved`) and no session can write.
    let making = r.home.join("clones/s-gus-1/slow");
    assert!(making.exists(), "{} isn't there", making.display());
    let told = std::fs::read_to_string(r.home.join("claude/fake/roster.json")).unwrap();
    assert!(
        told.contains("cloning these for you now") && told.contains("slow.git into"),
        "{told}"
    );

    // Released, the clone is moved into place whole.
    fake.release("slow");
    let until = Instant::now() + Duration::from_secs(60);
    while !gus.join("slow/README.md").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(gus.join("slow/README.md").exists());
    assert!(!gus.join("slow.clone-failed").exists());
    assert!(!making.exists());
}

/// On a person's computer nothing else clears the disk.
#[test]
fn a_clone_githostd_was_killed_in_is_cleared_when_it_starts_again() {
    let fake = Fake::start();
    fake.agent("ivy", "x");
    let url = fake.repo("slow");
    let mut r = start_runner(&fake, json!({}), json!({}));
    struct Release<'a>(&'a Fake);
    impl Drop for Release<'_> {
        fn drop(&mut self) {
            self.0.release("slow");
        }
    }
    fake.hold("slow");
    let _release = Release(&fake);
    fake.push_job(json!({ "id": "i1", "kind": "start", "agent": { "login": "ivy" }, "session": "s-ivy-1", "repos": [{ "url": url }] }));
    fake.wait_held(60);
    let making = r.home.join("clones/s-ivy-1/slow");
    assert!(making.exists(), "{} isn't there", making.display());

    unsafe { libc::kill(r.child.id() as i32, libc::SIGKILL) };
    let _ = r.child.wait();
    assert!(
        making.exists(),
        "it went with githostd, so this shows nothing"
    );
    let home = r.home.clone();
    r.home = PathBuf::from("/nonexistent-kept-for-the-restart");
    let r = start_runner_in(home, &fake, json!({}), json!({}));
    let until = Instant::now() + Duration::from_secs(30);
    while r.home.join("clones").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(!r.home.join("clones").exists());
    assert!(r.home.join("sessions/s-ivy-1").exists());
}

#[test]
fn a_clone_that_never_finished_is_made_again() {
    let fake = Fake::start();
    fake.agent("hal", "x");
    let url = fake.repo("work");
    let r = start_runner(&fake, json!({}), json!({}));
    // What a start cut off mid-clone leaves, saved and brought back: `.git` with HEAD at
    // refs/heads/.invalid, no refs, nothing checked out (audit-seen's clone on githost.ai).
    let git_dir = r.home.join("agents/hal/work/.git");
    std::fs::create_dir_all(git_dir.join("refs/heads")).unwrap();
    std::fs::create_dir_all(git_dir.join("objects/pack")).unwrap();
    std::fs::write(git_dir.join("HEAD"), "ref: refs/heads/.invalid\n").unwrap();
    std::fs::write(git_dir.join("shallow.lock"), "").unwrap();
    fake.push_job(json!({ "id": "h1", "kind": "start", "agent": { "login": "hal" }, "session": "s-hal-1", "repos": [{ "url": url }] }));
    let a = ack_of(&fake, "h1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let work = r.home.join("agents/hal/work");
    let until = Instant::now() + Duration::from_secs(60);
    while !work.join("README.md").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(work.join("README.md").exists(), "cloned again");
    assert_eq!(
        git(&work, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
        "main"
    );
}

#[test]
fn a_wake_given_its_flags_again_goes_on_in_the_copy_claude_code_makes() {
    let fake = Fake::start();
    fake.agent("cy", "x");
    let r = start_runner(
        &fake,
        json!({ "resume_repeats_flags": true }),
        json!({ "resumeCopy": true, "copyQuietly": true }),
    );
    std::fs::create_dir_all(r.home.join("agents/cy")).unwrap();
    std::fs::write(
        r.home.join("agents/cy/.fake-claude.json"),
        json!({ "idleMs": 800 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "c1", "kind": "start", "agent": { "login": "cy" }, "session": "s-cy-1", "transcripts": false }),
    );
    let a = ack_of(&fake, "c1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let first = a["native_id"].as_str().unwrap().to_string();
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/sessions/s-cy-1/state" && c.2["state"] == "asleep"
    });
    fake.push_job(
        json!({ "id": "c2", "kind": "wake", "agent": { "login": "cy" }, "session": "s-cy-1" }),
    );
    let a = ack_of(&fake, "c2", 60);
    assert_eq!(
        a["ok"], true,
        "a copy made with githost's flags is the session: {a}"
    );
    assert_ne!(
        a["native_id"].as_str().unwrap(),
        first,
        "the copy's id is followed"
    );
}

/// On a person's own computer a session is started in acceptEdits whatever `permission_mode` says,
/// with Claude Code's file-writing tools off, and githostd says so: once in its record, and in its
/// reports' conditions, which githost's page for the computer shows.
#[test]
fn a_session_on_a_persons_computer_runs_in_accept_edits_whatever_the_mode_says() {
    let fake = Fake::start();
    fake.agent("pm", "x");
    let r = start_runner(
        &fake,
        json!({ "permission_mode": "bypassPermissions" }),
        json!({}),
    );
    fake.push_job(
        json!({ "id": "p1", "kind": "start", "agent": { "login": "pm" }, "session": "s-pm-1", "transcripts": false }),
    );
    let a = ack_of(&fake, "p1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let roster: serde_json::Value =
        serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
            .unwrap();
    let row = &roster[0];
    assert_eq!(row["flags"]["permissionMode"], "acceptEdits", "{row}");
    let said: Vec<String> = records(&r)
        .iter()
        .filter_map(|x| x["warning"].as_str().map(String::from))
        .filter(|w| w.contains("acceptEdits") && w.contains("bypassPermissions"))
        .collect();
    assert_eq!(said.len(), 1, "{said:?}");
    fake.wait_call(30, |c| {
        c.1 == "/api/runner/report"
            && c.2["conditions"].as_array().is_some_and(|a| {
                a.iter().any(|w| {
                    w.as_str()
                        .is_some_and(|w| w.contains("acceptEdits") && w.contains("bypassPermissions"))
                })
            })
    });
    // Its settings say the same, and refuse a prompt rather than wait for one.
    let settings: serde_json::Value = serde_json::from_slice(
        &std::fs::read(r.home.join("sessions/s-pm-1/settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(settings["permissions"]["defaultMode"], "acceptEdits");
    assert_eq!(settings["permissions"]["denyInsteadOfPrompting"], true);
    // Claude Code's own file-writing tools are off, so every write goes through the sandboxed
    // shell, and the agent is told so in its first prompt.
    let deny = settings["permissions"]["deny"].as_array().unwrap();
    for t in ["Write", "Edit", "MultiEdit", "NotebookEdit"] {
        assert!(deny.iter().any(|d| d == t), "{t} in {deny:?}");
    }
    let prompt = row["prompt"].as_str().unwrap();
    assert!(
        prompt.contains("Write, Edit and NotebookEdit tools are turned off")
            && prompt.contains("with your shell"),
        "{prompt}"
    );
}

/// A folder nobody has trusted is said in every report, without the person's home folder's name,
/// and once `githostd trust` runs, the next report no longer says it: the page is right when the
/// person looks again, with no restart.
#[test]
fn a_folder_trusted_while_githostd_runs_is_no_longer_said() {
    let fake = Fake::start();
    let r = start_runner(&fake, json!({}), json!({ "untrusted": true }));
    let untrusted = |c: &(String, String, serde_json::Value)| {
        c.1 == "/api/runner/report"
            && c.2["conditions"].as_array().is_some_and(|a| {
                a.iter().any(|w| w.as_str().is_some_and(|w| w.contains("doesn't trust")))
            })
    };
    let said = fake.wait_call(30, untrusted).2;
    let home = std::env::var("HOME").unwrap_or_default();
    if home.len() > 1 {
        assert!(!said["conditions"].to_string().contains(&format!("{home}/")), "{said}");
    }
    let before = fake.calls("/api/runner/report").len();
    trust(&r.home);
    // Only what's reported after the trust counts.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let reports = fake.calls("/api/runner/report");
        if reports[before..].iter().any(|c| c.2["conditions"].is_array() && !untrusted(c)) {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "still said: {:?}", reports.last());
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

/// What githost chose is what Claude Code is started on, over the runner's own setting. A wake keeps
/// it, and a conversation resumed on another choice goes on with the new one.
#[test]
fn a_session_runs_on_the_model_and_effort_githost_chose() {
    let fake = Fake::start();
    fake.agent("mo", "x");
    let r = start_runner(
        &fake,
        json!({ "model": "claude-haiku-5-5", "effort": "low" }),
        json!({}),
    );
    let ran_on = |n: usize| {
        let all = std::fs::read_to_string(r.home.join("claude/fake/ran-on")).unwrap_or_default();
        all.lines().nth(n).unwrap_or("not launched").to_string()
    };
    std::fs::create_dir_all(r.home.join("agents/mo")).unwrap();
    std::fs::write(
        r.home.join("agents/mo/.fake-claude.json"),
        json!({ "idleMs": 800 }).to_string(),
    )
    .unwrap();
    let chosen = |model: &str, effort: &str| json!({ "login": "mo", "name": "Mo", "email": "8+mo@noreply.githost.test", "budget": false, "model": model, "effort": effort });
    let asleep = |session: &str| {
        let path = format!("/api/runner/sessions/{session}/state");
        fake.wait_call(30, |c| c.1 == path && c.2["state"] == "asleep");
    };
    fake.push_job(json!({ "id": "m1", "kind": "start", "agent": chosen("claude-sonnet-5-5", "medium"), "session": "s-mo-1" }));
    let a = ack_of(&fake, "m1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let native = a["native_id"].as_str().unwrap().to_string();
    assert_eq!(ran_on(0), "claude-sonnet-5-5 medium");
    asleep("s-mo-1");
    fake.push_job(json!({ "id": "m2", "kind": "wake", "agent": chosen("claude-sonnet-5-5", "medium"), "session": "s-mo-1" }));
    assert_eq!(ack_of(&fake, "m2", 60)["ok"], true);
    assert_eq!(ran_on(1), "claude-sonnet-5-5 medium");
    fake.push_job(json!({ "id": "m3", "kind": "stop", "agent": { "login": "mo" }, "session": "s-mo-1", "by": "owner" }));
    assert_eq!(ack_of(&fake, "m3", 60)["ok"], true);
    fake.push_job(json!({ "id": "m4", "kind": "resume", "agent": chosen("claude-opus-5-5", "high"), "session": "s-mo-2", "resumes": "s-mo-1", "native_id": native, "by": "owner" }));
    let a = ack_of(&fake, "m4", 60);
    assert_eq!(a["resumed"], true, "{a}");
    assert_eq!(ran_on(2), "claude-opus-5-5 high");
    // Nothing chosen (an older githost): the runner's own setting.
    fake.agent("no", "x");
    fake.push_job(
        json!({ "id": "m5", "kind": "start", "agent": { "login": "no" }, "session": "s-no-1" }),
    );
    assert_eq!(ack_of(&fake, "m5", 60)["ok"], true);
    assert_eq!(ran_on(3), "claude-haiku-5-5 low");
}

/// A wake with nothing to say goes on in a copy that takes no turn and writes no file. The next
/// wake resumes the conversation that has one: resumed by the empty copy's id, Claude Code makes
/// another empty copy, which never takes the turn a waiting message needs (run.githost.ai, rr-e:
/// woken every 15 s, never answering).
#[test]
fn a_wake_after_a_copy_that_wrote_nothing_resumes_the_conversation_it_copied() {
    let fake = Fake::start();
    fake.agent("cz", "x");
    let r = start_runner(
        &fake,
        json!({ "resume_repeats_flags": true }),
        json!({ "resumeCopy": true, "copyQuietly": true, "resumeQuiet": true }),
    );
    std::fs::create_dir_all(r.home.join("agents/cz")).unwrap();
    std::fs::write(
        r.home.join("agents/cz/.fake-claude.json"),
        json!({ "idleMs": 800 }).to_string(),
    )
    .unwrap();
    fake.push_job(
        json!({ "id": "z1", "kind": "start", "agent": { "login": "cz" }, "session": "s-cz-1", "transcripts": false }),
    );
    let a = ack_of(&fake, "z1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let first = a["native_id"].as_str().unwrap().to_string();
    let asleep = |n: usize| {
        for _ in 0..300 {
            let told = fake
                .calls("/api/runner/sessions/s-cz-1/state")
                .iter()
                .filter(|c| c.2["state"] == "asleep")
                .count();
            if told >= n {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        panic!("never asleep {n} times");
    };
    asleep(1);
    fake.push_job(
        json!({ "id": "z2", "kind": "wake", "agent": { "login": "cz" }, "session": "s-cz-1" }),
    );
    let a = ack_of(&fake, "z2", 60);
    assert_eq!(a["ok"], true, "{a}");
    assert_ne!(a["native_id"].as_str().unwrap(), first, "a copy, quietly");
    asleep(2);
    fake.push_job(
        json!({ "id": "z3", "kind": "wake", "agent": { "login": "cz" }, "session": "s-cz-1" }),
    );
    let a = ack_of(&fake, "z3", 60);
    assert_eq!(a["ok"], true, "{a}");
    let resumes = std::fs::read_to_string(r.home.join("claude/fake/resumes")).unwrap();
    let asked: Vec<&str> = resumes.lines().collect();
    assert_eq!(
        asked,
        vec![first.as_str(), first.as_str()],
        "each wake goes on from the conversation with a file, never the empty copy"
    );
}

#[test]
fn a_remove_job_frees_a_folder_inside_the_agents_and_nothing_outside() {
    let fake = Fake::start();
    fake.agent("ivy", "x");
    let r = start_runner(&fake, json!({}), json!({}));
    let folder = r.home.join("agents/ivy");
    std::fs::create_dir_all(folder.join("old/.git/objects")).unwrap();
    std::fs::write(folder.join("old/.git/objects/pack"), vec![7u8; 64 << 10]).unwrap();
    std::fs::write(folder.join("keep.txt"), "kept\n").unwrap();
    // Outside the agent's folder: a link to it is removed, never what it points at.
    let outside = r.home.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("precious"), "not the agent's\n").unwrap();
    std::os::unix::fs::symlink(&outside, folder.join("link")).unwrap();

    let push = |id: &str, path: &str| {
        fake.push_job(json!({ "id": id, "kind": "remove", "agent": { "login": "ivy" }, "session": "", "path": path, "by": "owner" }));
        ack_of(&fake, id, 60)
    };
    let a = push("rm1", "old");
    assert_eq!(a["ok"], true, "{a}");
    assert!(a["reclaimed"]["bytes"].as_u64().unwrap() >= 64 << 10, "{a}");
    assert!(!folder.join("old").exists());
    assert!(folder.join("keep.txt").exists(), "the agent's folder stays");

    // Through a link to outside: refused, its target untouched.
    let a = push("rm1b", "link/precious");
    assert_eq!(a["ok"], false, "{a}");
    assert!(outside.join("precious").exists());

    let a = push("rm2", "link");
    assert_eq!(a["ok"], true, "{a}");
    assert!(std::fs::symlink_metadata(folder.join("link")).is_err());
    assert!(
        outside.join("precious").exists(),
        "a link's target outside is untouched"
    );

    // Past the folder, or the folder itself: refused, nothing removed.
    for (id, path) in [("rm3", "../outside"), ("rm4", "."), ("rm5", "keep.txt/..")] {
        let a = push(id, path);
        assert_eq!(a["ok"], false, "{path}: {a}");
    }
    assert!(outside.join("precious").exists() && folder.join("keep.txt").exists());

    // Not there: done, nothing freed.
    let a = push("rm6", "gone");
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["reclaimed"]["bytes"], 0);

    // Another agent's folder beside this one, through a link: refused, untouched.
    let sibling = r.home.join("agents/joe");
    std::fs::create_dir_all(sibling.join("work")).unwrap();
    std::fs::write(sibling.join("work/mine.txt"), "joe's\n").unwrap();
    std::os::unix::fs::symlink("../joe", folder.join("joe")).unwrap();
    for (id, path) in [("rm7", "joe/work"), ("rm8", "joe/work/mine.txt")] {
        let a = push(id, path);
        assert_eq!(a["ok"], false, "{path}: {a}");
    }
    assert!(sibling.join("work/mine.txt").exists());
    // A link inside the folder is no way through either: nothing is removed through a link.
    std::fs::create_dir_all(folder.join("real/sub")).unwrap();
    std::os::unix::fs::symlink("real", folder.join("alias")).unwrap();
    let a = push("rm9", "alias/sub");
    assert_eq!(a["ok"], false, "{a}");
    assert!(folder.join("real/sub").is_dir());
    let a = push("rm10", "real/sub");
    assert_eq!(a["ok"], true, "{a}");
    assert!(!folder.join("real/sub").exists() && folder.join("real").is_dir());
}

#[test]
fn a_stop_answers_when_nothing_can_be_written() {
    use std::os::unix::fs::PermissionsExt;
    let fake = Fake::start();
    fake.agent("kim", "x");
    let url = fake.repo("work");
    let r = start_runner(&fake, json!({}), json!({}));
    let folder = r.home.join("agents/kim");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join(".fake-claude.json"),
        json!({ "waitFor": ["work"], "write": { "work/new.txt": "not committed\n" }, "stayAlive": true, "idleMs": 500 })
            .to_string(),
    )
    .unwrap();
    fake.push_job(json!({ "id": "k1", "kind": "start", "agent": { "login": "kim" }, "session": "s-kim-1", "repos": [{ "url": url }] }));
    assert_eq!(ack_of(&fake, "k1", 60)["ok"], true);
    let until = Instant::now() + Duration::from_secs(60);
    while !folder.join("work/new.txt").exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    // As on a full disk: nothing new can be written in githostd's home or the agent's folder.
    let mode = |p: &Path, m: u32| {
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(m)).unwrap();
    };
    struct Back(Vec<PathBuf>);
    impl Drop for Back {
        fn drop(&mut self) {
            for p in &self.0 {
                let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755));
            }
        }
    }
    let locked = vec![
        r.home.clone(),
        folder.clone(),
        folder.join("work"),
        folder.join("work/.git"),
    ];
    for p in &locked {
        mode(p, 0o555);
    }
    let _back = Back(locked);
    fake.push_job(json!({ "id": "k2", "kind": "stop", "agent": { "login": "kim" }, "session": "s-kim-1", "by": "owner" }));
    let a = ack_of(&fake, "k2", 120);
    assert_eq!(
        a["ok"], true,
        "the stop is answered, and the session ends: {a}"
    );
}

/// Remote Control, as its owner turns it on and off: a session under it is launched with
/// `--remote-control <login>`, and every wake says it again (a resume doesn't keep it); without
/// githost's plugin, which is then the only thing holding its spend to its budget, it isn't
/// launched at all.
#[test]
fn a_session_under_remote_control_says_so_at_each_launch_and_needs_the_plugin() {
    let fake = Fake::start();
    fake.agent("rhea", "x");
    let job = |id: &str, kind: &str, session: &str, rc: bool| json!({ "id": id, "kind": kind, "agent": { "login": "rhea", "budget": false, "remote_control": rc }, "session": session });
    let roster = |r: &Runner| -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(r.home.join("claude/fake/roster.json")).unwrap())
            .unwrap()
    };
    let asleep = |session: &'static str| {
        move |c: &(String, String, serde_json::Value)| {
            c.1 == format!("/api/runner/sessions/{session}/state") && c.2["state"] == "asleep"
        }
    };

    // No plugin: refused, saying why.
    {
        let r = start_runner(&fake, json!({}), json!({}));
        fake.push_job(job("n1", "start", "s-rhea-0", true));
        let a = ack_of(&fake, "n1", 60);
        assert_eq!(a["ok"], false, "{a}");
        assert!(
            a["error"].as_str().unwrap().contains("githost's plugin"),
            "{a}"
        );
        drop(r);
    }

    let r = start_runner(
        &fake,
        json!({ "plugin_dir": plugin(), "wake_check_secs": 15 }),
        json!({}),
    );
    std::fs::create_dir_all(r.home.join("agents/rhea")).unwrap();
    std::fs::write(
        r.home.join("agents/rhea/.fake-claude.json"),
        json!({ "idleMs": 500 }).to_string(),
    )
    .unwrap();
    fake.push_job(job("r1", "start", "s-rhea-1", true));
    let a = ack_of(&fake, "r1", 60);
    assert_eq!(a["ok"], true);
    // Its link, from its terminal, for githost to show the owner.
    let link = a["remote_control_url"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(link.starts_with("https://claude.ai/code/session_"), "{a}");
    fake.wait_call(60, asleep("s-rhea-1"));
    assert_eq!(roster(&r)[0]["flags"]["remoteControl"], "rhea");
    let resumes =
        || std::fs::read_to_string(r.home.join("claude/fake/resumes")).unwrap_or_default();

    // Woken with nothing to tell it: respawned, so the owner's link stays the same.
    fake.state.0.lock().unwrap().calls.clear();
    fake.push_job(job("r2", "wake", "s-rhea-1", true));
    let a = ack_of(&fake, "r2", 60);
    assert_eq!(
        (a["ok"].clone(), a["remote_control_url"].as_str()),
        (json!(true), Some(link.as_str())),
        "{a}"
    );
    assert!(resumes().starts_with("respawn "), "{}", resumes());
    fake.wait_call(60, asleep("s-rhea-1"));
    assert_eq!(roster(&r)[0]["flags"]["remoteControl"], "rhea");

    // Where it can't be respawned (a new container without its record): resumed, under Remote
    // Control still, with a new link said.
    std::fs::write(
        r.home.join("claude/fake/knobs.json"),
        json!({ "failRespawn": true }).to_string(),
    )
    .unwrap();
    fake.state.0.lock().unwrap().calls.clear();
    fake.push_job(job("r2b", "wake", "s-rhea-1", true));
    let a = ack_of(&fake, "r2b", 60);
    assert_eq!(a["ok"], true, "{a}");
    let again = a["remote_control_url"].as_str().unwrap_or_default();
    assert!(
        again.starts_with("https://claude.ai/code/session_") && again != link,
        "{a}"
    );
    assert_eq!(
        resumes()
            .lines()
            .filter(|l| !l.starts_with("respawn "))
            .count(),
        1,
        "{}",
        resumes()
    );
    fake.wait_call(60, asleep("s-rhea-1"));
    assert_eq!(roster(&r)[0]["flags"]["remoteControl"], "rhea");

    // Turned off by its owner: the next wake runs without it.
    fake.state.0.lock().unwrap().calls.clear();
    fake.push_job(job("r3", "wake", "s-rhea-1", false));
    let a = ack_of(&fake, "r3", 60);
    assert!(
        a["ok"] == true && a.get("remote_control_url").is_none(),
        "{a}"
    );
    fake.wait_call(60, asleep("s-rhea-1"));
    assert!(
        roster(&r)[0]["flags"].get("remoteControl").is_none(),
        "{}",
        roster(&r)
    );
}

/// An agent's container: the real binary as the container runs it, its whole home a folder the test
/// wipes between two of them, and the fake's `/disk` what's kept.
struct Contained {
    child: Child,
    person: PathBuf,
}

impl Drop for Contained {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = Command::new(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.ts"))
            .arg("reap")
            .env("CLAUDE_CONFIG_DIR", self.person.join(".claude"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if std::thread::panicking() {
            let said = std::fs::read_to_string(self.person.with_extension("log"));
            eprintln!("--- container log ---\n{}", said.unwrap_or_default());
        }
        let _ = std::fs::remove_dir_all(&self.person);
    }
}

impl Contained {
    fn start(fake: &Fake, person: &Path) -> Contained {
        let claude = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-claude.ts");
        let bin = person.join(".cache/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(claude, bin.join("claude")).unwrap();
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default());
        let child = Command::new(env!("CARGO_BIN_EXE_githostd"))
            .args(["container", "--home"])
            .arg(person.join(".githostd"))
            .env("HOME", person)
            .env("PATH", path)
            .env("CLAUDE_CONFIG_DIR", person.join(".claude"))
            .env("GITHOSTD_TOKEN", &fake.runner_token)
            .env("GITHOST_URL", &fake.url)
            .env("GITHOST_GATEWAY", &fake.url)
            .env("GITHOSTD_PLUGIN_DIR", plugin())
            .env("GITHOSTD_TICK_SECS", "1")
            .env("GITHOSTD_IDLE_SECS", "2")
            // The agents' sandbox refuses to bind Unix sockets.
            .env("GITHOSTD_HELPER", "tcp:127.0.0.1:0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .stdout(Stdio::null())
            .stderr(std::fs::File::create(person.with_extension("log")).unwrap())
            .spawn()
            .unwrap();
        Contained {
            child,
            person: person.into(),
        }
    }

    fn folder(&self, login: &str) -> PathBuf {
        self.person.join(".githostd/agents").join(login)
    }

    /// It has nothing left to do, so it goes, its home saved; and its disk goes with it.
    fn sleeps(mut self) -> PathBuf {
        let until = Instant::now() + Duration::from_secs(60);
        while self.child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < until, "the container never went");
            std::thread::sleep(Duration::from_millis(100));
        }
        self.person.clone()
    }
}

/// Agent `login` started in a container with a clone of `work`, its session running `script`, then
/// asleep and its container gone: where its home was.
fn asleep_with_its_home_saved(fake: &Fake, login: &str, script: serde_json::Value) -> PathBuf {
    fake.agent(login, "x");
    let url = fake.repo("work");
    let c = Contained::start(fake, &home());
    let folder = c.folder(login);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join(".fake-claude.json"), script.to_string()).unwrap();
    fake.push_job(json!({ "id": "j1", "kind": "start", "agent": { "login": login, "name": login, "email": "7+a@noreply.githost.test" }, "session": format!("s-{login}"), "repos": [{ "url": url }] }));
    let a = ack_of(fake, "j1", 60);
    assert_eq!(a["ok"], true, "{a}");
    let state = format!("/api/runner/sessions/s-{login}/state");
    fake.wait_call(60, |c| c.1 == state && c.2["state"] == "asleep");
    let person = c.sleeps();
    assert!(!person.exists(), "its disk is gone");
    std::fs::create_dir_all(&person).unwrap();
    person
}

fn unpushed() -> serde_json::Value {
    json!({
        "waitFor": ["work"],
        "write": { "work/new.txt": "committed\n", "work/scratch.txt": "untracked\n" },
        "git": [["-C", "work", "add", "new.txt"], ["-C", "work", "commit", "-qm", "unpushed"]],
        "idleMs": 500
    })
}

/// The clone `work` of `login` half way back: its folder beside is there, and its packs are held.
fn half_way(c: &Contained, login: &str) {
    let staging = c.folder(login).join(".work.githost-restoring");
    let until = Instant::now() + Duration::from_secs(30);
    while !staging.exists() {
        assert!(Instant::now() < until, "the clone never began coming back");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Every job githost has to give is taken.
fn all_taken(fake: &Fake) {
    let until = Instant::now() + Duration::from_secs(60);
    while !fake.state.0.lock().unwrap().jobs.is_empty() {
        assert!(Instant::now() < until, "a job was never taken");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_sleeping_agent_stopped_or_retired_keeps_the_work_of_a_clone_not_back_yet() {
    for kind in ["stop", "retire"] {
        let fake = Fake::start();
        let person = asleep_with_its_home_saved(&fake, "kim", unpushed());
        let folder = person.join(".githostd/agents/kim");
        fake.hold_disk(Some(folder.join(".work.githost-restoring")));
        // The container comes up for this alone.
        let job = json!({ "id": "j2", "kind": kind, "agent": { "login": "kim", "name": "kim" }, "session": "s-kim", "by": "owner" });
        fake.push_job(job.clone());
        let c = Contained::start(&fake, &person);
        half_way(&c, "kim");
        all_taken(&fake);
        // Its lease lapsed meanwhile, so githost offers it again.
        fake.push_job(job);
        all_taken(&fake);
        std::thread::sleep(Duration::from_secs(2));
        assert!(
            fake.calls("/api/runner/jobs/j2/ack").is_empty(),
            "{kind}: answered before its clone was back"
        );
        assert!(!folder.join("work").exists());

        fake.hold_disk(None);
        let a = ack_of(&fake, "j2", 60);
        assert_eq!(a["ok"], true, "{kind}: {a}");
        let kept = a["kept"].as_array().unwrap();
        assert_eq!(kept.len(), 1, "{kind}: {a}");
        assert_eq!((&kept[0]["repo"], &kept[0]["result"]), (&json!("work"), &json!("kept")), "{a}");
        let bare = fake.bare("work");
        let branch = git(&bare, &["for-each-ref", "--format=%(refname)", "refs/heads/ended/kim"]);
        assert_eq!(branch.lines().count(), 1, "{kind}: {branch}");
        for (file, text) in [("new.txt", "committed"), ("scratch.txt", "untracked")] {
            assert_eq!(git(&bare, &["show", &format!("{branch}:{file}")]), text, "{kind}");
        }
        if kind == "retire" {
            assert!(a["reclaimed"]["bytes"].as_u64().unwrap() > 0, "{a}");
            assert!(!folder.exists(), "a retired agent's folder goes, and nothing comes back into it");
        }
        c.sleeps();
        assert_eq!(
            fake.calls("/api/runner/jobs/j2/ack").len(),
            1,
            "{kind}: answered once, by the one that did it"
        );
    }
}

/// A container does its job, and goes before githost hears the answer. The one that comes next has
/// nothing but what was saved of the home: it gives that answer, and doesn't look for a session that's
/// already ended.
#[test]
fn an_answer_lost_with_its_container_is_given_by_the_next_one() {
    for kind in ["stop", "retire"] {
        let fake = Fake::start();
        let person = asleep_with_its_home_saved(&fake, "ona", unpushed());
        let ack = "/api/runner/jobs/j2/ack";
        let job = json!({ "id": "j2", "kind": kind, "agent": { "login": "ona", "name": "ona" }, "session": "s-ona", "by": "owner" });
        fake.state.0.lock().unwrap().lose_acks.insert("j2".into());
        fake.push_job(job.clone());
        let c = Contained::start(&fake, &person);
        fake.wait_call(60, |c| c.0 == "LOST" && c.1 == ack);
        // Its disk goes with it.
        drop(c);
        assert!(!person.exists());
        // The take it left open would swallow the next job, and nobody would answer that: the fake
        // holds one for 5 s.
        std::thread::sleep(Duration::from_secs(6));
        let first = {
            let mut g = fake.state.0.lock().unwrap();
            g.lose_acks.clear();
            g.calls.iter().find(|c| c.0 == "LOST" && c.1 == ack).unwrap().2.clone()
        };
        let kept = first["kept"].as_array().unwrap();
        assert_eq!((kept.len(), &kept[0]["result"]), (1, &json!("kept")), "{kind}: {first}");

        std::fs::create_dir_all(&person).unwrap();
        fake.push_job(job);
        let c = Contained::start(&fake, &person);
        assert_eq!(ack_heard(&fake, "j2"), first, "{kind}");
        c.sleeps();
        let g = fake.state.0.lock().unwrap();
        let heard = g.calls.iter().filter(|c| c.0 == "POST" && c.1 == ack).count();
        assert_eq!(heard, 1, "{kind}: answered once");
        drop(g);
        let branches = git(&fake.bare("work"), &["for-each-ref", "--format=%(refname)", "refs/heads/ended/ona"]);
        assert_eq!(branches.lines().count(), 1, "{kind}: {branches}");
    }
}

/// Its container is told to stop while a retire waits for a clone: it says nothing, since any answer
/// would be githost's last word on the agent, and the next container keeps the work.
#[test]
fn a_retire_cut_off_by_its_containers_stop_is_left_to_the_next_one() {
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "pia", unpushed());
    let folder = person.join(".githostd/agents/pia");
    fake.hold_disk(Some(folder.join(".work.githost-restoring")));
    let job = json!({ "id": "j2", "kind": "retire", "agent": { "login": "pia", "name": "pia" }, "session": "s-pia", "by": "owner" });
    fake.push_job(job.clone());
    let c = Contained::start(&fake, &person);
    half_way(&c, "pia");
    all_taken(&fake);
    // Long enough to be waiting for the clone.
    std::thread::sleep(Duration::from_secs(2));
    unsafe { libc::kill(c.child.id() as i32, libc::SIGTERM) };
    c.sleeps();
    let ack = "/api/runner/jobs/j2/ack";
    assert!(fake.calls(ack).is_empty(), "{:?}", fake.calls(ack));

    fake.hold_disk(None);
    // The fake holds a take the first container left open for 5 s.
    std::thread::sleep(Duration::from_secs(6));
    std::fs::create_dir_all(&person).unwrap();
    fake.push_job(job);
    let c = Contained::start(&fake, &person);
    let a = ack_of(&fake, "j2", 60);
    assert_eq!((&a["ok"], &a["kept"][0]["result"]), (&json!(true), &json!("kept")), "{a}");
    let bare = fake.bare("work");
    let branch = git(&bare, &["for-each-ref", "--format=%(refname)", "refs/heads/ended/pia"]);
    assert_eq!(branch.lines().count(), 1, "{branch}");
    for (file, text) in [("new.txt", "committed"), ("scratch.txt", "untracked")] {
        assert_eq!(git(&bare, &["show", &format!("{branch}:{file}")]), text);
    }
    assert!(!folder.exists(), "kept, so its folder goes");
    c.sleeps();
    assert_eq!(fake.calls(ack).len(), 1, "answered once");
}

#[test]
fn a_clone_that_cant_come_back_isnt_called_kept() {
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "ned", unpushed());
    let folder = person.join(".githostd/agents/ned");
    fake.hold_disk(Some(folder.join(".work.githost-restoring")));
    fake.push_job(json!({ "id": "j2", "kind": "retire", "agent": { "login": "ned" }, "session": "s-ned", "by": "owner" }));
    let c = Contained::start(&fake, &person);
    half_way(&c, "ned");
    fake.state.0.lock().unwrap().disk.retain(|n, _| !n.starts_with("pack-"));
    fake.hold_disk(None);
    // At once, and not after every try: what was saved of it is gone for good.
    let a = ack_of(&fake, "j2", 30);
    assert_eq!(a["ok"], false, "{a}");
    let k = &a["kept"][0];
    assert_eq!((&k["repo"], &k["result"]), (&json!("work"), &json!("failed")), "{a}");
    assert!(k["notes"][0].as_str().unwrap().contains("is missing"), "{a}");
    assert!(folder.exists(), "its folder stays: not all of its work was kept");
}

#[test]
fn an_agent_whose_own_folder_is_a_repository_wakes_with_its_files() {
    let fake = Fake::start();
    let script = json!({
        "waitFor": ["work"],
        "write": { "notes.txt": "mine\n" },
        "sh": ["[ -d .git ] || { git init -q . && git add notes.txt && git -c user.name=a -c user.email=a@a commit -qm notes; }", "cat notes.txt work/README.md >> seen.txt"],
        "idleMs": 500
    });
    let person = asleep_with_its_home_saved(&fake, "lou", script);
    let c = Contained::start(&fake, &person);
    let folder = c.folder("lou");
    fake.push_job(json!({ "id": "j2", "kind": "wake", "agent": { "login": "lou" }, "session": "s-lou", "by": "owner" }));
    ack_of(&fake, "j2", 60);
    // Before its first turn, whatever became of the launch: all of it, in its own place.
    let said = |f: &str| std::fs::read_to_string(folder.join(f)).unwrap_or_default();
    assert_eq!(said("notes.txt"), "mine\n");
    assert!(said("seen.txt").starts_with("mine\nhello\n"), "{}", said("seen.txt"));
    assert!(folder.join(".git/HEAD").exists() && folder.join("work/.git/HEAD").exists());
    assert!(!folder.with_file_name("lou.from-memory").exists());
}

#[test]
fn a_clone_removed_before_its_back_stays_gone() {
    let fake = Fake::start();
    let person = asleep_with_its_home_saved(&fake, "max", unpushed());
    let folder = person.join(".githostd/agents/max");
    fake.hold_disk(Some(folder.join(".work.githost-restoring")));
    fake.push_job(json!({ "id": "j2", "kind": "remove", "agent": { "login": "max" }, "session": "", "path": "work", "by": "owner" }));
    let c = Contained::start(&fake, &person);
    half_way(&c, "max");
    // Not waited for: the disk may have no room for it.
    let a = ack_of(&fake, "j2", 60);
    assert_eq!((&a["ok"], &a["saved"]), (&json!(true), &json!(true)), "{a}");
    assert!(a["reclaimed"]["bytes"].as_u64().unwrap() > 0, "{a}");
    fake.hold_disk(None);
    let person = c.sleeps();
    // And the next container has none of it, with everything else.
    std::fs::create_dir_all(&person).unwrap();
    let c = Contained::start(&fake, &person);
    let person = {
        let until = Instant::now() + Duration::from_secs(30);
        while !folder.join(".fake-claude.json").exists() {
            assert!(Instant::now() < until, "its home never came back");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!folder.join("work").exists());
        c.sleeps()
    };
    let _ = std::fs::remove_dir_all(person);
}
