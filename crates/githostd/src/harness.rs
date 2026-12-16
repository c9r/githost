//! Claude Code as the harness: `claude --bg`, `claude --resume <id> --bg`, `claude stop`,
//! `claude agents --json --all`, as Claude Code's docs describe them (2026-12; the notebook says
//! which points the first real run must confirm). Claude Code's own supervisor keeps the processes;
//! the runner starts, wakes, stops and lists, and doesn't supervise.

use serde::Deserialize;
use std::path::PathBuf;
use std::process::{Command, Stdio};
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
const WAITING_SECS: i64 = 30 * 60;

pub struct Claude {
    pub program: String,
    pub plugin_dir: Option<PathBuf>,
    pub permission_mode: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub resume_repeats_flags: bool,
    pub setting_sources: Option<String>,
    pub strict_mcp: bool,
}

pub(crate) fn run(
    program: &str,
    args: &[String],
    cwd: Option<&std::path::Path>,
    env: &[(String, String)],
    timeout: Duration,
) -> Res<(i32, String, String)> {
    let mut c = Command::new(program);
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
    // Read both pipes on threads so a chatty child can't block on a full pipe.
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let to = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = std::io::Read::read_to_string(&mut out, &mut s);
        s
    });
    let te = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = std::io::Read::read_to_string(&mut err, &mut s);
        s
    });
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
    Ok((
        status.code().unwrap_or(-1),
        to.join().unwrap_or_default(),
        te.join().unwrap_or_default(),
    ))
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

    pub fn start(&self, l: &Launch) -> Res<Native> {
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
        if let Some(m) = &self.model {
            args.extend(["--model".into(), m.clone()]);
        }
        if let Some(e) = &self.effort {
            args.extend(["--effort".into(), e.clone()]);
        }
        args.extend(self.config_flags(l));
        let (code, out, err) = run(
            &self.program,
            &args,
            Some(&l.workdir),
            &l.env,
            Duration::from_secs(120),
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
    pub fn wake(&self, n: &Native, l: &Launch) -> Res<Native> {
        let mut args = vec!["--resume".to_string(), n.session_id.clone(), "--bg".into()];
        if self.resume_repeats_flags {
            args.push("--no-chrome".into());
            args.extend(self.config_flags(l));
        }
        // A resume after a stop says why it's back (a wake has nothing to add).
        if !l.prompt.is_empty() {
            args.push(l.prompt.clone());
        }
        let (code, out, err) = run(
            &self.program,
            &args,
            Some(&l.workdir),
            &l.env,
            Duration::from_secs(120),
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
        if !next.id.is_empty()
            && !next.session_id.starts_with(&next.id)
            && self.resume_repeats_flags
        {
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

    pub fn stop(&self, n: &Native, env: &[(String, String)]) -> Res<()> {
        let (code, out, err) = run(
            &self.program,
            &["stop".into(), n.id.clone()],
            None,
            env,
            Duration::from_secs(60),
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
        let (code, out, err) = run(
            &self.program,
            &["agents".into(), "--json".into(), "--all".into()],
            None,
            env,
            Duration::from_secs(60),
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
