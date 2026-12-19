//! Claude Code as the harness: `claude --bg`, `claude --resume <id> --bg`, `claude stop`,
//! `claude agents --json --all`, as Claude Code's docs describe them (2026-12; the notebook says
//! which points the first real run must confirm). Claude Code's own supervisor keeps the processes;
//! the runner starts, wakes, stops and lists, and doesn't supervise.

use crate::cause::Cause;
use serde::Deserialize;
use serde_json::json;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

pub type Res<T> = Result<T, String>;

/// What a session is started or woken with. The files are the runner's, per session.
pub struct Launch {
    pub workdir: PathBuf,
    pub prompt: String,
    /// The conversation's id, chosen by the runner (`--session-id`).
    pub session_uuid: String,
    pub name: String,
    pub settings: PathBuf,
    pub mcp: PathBuf,
    /// The environment `claude` runs in, built from nothing.
    pub env: Vec<(String, String)>,
    /// Under Remote Control, named for the agent: `--remote-control <name>` on a start and on
    /// every resume, which doesn't keep it.
    pub remote_control: bool,
    /// The model and effort of this session, over the runner's own (`Claude::model`).
    pub model: Option<String>,
    pub effort: Option<String>,
    /// They were chosen anew for a conversation that began on others, so a resume names them.
    pub rechosen: bool,
}

/// The harness's ids for a session: the short id `claude stop` takes and the full conversation id
/// `--resume` takes.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Native {
    pub id: String,
    pub session_id: String,
}

/// One row of `claude agents --json --all`.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default)]
    pub started_at: i64,
}

impl Row {
    /// The process is alive: the session is running, not asleep.
    pub fn alive(&self) -> bool {
        match self.pid {
            Some(p) if p > 0 => unsafe {
                libc::kill(p as libc::pid_t, 0) == 0
                    || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
            },
            _ => false,
        }
    }

    /// Whether the session, its transcript quiet for `quiet` seconds, may be put to sleep after
    /// `after` of them. Never in a turn: even on a long tool call the harness says `busy` or
    /// `working`.
    ///
    /// `status` is the harness's own fact. `state` is a model's reading of the last thing the
    /// session said, and `working` there can mean it's waiting on something it started (a build, a
    /// timer), which sleep would end, or that the reading failed. So that holds sleep off for
    /// `WAITING_SECS` and no longer: a session nobody can wake from outside would keep its
    /// container, and its cost, for good.
    pub fn may_sleep(&self, quiet: i64, after: i64) -> bool {
        match (self.status.as_deref(), self.state.as_deref()) {
            (Some("busy"), _) => false,
            (Some("idle"), Some("working")) => quiet >= after.max(WAITING_SECS),
            (_, Some("working")) => false,
            _ => quiet >= after,
        }
    }
}

/// How long a session that isn't in a turn, but is read as still waiting on something, is left up.
pub const WAITING_SECS: i64 = 30 * 60;

pub struct Claude {
    pub program: String,
    pub plugin_dir: Option<PathBuf>,
    pub permission_mode: Option<String>,
    /// What the config's `permission_mode` was, when githostd changed it to `acceptEdits` for a
    /// person's computer (see `Runner::new`). None when it stood as set.
    pub mode_changed_from: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub resume_repeats_flags: bool,
    pub setting_sources: Option<String>,
    pub strict_mcp: bool,
    /// Every claude command without the ambient capabilities a container gives each process
    /// (`run_as`), once this runner has launched a session under Remote Control: whichever starts
    /// Claude Code's daemon, which starts the background sessions, then starts it without them,
    /// so a session's sandbox can start. Other agents' sessions keep what the container gives.
    pub no_caps: std::sync::atomic::AtomicBool,
}

/// Whether a process has ambient capabilities, from its status. Not there: no.
fn has_ambient_caps(pid: i64) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/status"))
        .ok()
        .and_then(|s| {
            s.lines()
                .find_map(|l| l.strip_prefix("CapAmb:"))
                .map(|v| v.trim().trim_start_matches('0').to_string())
        })
        .is_some_and(|v| !v.is_empty())
}

/// The last Remote Control link in a session's terminal output, as githost takes one:
/// `https://claude.ai/code/` and an id of letters, digits, `_` and `-`, at most 200 of them.
pub fn remote_link(out: &str) -> Option<String> {
    const AT: &str = "https://claude.ai/code/";
    out.rmatch_indices(AT).find_map(|(i, _)| {
        let id: String = out[i + AT.len()..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        (!id.is_empty() && id.len() <= 200).then(|| format!("{AT}{id}"))
    })
}

/// Why a session started with `--remote-control` shows no link, from what Claude Code wrote in its
/// log, as one of githostd's own words, so it can be echoed where Claude Code's text can't
/// (util.rs `echo`): the log is the session's, and stays in it. None: nothing about Remote Control
/// in it yet. The latest line that names it decides.
pub fn remote_problem(out: &str) -> Option<&'static str> {
    const SAID: &[(&str, &str)] = &[
        ("Enable Remote Control?", "asked-consent"),
        ("--settings file", "refused-settings"),
        ("not logged in", "no-login"),
        ("/login", "no-login"),
        ("API key", "not-a-subscription"),
        ("subscription", "not-a-subscription"),
        ("organization", "org-policy"),
        ("policy", "org-policy"),
        ("base URL", "base-url"),
        ("NONESSENTIAL", "nonessential-traffic"),
        ("nonessential", "nonessential-traffic"),
        ("Couldn't reach", "unreachable"),
        ("network", "unreachable"),
        ("did not start", "did-not-start"),
    ];
    let line = out.lines().rev().find(|l| {
        let l = l.to_ascii_lowercase();
        l.contains("remote control") || l.contains("remote-control") || l.contains("[bridge")
    })?;
    let lower = line.to_ascii_lowercase();
    Some(
        SAID.iter()
            .find(|(k, _)| lower.contains(&k.to_ascii_lowercase()))
            .map_or("other", |(_, w)| w),
    )
}

