//! The runner's configuration: `<home>/config.json`, written by `githostd register` and edited by
//! the person. Every field but `host` has a default.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct Config {
    /// githost's base URL.
    pub host: String,
    /// Sessions running at once, at most. githost never sends more; the runner refuses past it too.
    pub capacity: usize,
    /// Where agents' folders live (one per agent, kept across its sessions). Default `<home>/agents`.
    pub root: Option<PathBuf>,
    /// Where the credential helpers ask: a Unix socket path (default `<home>/githostd.sock`), or
    /// `tcp:127.0.0.1:<port>` (port 0: chosen once, then reused) where Unix sockets can't be bound.
    pub helper: Option<String>,
    /// The `claude` program.
    pub claude: String,
    /// githost's plugin (the mod), passed as `--plugin-dir`. None: no plugin.
    pub plugin_dir: Option<PathBuf>,
    /// `--permission-mode` for sessions, if any.
    pub permission_mode: Option<String>,
    /// Repeat the launch flags on `claude --resume <id> --bg`. Claude Code's docs (2026-12) say
    /// a resume by full ID after a stop carries them and not to repeat them; the first real run
    /// checks it (the wake check reports when they didn't come back).
    pub resume_repeats_flags: bool,
    /// Environment variables carried from the runner's own environment into sessions, beyond the
    /// basics (PATH, HOME, USER, LOGNAME, SHELL, LANG, TMPDIR, CLAUDE_CONFIG_DIR). Anything named
    /// here reaches the agent: a credential named here works from wherever the agent sends it.
    pub pass_env: Vec<String>,
    /// Refuse to start or wake a session below this much free disk.
    pub min_free_bytes: u64,
    /// Under disk pressure, remove ended agents' folders (work already kept) idle this long.
    pub reclaim_grace_secs: u64,
    /// Upload sessions' transcripts to githost as the run's log.
    pub transcripts: bool,
    /// Seconds between reconciles (harness list, states, transcripts, tokens).
    pub tick_secs: u64,
    /// Seconds between full reports to githost.
    pub report_secs: u64,
    /// Seconds after a wake by which the session's MCP must have asked for its token.
    pub wake_check_secs: u64,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            host: String::new(),
            capacity: 4,
            root: None,
            helper: None,
            claude: "claude".into(),
            plugin_dir: None,
            permission_mode: None,
            resume_repeats_flags: false,
            pass_env: Vec::new(),
            min_free_bytes: 5 << 30,
            reclaim_grace_secs: 24 * 3600,
            transcripts: true,
            tick_secs: 15,
            report_secs: 300,
            wake_check_secs: 60,
        }
    }
}

impl Config {
    pub fn load(home: &Path) -> Result<Config, String> {
        let p = home.join("config.json");
        let raw = std::fs::read(&p)
            .map_err(|e| format!("{}: {e} (run `githostd register` first)", p.display()))?;
        let c: Config =
            serde_json::from_slice(&raw).map_err(|e| format!("{}: {e}", p.display()))?;
        if c.host.is_empty() {
            return Err(format!("{}: `host` is required", p.display()));
        }
        Ok(c)
    }

    pub fn root(&self, home: &Path) -> PathBuf {
        self.root.clone().unwrap_or_else(|| home.join("agents"))
    }

    pub fn helper(&self, home: &Path) -> String {
        self.helper
            .clone()
            .unwrap_or_else(|| home.join("githostd.sock").display().to_string())
    }

    pub fn host(&self) -> &str {
        self.host.trim_end_matches('/')
    }
}

/// The runner's home: `--home`, else `$GITHOSTD_HOME`, else `~/.githostd`.
pub fn home(arg: Option<PathBuf>) -> PathBuf {
    arg.or_else(|| std::env::var_os("GITHOSTD_HOME").map(PathBuf::from))
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".githostd")
        })
}

/// The runner credential: `$GITHOSTD_TOKEN`, else `<home>/runner-token` (mode 0600).
/// (The OS keychain is the better home for it; see the notebook.)
pub fn runner_token(home: &Path) -> Result<String, String> {
    if let Ok(t) = std::env::var("GITHOSTD_TOKEN")
        && !t.is_empty()
    {
        return Ok(t);
    }
    let p = home.join("runner-token");
    let t = std::fs::read_to_string(&p)
        .map_err(|e| format!("{}: {e} (run `githostd register` first)", p.display()))?;
    Ok(t.trim().to_string())
}