/// A command, its exit code and what it printed, stopped after `timeout`. With `no_caps`, the
/// child has none of the ambient capabilities a container gives every process: bubblewrap, which Claude Code's sandbox runs commands in, refuses to start with
/// capabilities it wasn't given as setuid ("Unexpected capabilities but not setuid"), seen on
/// githost.ai. Cleared, a program that isn't setuid starts with none, and the sandbox works.
pub(crate) fn run_as(
    program: &str,
    args: &[String],
    cwd: Option<&std::path::Path>,
    env: &[(String, String)],
    timeout: Duration,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] no_caps: bool,
) -> Res<(i32, String, String)> {
    let mut c = Command::new(program);
    // Ambient capabilities are Linux's; elsewhere (a developer's macOS) there are none to clear.
    #[cfg(target_os = "linux")]
    if no_caps {
        use std::os::unix::process::CommandExt;
        // Between fork and exec: only the one async-signal-safe call, whose failure is the child's.
        unsafe {
            c.pre_exec(|| {
                if libc::prctl(
                    libc::PR_CAP_AMBIENT,
                    libc::PR_CAP_AMBIENT_CLEAR_ALL,
                    0,
                    0,
                    0,
                ) != 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    c.args(args)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(d) = cwd {
        c.current_dir(d);
    }
    let mut child = c.spawn().map_err(|e| format!("{program}: {e}"))?;
    // Read both pipes on threads so a chatty child can't block on a full pipe. What they read is
    // shared as it comes: a process the child leaves behind (Claude Code's daemon, or one it
    // starts) can hold the pipes open for ever, and its end must never wait on that.
    let out = Arc::new(Mutex::new(Vec::new()));
    let err = Arc::new(Mutex::new(Vec::new()));
    let (done_tx, done_rx) = mpsc::channel::<()>();
    for (pipe, into) in [
        (
            child
                .stdout
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
            out.clone(),
        ),
        (
            child
                .stderr
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
            err.clone(),
        ),
    ] {
        let done = done_tx.clone();
        std::thread::spawn(move || {
            if let Some(mut pipe) = pipe {
                let mut buf = [0u8; 8192];
                while let Ok(n) = pipe.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    into.lock().unwrap().extend_from_slice(&buf[..n]);
                }
            }
            let _ = done.send(());
        });
    }
    drop(done_tx);
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break s;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "{program} {}: no answer in {}s",
                args.first().map(String::as_str).unwrap_or(""),
                timeout.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    // It has exited: what it wrote is in the pipes. Both readers finish at once unless something
    // it left running still holds them; then what was read by now is the answer.
    let pipes_by = Instant::now() + PIPES_AFTER_EXIT;
    for _ in 0..2 {
        if done_rx
            .recv_timeout(pipes_by.saturating_duration_since(Instant::now()))
            .is_err()
        {
            break;
        }
    }
    let text = |b: &Arc<Mutex<Vec<u8>>>| String::from_utf8_lossy(&b.lock().unwrap()).into_owned();
    Ok((status.code().unwrap_or(-1), text(&out), text(&err)))
}

/// How long a finished child's pipes are read for: a process it left running may hold them open.
const PIPES_AFTER_EXIT: Duration = Duration::from_secs(3);

/// `--remote-control <name>` for a session under Remote Control, with its name given so the flag's
/// optional value never takes the next argument.
fn remote_control(l: &Launch) -> Vec<String> {
    if l.remote_control {
        vec!["--remote-control".into(), l.name.clone()]
    } else {
        Vec::new()
    }
}

impl Claude {
    /// Flags that Claude Code doesn't restore on a plain resume.
    fn config_flags(&self, l: &Launch) -> Vec<String> {
        let mut a = vec![
            "--settings".into(),
            l.settings.display().to_string(),
            "--mcp-config".into(),
            l.mcp.display().to_string(),
        ];
        if self.strict_mcp {
            a.push("--strict-mcp-config".into());
        }
        if let Some(src) = &self.setting_sources {
            a.extend(["--setting-sources".into(), src.clone()]);
        }
        if let Some(p) = &self.plugin_dir {
            a.extend(["--plugin-dir".into(), p.display().to_string()]);
        }
        a
    }

    /// The model and effort a session is launched with: githost's, else this runner's own, each
    /// left to Claude Code when neither says.
    fn runs_on(&self, l: &Launch) -> Vec<String> {
        let mut a = Vec::new();
        if let Some(m) = l.model.as_ref().or(self.model.as_ref()) {
            a.extend(["--model".into(), m.clone()]);
        }
        if let Some(e) = l.effort.as_ref().or(self.effort.as_ref()) {
            a.extend(["--effort".into(), e.clone()]);
        }
        a
    }

    pub fn start(&self, l: &Launch) -> Res<Native> {
        if l.remote_control {
            self.no_caps
                .store(true, std::sync::atomic::Ordering::Relaxed);
            self.daemon_without_caps(&l.env)?;
        }
        let before = crate::util::now() * 1000 - 5000;
        let mut args = vec![
            "--bg".to_string(),
            l.prompt.clone(),
            "--session-id".into(),
            l.session_uuid.clone(),
            "--name".into(),
            l.name.clone(),
            "--no-chrome".into(),
        ];
        if let Some(m) = &self.permission_mode {
            args.extend(["--permission-mode".into(), m.clone()]);
        }
        // Like the rest, kept by Claude Code and used again at each resume.
        args.extend(self.runs_on(l));
        args.extend(self.config_flags(l));
        args.extend(remote_control(l));
        let (code, out, err) = run_as(
            &self.program,
            &args,
            Some(&l.workdir),
            &l.env,
            Duration::from_secs(120),
            l.remote_control,
        )?;
        if code != 0 {
            return Err(format!(
                "claude --bg exited {code}: {}",
                last_lines(&err, &out)
            ));
        }
        let short = out
            .lines()
            .find(|x| x.contains("backgrounded"))
            .and_then(|x| x.split('·').nth(1))
            .map(|s| s.trim().to_string());
        // Prefer the conversation id we chose; otherwise the newest row in this folder.
        let rows = self.list(&l.env).unwrap_or_default();
        if let Some(r) = rows
            .iter()
            .find(|r| r.session_id.as_deref() == Some(&l.session_uuid))
        {
            return Ok(Native {
                id: r.id.clone().or(short).unwrap_or_default(),
                session_id: l.session_uuid.clone(),
            });
        }
        let cwd = l.workdir.display().to_string();
        if let Some(r) = rows
            .iter()
            .filter(|r| r.cwd == cwd && r.started_at >= before)
            .max_by_key(|r| r.started_at)
            && let Some(sid) = &r.session_id
        {
            return Ok(Native {
                id: r.id.clone().or(short).unwrap_or_default(),
                session_id: sid.clone(),
            });
        }
        match short {
            Some(s) => Ok(Native {
                id: s,
                session_id: l.session_uuid.clone(),
            }),
            None => Err(format!(
                "claude --bg printed no session: {}",
                last_lines(&out, &err)
            )),
        }
    }

    /// Resume an asleep session in the background. Returns its ids, which change when Claude Code
    /// continues it as a copy (it prints a `note:` line naming the new one).
    ///
    /// Under Remote Control with nothing to tell it, `claude respawn` instead: it reattaches the
    /// same Remote Control session, so the owner's link in the Claude app stays the same, where a
    /// resume makes a copy with a new one (agent-programs' E36). It takes no prompt, and it needs
    /// the session's record in `~/.claude/jobs`; failing (a new container whose saved memory lacks
    /// it), it's a resume, and a new link.
    pub fn wake(&self, n: &Native, l: &Launch) -> Res<Native> {
        if l.remote_control {
            self.no_caps
                .store(true, std::sync::atomic::Ordering::Relaxed);
            self.daemon_without_caps(&l.env)?;
            if l.prompt.is_empty()
                && !l.rechosen
                && !n.id.is_empty()
                && let Ok((0, _, _)) = run_as(
                    &self.program,
                    &["respawn".into(), n.id.clone()],
                    Some(&l.workdir),
                    &l.env,
                    Duration::from_secs(120),
                    true,
                )
            {
                return Ok(n.clone());
            }
        }
        let mut args = vec!["--resume".to_string(), n.session_id.clone(), "--bg".into()];
        // A resume given any flag goes on in a copy (below), so a new model or effort comes with the
        // rest rather than alone.
        let flags = self.resume_repeats_flags || l.rechosen;
        if flags {
            args.push("--no-chrome".into());
            args.extend(self.runs_on(l));
            args.extend(self.config_flags(l));
        }
        args.extend(remote_control(l));
        // A resume after a stop says why it's back (a wake has nothing to add).
        if !l.prompt.is_empty() {
            args.push(l.prompt.clone());
        }
        let (code, out, err) = run_as(
            &self.program,
            &args,
            Some(&l.workdir),
            &l.env,
            Duration::from_secs(120),
            l.remote_control,
        )?;
        if code != 0 {
            return Err(format!(
                "claude --resume exited {code}: {}",
                last_lines(&err, &out)
            ));
        }
        let mut next = n.clone();
        let all = format!("{out}\n{err}");
        if let Some(note) = all.lines().find(|x| x.trim_start().starts_with("note:"))
            && let Some(u) = note
                .split(|c: char| !(c.is_ascii_hexdigit() || c == '-'))
                .find(|w| w.len() == 36 && w.matches('-').count() == 4)
        {
            next.session_id = u.to_string();
        }
        if let Some(s) = out
            .lines()
            .find(|x| x.contains("backgrounded"))
            .and_then(|x| x.split('·').nth(1))
            // "b87ea46e (idle — send a prompt to start)" when it has nothing to do yet.
            .and_then(|x| x.split_whitespace().next())
        {
            next.id = s.to_string();
        }
        // A session's short id begins its long one. Another is a copy of the conversation, which
        // Claude Code 2.1.348 makes whenever a resume is given its flags again, saying nothing. With
        // githost's flags it's the session from here on. Without them, it's one nobody would watch.
        if !next.id.is_empty() && !next.session_id.starts_with(&next.id) && flags {
            let rows = self.list(&l.env).unwrap_or_default();
            if let Some(sid) = rows
                .iter()
                .find(|r| r.id.as_deref() == Some(next.id.as_str()))
                .and_then(|r| r.session_id.clone())
            {
                next.session_id = sid;
            }
        }
        if !next.id.is_empty() && !next.session_id.starts_with(&next.id) {
            let _ = self.stop(&next, &l.env);
            return Err(format!(
                "Claude Code opened a copy of the conversation ({}) instead of going on with it: {}",
                next.id,
                last_lines(&out, &err)
            ));
        }
        Ok(next)
    }

    /// Claude Code's background sessions are started by its daemon, not by the command that asks
    /// for one, so they have what the daemon has. A daemon with the container's ambient
    /// capabilities (started before this runner's first launch under Remote Control, by a listing,
    /// or by something of the agent's) gives them to a session whose sandbox then can't start. It's stopped and started again
    /// without them, but only while no session runs under it, since stopping it stops them all:
    /// otherwise the launch fails, saying why.
    fn daemon_without_caps(&self, env: &[(String, String)]) -> Res<()> {
        let Some(home) = env
            .iter()
            .find(|(k, _)| k == "HOME")
            .map(|(_, v)| std::path::PathBuf::from(v))
            .or_else(|| std::env::var_os("HOME").map(Into::into))
        else {
            return Ok(());
        };
        let Some(pid) = std::fs::read(home.join(".claude").join("daemon.lock"))
            .ok()
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
            .and_then(|v| v["pid"].as_i64())
            .filter(|p| *p > 1)
        else {
            return Ok(());
        };
        if !has_ambient_caps(pid) {
            return Ok(());
        }
        if self.list(env)?.iter().any(Row::alive) {
            return Err(
                "Claude Code's daemon here has the container's capabilities, so a session it starts \
                 can't run its sandbox, and sessions are running under it: it can't be started again \
                 without them until they've stopped"
                    .into(),
            );
        }
        let _ = run_as(
            &self.program,
            &["daemon".into(), "stop".into(), "--any".into()],
            None,
            env,
            Duration::from_secs(30),
            true,
        );
        let pid = pid as libc::pid_t;
        for _ in 0..50 {
            if unsafe { libc::kill(pid, 0) } != 0 {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        unsafe { libc::kill(pid, libc::SIGKILL) };
        Ok(())
    }

    /// The session's Remote Control link, as its terminal shows it (`/remote-control is active ·
    /// … https://claude.ai/code/session_…`), if it has printed it yet.
    /// Without one, why not, as far as its log says ([`remote_problem`]).
    pub fn remote_url(
        &self,
        n: &Native,
        env: &[(String, String)],
    ) -> (Option<String>, Option<&'static str>) {
        let Ok((0, out, _)) = run_as(
            &self.program,
            &["logs".into(), n.id.clone()],
            None,
            env,
            Duration::from_secs(30),
            self.no_caps.load(std::sync::atomic::Ordering::Relaxed),
        ) else {
            return (None, Some("unreadable-log"));
        };
        match remote_link(&out) {
            Some(u) => (Some(u), None),
            None => (None, remote_problem(&out)),
        }
    }

    pub fn stop(&self, n: &Native, env: &[(String, String)]) -> Res<()> {
        let (code, out, err) = run_as(
            &self.program,
            &["stop".into(), n.id.clone()],
            None,
            env,
            Duration::from_secs(60),
            self.no_caps.load(std::sync::atomic::Ordering::Relaxed),
        )?;
        if code != 0 {
            return Err(format!(
                "claude stop exited {code}: {}",
                last_lines(&err, &out)
            ));
        }
        Ok(())
    }

    pub fn list(&self, env: &[(String, String)]) -> Res<Vec<Row>> {
        let (code, out, err) = run_as(
            &self.program,
            &["agents".into(), "--json".into(), "--all".into()],
            None,
            env,
            Duration::from_secs(60),
            self.no_caps.load(std::sync::atomic::Ordering::Relaxed),
        )?;
        if code != 0 {
            return Err(format!(
                "claude agents exited {code}: {}",
                last_lines(&err, &out)
            ));
        }
        serde_json::from_str(out.trim()).map_err(|e| format!("claude agents --json: {e}"))
    }
}

fn last_lines(a: &str, b: &str) -> String {
    let s = if a.trim().is_empty() { b } else { a };
    let lines: Vec<&str> = s.trim().lines().collect();
    lines[lines.len().saturating_sub(3)..].join(" / ")
}

// How a turn ended, read from Claude Code's conversation file and said in githost's causes
// (crate::cause): what's Claude Code's stays here, at githostd's edge.

/// The end of a conversation file, its last record first.
pub(crate) fn last_records(conversation: &Path) -> Vec<serde_json::Value> {
    use std::io::{Seek, SeekFrom};
    let mut b = Vec::new();
    let read = || -> std::io::Result<Vec<u8>> {
        let mut f = std::fs::File::open(conversation)?;
        let len = f.metadata()?.len();
        f.seek(SeekFrom::Start(len.saturating_sub(256 << 10)))?;
        f.read_to_end(&mut b)?;
        Ok(b)
    };
    String::from_utf8_lossy(&read().unwrap_or_default())
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

/// A record of something said, by either side, rather than one of Claude Code's own.
pub(crate) fn is_said(v: &serde_json::Value) -> bool {
    matches!(v["type"].as_str(), Some("assistant" | "user"))
}

/// How long a session asleep on a usage limit that didn't say when it resets waits before githost
/// wakes it to try again.
pub(crate) const LIMIT_WAIT_SECS: i64 = 3600;

/// How githost's plugin answers in the model's place once the agent's budget is spent
/// (plugins/githost/hooks/register.ts, SPENT), and how githost's model gateway begins its refusal
/// (apps/auth/src/claude/claude-ops.ts, SPENT), which Claude Code quotes in an API error: the turn
/// ends with either.
const BUDGET_SPENT: &str = "This agent's budget is spent";

/// The error type githost's model gateway is to answer with once the agent's budget is spent
/// (platform's agent-life plan, piece 3), in place of the sentence.
const BUDGET_EXCEEDED: &str = "budget_exceeded_error";

/// How the conversation's last turn ended, when it ended without an answer.
#[derive(Debug, PartialEq)]
pub(crate) struct TurnEnd {
    /// Why, in githost's causes: `budget-spent`, `limit`, `provider-away`, `credential` or
    /// `turn-refused`.
    pub cause: Cause,
    /// What the harness said, for people (at most 200 characters).
    pub text: String,
    /// When a limit resets (epoch ms).
    pub until: Option<i64>,
}

impl TurnEnd {
    /// Whether what it's sent next may get through (a limit, or the provider away), so a message
    /// wakes it; otherwise it would fail again, and githost doesn't wake it.
    pub fn passing(&self) -> bool {
        matches!(
            self.cause,
            Cause::Limit | Cause::ProviderAway | Cause::BudgetSpent
        )
    }

    /// Whether githost brings the session back by itself once it lifts: at `until`, or when its
    /// budget is raised. Only then is it put to sleep before its idle timeout. Asleep on anything
    /// else (the provider away, a rate limit with no time), it would wait for something sent through
    /// githost, which a session with a timeout of 0 may never get.
    pub fn comes_back(&self) -> bool {
        self.until.is_some() || self.cause == Cause::BudgetSpent
    }

    /// When githost is to wake it from a limit, said at `now` (both epoch ms). A reset gone by
    /// (it passed as the session was put to sleep, or while githost was away) is a minute from now:
    /// githost schedules no wake for a time that has passed.
    pub fn wakes_at(&self, now: i64) -> Option<i64> {
        self.until.map(|u| u.max(now + 60_000))
    }

    /// Whether githost's gateway refused the call, rather than its plugin, which answers in githost's
    /// words alone. The gateway refuses with a little of the budget still left, so githost may not
    /// know that it's spent.
    pub fn refused_at_gateway(&self) -> bool {
        self.cause == Cause::BudgetSpent && !self.text.starts_with(BUDGET_SPENT)
    }
}

/// How the conversation's last turn ended, if not with an answer: Claude Code's process ends as
/// after any turn, so without this the session looks asleep with its work done.
pub(crate) fn turn_end(conversation: &Path) -> Option<TurnEnd> {
    let last = last_records(conversation).into_iter().find(is_said)?;
    let text = last["message"]["content"][0]["text"].as_str();
    // Held at its budget: the plugin answers in the model's place, or the gateway refuses.
    // The plugin's answer begins with the words; the gateway's are quoted inside an API error, and
    // looked for only there, since an agent may well write about budgets in an answer of its own.
    let refused = last["isApiErrorMessage"] == json!(true)
        && (last["apiErrorType"] == BUDGET_EXCEEDED
            || text.is_some_and(|t| t.contains(BUDGET_SPENT) || t.contains(BUDGET_EXCEEDED)));
    if last["type"] == "assistant" && (refused || text.is_some_and(|t| t.starts_with(BUDGET_SPENT)))
    {
        return Some(TurnEnd {
            cause: Cause::BudgetSpent,
            text: text.unwrap_or(BUDGET_SPENT).chars().take(200).collect(),
            until: None,
        });
    }
    if last["isApiErrorMessage"] != json!(true) {
        return None;
    }
    let text: String = text.unwrap_or("an error").chars().take(200).collect();
    // Claude Code says a usage limit several ways (2.1.3xx: `apiError` "usage_limit_reached",
    // `quotaLimits`, "You've hit your weekly limit · resets 2am (UTC)"): any of them is a limit.
    let status = last["apiErrorStatus"].as_u64();
    let usage = last["error"] == json!("rate_limit")
        || last["apiError"] == json!("usage_limit_reached")
        || last["quotaLimits"]["status"] == json!("rejected")
        || text.contains("hit your")
        || text.contains("usage limit")
        || text.contains("limit reached");
    // A limit or the provider away (5xx) passes: Claude Code gave up on it after its own tries, and
    // what comes next may well go through. Anything else the API refused it would refuse again.
    let cause = if usage || status == Some(429) {
        Cause::Limit
    } else if status.is_some_and(|s| s >= 500) {
        Cause::ProviderAway
    } else if matches!(status, Some(401 | 403))
        || last["apiErrorType"] == json!("authentication_error")
    {
        Cause::Credential
    } else {
        Cause::TurnRefused
    };
    // When the limit resets, as Claude Code noted it: seconds or milliseconds since the epoch, or
    // a time in words. A usage limit that doesn't say waits an hour: asleep with no time, nothing
    // would wake it but a message, and a limit is often hit with nobody about to send one. A rate
    // limit that doesn't say has no time: what it's sent next wakes it.
    let at = |v: &serde_json::Value| {
        v.as_i64()
            .map(|n| if n < 100_000_000_000 { n * 1000 } else { n })
            .or_else(|| {
                v.as_str()
                    .and_then(crate::util::parse_time)
                    .map(|t| t * 1000)
            })
    };
    let until = at(&last["apiErrorParams"]["rate_limit_info"]["resetsAt"])
        .or_else(|| at(&last["quotaLimits"]["resetsAt"]))
        .or_else(|| usage.then(|| (crate::util::now() + LIMIT_WAIT_SECS) * 1000))
        .filter(|_| cause == Cause::Limit);
    Some(TurnEnd { cause, text, until })
}

/// Whether the conversation's last turn was under way when its process went: its last record said is
/// a prompt or a tool's result the model hadn't answered, or the model asking for a tool. Read only
/// where nothing ran it to its end, as when the machine stopped under it. One that ended, with an
/// answer or without (`turn_end`), or was interrupted, wasn't; nor was a command a person ran at the
/// terminal. A model cut off in the middle of plain text reads as ended: Claude Code writes no sign
/// of a turn's end on every answer, so only a turn that certainly had more to do counts, and an
/// agent at rest is never woken for one it had finished.
pub(crate) fn mid_turn(conversation: &Path) -> bool {
    let Some(last) = last_records(conversation).into_iter().find(is_said) else {
        return false;
    };
    if last["isApiErrorMessage"] == json!(true) || last["isMeta"] == json!(true) {
        return false;
    }
    let content = &last["message"]["content"];
    let blocks = content.as_array().map(Vec::as_slice).unwrap_or_default();
    let text = content
        .as_str()
        .or_else(|| blocks.first().and_then(|b| b["text"].as_str()))
        .unwrap_or_default();
    match last["type"].as_str() {
        Some("user") => !text.starts_with("[Request interrupted"),
        Some("assistant") => {
            last["message"]["stop_reason"] == json!("tool_use")
                || blocks.iter().any(|b| b["type"] == json!("tool_use"))
        }
        _ => false,
    }
}

/// What the conversation's newest answer really ran on.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Ran {
    /// The model that answered, which can differ from the one asked for.
    pub model: String,
    /// The effort sent; None when the request had none, since the model has no effort setting.
    pub effort: Option<String>,
}

/// What the conversation's newest answer ran on, or None when the file doesn't say, which isn't a
/// guess at what was chosen. Only the main conversation's answers count: a subagent's or one of
/// Claude Code's own small calls may use another model. So does only an answer whose request is in
/// the file: a resumed conversation begins with its old answers copied in without theirs, and they
/// say what it ran on before.
/// How Claude Code names the main conversation's requests: at a terminal and under `--bg`, and run
/// headless with `-p` (2.1.353). Its other sources (its own small calls, a subagent's) aren't listed
/// in its docs, so the main ones are named here and anything else is left out.
const MAIN_THREAD: [&str; 2] = ["repl_main_thread", "sdk"];

pub(crate) fn ran(conversation: &Path) -> Option<Ran> {
    let records = last_records(conversation);
    records.iter().enumerate().find_map(|(i, answer)| {
        if answer["type"] != "assistant" || answer["isSidechain"] == json!(true) {
            return None;
        }
        let model = answer["message"]["model"]
            .as_str()
            .filter(|m| !m.is_empty() && *m != "<synthetic>")?;
        let id = answer["requestRef"].as_str()?;
        let request = records[i..].iter().find(|r| {
            r["type"] == "api-request"
                && r["id"] == id
                && r["querySource"]
                    .as_str()
                    .is_some_and(|q| MAIN_THREAD.contains(&q))
        })?;
        Some(Ran {
            model: model.to_string(),
            effort: request["params"]["output_config"]["effort"]
                .as_str()
                .map(String::from),
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_ran_is_the_newest_main_answers_whose_request_is_there() {
        let p = std::env::temp_dir().join(format!("githostd-ran-{}.jsonl", std::process::id()));
        let says = |lines: &[serde_json::Value]| {
            let text: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
            std::fs::write(&p, text.join("\n")).unwrap();
            ran(&p)
        };
        let request = |id: &str, source: &str, effort: Option<&str>| {
            let mut r = json!({ "type": "api-request", "id": id, "querySource": source,
                "params": { "model": "claude-opus-5-5" } });
            if let Some(e) = effort {
                r["params"]["output_config"] = json!({ "effort": e });
            }
            r
        };
        let answer = |id: Option<&str>, model: &str| {
            json!({ "type": "assistant", "isSidechain": false, "requestRef": id,
                "requestedModel": "claude-opus-5-5", "message": { "model": model } })
        };
        let on = |model: &str, effort: Option<&str>| {
            Some(Ran {
                model: model.into(),
                effort: effort.map(String::from),
            })
        };
        const MAIN: &str = "repl_main_thread";
        let first = [
            request("a", MAIN, Some("medium")),
            answer(Some("a"), "claude-opus-5-5"),
        ];
        assert_eq!(says(&first), on("claude-opus-5-5", Some("medium")));
        // Run headless with `-p`, every main request is the SDK's.
        assert_eq!(
            says(&[
                request("a", "sdk", Some("high")),
                answer(Some("a"), "claude-opus-5-5"),
            ]),
            on("claude-opus-5-5", Some("high"))
        );
        // One request answered in several lines, one per content block: the newest says.
        assert_eq!(
            says(&[
                request("a", MAIN, Some("low")),
                answer(Some("a"), "claude-sonnet-5-5"),
                answer(Some("a"), "claude-sonnet-5-5"),
            ]),
            on("claude-sonnet-5-5", Some("low"))
        );
        // The model that answered, not the one asked for; and no effort sent is said as none.
        assert_eq!(
            says(&[
                request("a", MAIN, None),
                answer(Some("a"), "claude-haiku-4-5")
            ]),
            on("claude-haiku-4-5", None)
        );
        // A resume's copied answers have no request here, and Claude Code's own words no model.
        assert_eq!(says(&[answer(Some("old"), "claude-sonnet-5-5")]), None);
        assert_eq!(says(&[answer(None, "<synthetic>")]), None);
        // Neither a subagent's answer nor a small call of Claude Code's own hides the last main one.
        let mut side = answer(Some("b"), "claude-haiku-5-5");
        side["isSidechain"] = json!(true);
        let mut lines = first.to_vec();
        lines.extend([
            request("b", MAIN, Some("low")),
            side,
            request("c", "session_summary", Some("low")),
            answer(Some("c"), "claude-haiku-5-5"),
            answer(None, "<synthetic>"),
        ]);
        assert_eq!(says(&lines), on("claude-opus-5-5", Some("medium")));
        assert_eq!(ran(Path::new("/nowhere")), None);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn a_remote_control_link_is_read_from_the_terminal_and_nothing_else_is() {
        let out = "\u{1b}[2m/remote-control is active · open in the Claude app · \
                   https://claude.ai/code/session_01AbC-x_9\u{1b}[0m\n> working";
        assert_eq!(
            remote_link(out).as_deref(),
            Some("https://claude.ai/code/session_01AbC-x_9")
        );
        assert_eq!(remote_link("https://claude.ai/code/"), None);
        assert_eq!(remote_link("see https://claude.ai/settings"), None);
        let long = format!("https://claude.ai/code/{}", "a".repeat(201));
        assert_eq!(remote_link(&long), None);
    }

    #[test]
    fn why_a_session_has_no_link_is_said_in_githostds_own_words() {
        assert_eq!(remote_problem("hello\nnothing here"), None);
        assert_eq!(
            remote_problem("x\nEnable Remote Control? (y/n) \n"),
            Some("asked-consent")
        );
        assert_eq!(
            remote_problem(
                "Error: Remote Control did not start, because sessions would skip part or all of the --settings file /a/b"
            ),
            Some("refused-settings")
        );
        assert_eq!(
            remote_problem("[bridge:init] something new and odd"),
            Some("other")
        );
        assert_eq!(
            remote_problem("Remote Control did not start: \"x\" got no answer."),
            Some("did-not-start")
        );
        assert!(!has_ambient_caps(i64::from(i32::MAX)));
    }

    /// `claude --bg` exits at once, and what it started may hold its output open for as long as
    /// the container lives: a start on githost.ai waited on that for ever, its session "starting".
    #[test]
    fn a_child_that_leaves_its_pipes_held_is_answered_when_it_exits() {
        let began = Instant::now();
        let (code, out, _) = run_as(
            "/bin/sh",
            &[
                "-c".into(),
                "echo backgrounded; (sleep 60 &) ; exit 0".into(),
            ],
            None,
            &[("PATH".into(), "/usr/bin:/bin".into())],
            Duration::from_secs(30),
            false,
        )
        .unwrap();
        assert_eq!(code, 0);
        assert_eq!(out.trim(), "backgrounded");
        assert!(
            began.elapsed() < Duration::from_secs(10),
            "waited {:?} on a pipe its grandchild held",
            began.elapsed()
        );
    }

    fn row(status: Option<&str>, state: Option<&str>) -> Row {
        serde_json::from_value(serde_json::json!({ "status": status, "state": state })).unwrap()
    }

    #[test]
    fn sleeps_when_quiet_and_never_in_a_turn() {
        assert!(row(Some("idle"), Some("done")).may_sleep(120, 120));
        assert!(!row(Some("idle"), Some("done")).may_sleep(119, 120));
        assert!(row(None, Some("done")).may_sleep(120, 120));
        assert!(!row(Some("busy"), Some("working")).may_sleep(100_000, 120));
        assert!(!row(Some("busy"), Some("done")).may_sleep(100_000, 120));
        assert!(!row(None, Some("working")).may_sleep(100_000, 120));
        // Out of a turn, but read as still working: left for a while, not for good.
        assert!(!row(Some("idle"), Some("working")).may_sleep(WAITING_SECS - 1, 120));
        assert!(row(Some("idle"), Some("working")).may_sleep(WAITING_SECS, 120));
    }

    #[test]
    fn a_turn_is_under_way_only_while_the_model_or_a_tool_had_more_to_do() {
        let p = std::env::temp_dir().join(format!("githostd-mid-{}.jsonl", std::process::id()));
        let at = |lines: &[&str]| {
            std::fs::write(&p, lines.join("\n")).unwrap();
            mid_turn(&p)
        };
        let prompt = r#"{"type":"user","message":{"content":"go"}}"#;
        let tool = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}}],"stop_reason":null}}"#;
        let result = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#;
        let answer = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"done"}],"stop_reason":"end_turn"}}"#;
        let plain = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"done"}],"stop_reason":null}}"#;
        let after = r#"{"type":"system","subtype":"turn_duration"}"#;
        let failed = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"API Error: 529"}]},"isApiErrorMessage":true,"apiErrorStatus":529}"#;
        let stopped = r#"{"type":"user","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#;
        let command = r#"{"type":"user","isMeta":true,"message":{"content":"<local-command-stdout></local-command-stdout>"}}"#;
        // Told something, a tool running, or its result not yet answered: under way.
        assert!(at(&[prompt]));
        assert!(at(&[prompt, tool]));
        assert!(at(&[prompt, tool, result]));
        // Answered, with or without Claude Code saying the turn ended, and whatever it notes after.
        assert!(!at(&[prompt, tool, result, answer, after]));
        assert!(!at(&[prompt, plain]));
        // Ended without an answer, interrupted, or a person's own command: not under way.
        assert!(!at(&[prompt, failed]));
        assert!(!at(&[prompt, tool, stopped]));
        assert!(!at(&[prompt, answer, command]));
        // No conversation at all.
        assert!(!at(&[]));
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn a_turn_that_ended_without_an_answer_is_said_in_githosts_causes() {
        let p = std::env::temp_dir().join(format!("githostd-turn-{}.jsonl", std::process::id()));
        let said = r#"{"type":"user","message":{"content":"go"}}"#;
        // As Claude Code 2.1.348 writes it.
        let failed = r#"{"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"API Error: 400 away"}]},"isApiErrorMessage":true,"apiErrorStatus":400}"#;
        let after = r#"{"type":"system","subtype":"turn_duration"}"#;
        let answered =
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}"#;
        std::fs::write(&p, [said, failed, after].join("\n")).unwrap();
        let told = |text: &str, cause: Cause| {
            Some(TurnEnd {
                cause,
                text: text.to_string(),
                until: None,
            })
        };
        assert_eq!(
            turn_end(&p),
            told("API Error: 400 away", Cause::TurnRefused)
        );
        assert!(!turn_end(&p).unwrap().passing());
        // A limit, or the provider away, passes; a sign-in refused is the credential's.
        for (status, text, cause) in [
            (429, "API Error: 429 rate_limit_error", Cause::Limit),
            (529, "API Error: 529 overloaded_error", Cause::ProviderAway),
            (500, "API Error: 500 api_error", Cause::ProviderAway),
            (
                401,
                "API Error: 401 authentication_error",
                Cause::Credential,
            ),
        ] {
            let record = json!({"type": "assistant", "isApiErrorMessage": true,
                "apiErrorStatus": status, "message": {"content": [{"type": "text", "text": text}]}});
            std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
            assert_eq!(turn_end(&p), told(text, cause), "{status}");
            assert_eq!(
                turn_end(&p).unwrap().passing(),
                cause != Cause::Credential,
                "{status}"
            );
        }
        // A usage limit said only in words waits an hour, not for a message nobody may send.
        for text in [
            "You've hit your limit · resets 3pm (UTC)",
            "You've hit your weekly limit",
            "Claude usage limit reached",
            "5-hour limit reached",
        ] {
            let record = json!({"type": "assistant", "isApiErrorMessage": true,
                "message": {"content": [{"type": "text", "text": text}]}});
            std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
            let f = turn_end(&p).unwrap();
            let hour = (crate::util::now() + LIMIT_WAIT_SECS) * 1000;
            assert!(f.cause == Cause::Limit && f.passing(), "{text}");
            assert!(
                f.until
                    .is_some_and(|u| (hour - 5000..=hour + 5000).contains(&u)),
                "{text}: {f:?}"
            );
        }
        // The weekly limit as Claude Code 2.1.3xx wrote it on githost.ai (2026-12-17 00:20Z):
        // asleep until it resets, not failed.
        let weekly = r#"{"type":"assistant","isApiErrorMessage":true,"apiErrorStatus":429,"apiErrorType":"rate_limit_error","error":"rate_limit","apiError":"usage_limit_reached","apiErrorParams":{"rate_limit_info":{"status":"rejected","resetsAt":1797472800,"rateLimitType":"seven_day","overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false},"plan_limit_line":"You've hit your weekly limit · resets 2am (UTC)"},"quotaLimits":{"status":"rejected","resetsAt":1797472800,"rateLimitType":"seven_day"},"message":{"model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"You've hit your weekly limit · resets 2am (UTC)"}]},"timestamp":"2026-12-17T00:20:48.395Z"}"#;
        std::fs::write(&p, [said, weekly, after].join("\n")).unwrap();
        assert_eq!(
            turn_end(&p),
            Some(TurnEnd {
                cause: Cause::Limit,
                text: "You've hit your weekly limit · resets 2am (UTC)".into(),
                until: Some(1_797_472_800_000),
            })
        );
        // Without its own reset time, quotaLimits' is used.
        let record = json!({"type": "assistant", "isApiErrorMessage": true,
            "apiError": "usage_limit_reached", "quotaLimits": {"status": "rejected", "resetsAt": 1_797_472_800},
            "message": {"content": [{"type": "text", "text": "API Error"}]}});
        std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
        assert_eq!(turn_end(&p).and_then(|f| f.until), Some(1_797_472_800_000));
        // A limit that says when it resets, in seconds or milliseconds.
        for resets in [json!(1_797_400_000), json!(1_797_400_000_000_i64)] {
            let record = json!({"type": "assistant", "isApiErrorMessage": true, "apiErrorStatus": 429,
                "apiErrorParams": {"rate_limit_info": {"resetsAt": resets}},
                "message": {"content": [{"type": "text", "text": "You've hit your limit"}]}});
            std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
            assert_eq!(turn_end(&p).and_then(|f| f.until), Some(1_797_400_000_000));
        }
        // A failure for good has no time to wait for.
        let record = json!({"type": "assistant", "isApiErrorMessage": true, "apiErrorStatus": 400,
            "apiErrorParams": {"rate_limit_info": {"resetsAt": 1_797_400_000}},
            "message": {"content": [{"type": "text", "text": "API Error: 400"}]}});
        std::fs::write(&p, [said, &record.to_string(), after].join("\n")).unwrap();
        assert_eq!(turn_end(&p).and_then(|f| f.until), None);
        std::fs::write(&p, [said, failed, after].join("\n")).unwrap();
        // It went on afterwards.
        std::fs::write(&p, [said, failed, said, answered, after].join("\n")).unwrap();
        assert_eq!(turn_end(&p), None);
        assert_eq!(turn_end(Path::new("/nowhere")), None);
        // Held at its budget: the plugin's answer in the model's place ends the turn.
        let spent = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"This agent's budget is spent, so nothing more was sent to the model."}]}}"#;
        std::fs::write(&p, [said, spent, after].join("\n")).unwrap();
        let budget = |p: &Path| turn_end(p).map(|t| t.cause);
        assert_eq!(budget(&p), Some(Cause::BudgetSpent));
        assert!(!turn_end(&p).unwrap().refused_at_gateway());
        // Or the gateway's refusal, as an API error.
        let refused = json!({"type": "assistant", "isApiErrorMessage": true, "apiErrorStatus": 402,
            "message": {"content": [{"type": "text", "text": "API Error: 402 {\"type\":\"error\",\"error\":{\"type\":\"budget_exceeded_error\"}}"}]}});
        std::fs::write(&p, [said, &refused.to_string(), after].join("\n")).unwrap();
        assert_eq!(budget(&p), Some(Cause::BudgetSpent));
        assert!(turn_end(&p).unwrap().refused_at_gateway());
        std::fs::write(&p, [said, spent, said, answered, after].join("\n")).unwrap();
        assert_eq!(budget(&p), None);
        // An ordinary answer that quotes both isn't one.
        let quotes = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"It says \"This agent's budget is spent\" and answers budget_exceeded_error."}]}}"#;
        std::fs::write(&p, [said, quotes, after].join("\n")).unwrap();
        assert_eq!(turn_end(&p), None);
        // Asleep before the idle timeout only for what githost wakes it from: not an outage, nor a
        // rate limit that doesn't say when it ends.
        let end = |cause, until| TurnEnd {
            cause,
            text: String::new(),
            until,
        };
        assert!(end(Cause::BudgetSpent, None).comes_back());
        assert!(end(Cause::Limit, Some(1)).comes_back());
        assert!(!end(Cause::Limit, None).comes_back());
        assert!(!end(Cause::ProviderAway, None).comes_back());
        // A reset still ahead is when it's woken; one gone by, a minute from now.
        assert_eq!(
            end(Cause::Limit, Some(900_000)).wakes_at(1_000),
            Some(900_000)
        );
        assert_eq!(end(Cause::Limit, Some(500)).wakes_at(1_000), Some(61_000));
        assert_eq!(end(Cause::Limit, None).wakes_at(1_000), None);
        let _ = std::fs::remove_file(&p);
    }
}
