//! What keeps the agents on a person's own computer apart.
//!
//! There every session runs as the person, beside githostd's own files (the runner's credential,
//! each session's settings, whose nonce the helper answers with that agent's token) and the other
//! agents' folders. Two things can read a file for a session, and each is held to the same walls:
//!
//! - **Its shell** runs in Claude Code's sandbox, so the walls are the sandbox's read rules
//!   (`sandbox`): githostd's folder whole, and the session's own folders given back. A folder is
//!   denied, never a list of what's in it, so an agent that arrives later is behind it too.
//! - **Claude Code's own tools** (Read, Edit, Grep and the rest) run outside the sandbox. A
//!   permission rule can't give back a folder inside a denied one, and follows no link. githostd is asked before each call instead
//!   (`githostd guard`, a PreToolUse hook in the session's settings), and decides from where the
//!   path really leads, links followed. A guard that can't answer refuses.
//! - **Claude Code itself** reads a file a message names with `@`, and any CLAUDE.md it comes to,
//!   which may be a link. No call is made, so the guard isn't asked. The first is turned off
//!   (`NO_MENTIONS`): the model gets the path and reads it with a tool. For the second there are
//!   `Read` permission rules (`rules`), which hold where a link leads. (`claudeMdExcludes` doesn't: it
//!   goes by the link's own path.)
//!
//! The rules are few and short for a reason. Claude Code gives them to the sandbox too, and a Mac's
//! takes only so much: past that, no command runs at all (2.1.348).
//!
//! The tools write only where the shell may. Anywhere else would undo the rest: a hook in the
//! folder's own settings, a line in the person's shell profile or a repository's git hook runs
//! outside the sandbox.
//!
//! In a container there's one agent, and the container is the wall (runner.rs `files`).

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Component, Path, PathBuf};

/// Kept in a file for each session, and read by `githostd guard`. A session outlives an upgrade of
/// githostd, so a file an older version wrote has to mean the same to a newer one.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Walls {
    /// Not read, nor anything in them, but for `read`.
    pub hidden: Vec<PathBuf>,
    /// The session's own, inside `hidden`.
    pub read: Vec<PathBuf>,
    /// Where its tools may write.
    pub write: Vec<PathBuf>,
    /// Inside `write`, what Claude Code acts on outside the sandbox: not the session's to change.
    pub kept: Vec<PathBuf>,
}

/// The folders a session has, and the ones it's kept from.
pub struct Places<'a> {
    /// githostd's folder.
    pub home: &'a Path,
    /// The agents' folders, which may be elsewhere.
    pub root: &'a Path,
    /// Claude Code's folder, where every session's conversation is.
    pub claude: &'a Path,
    pub workdir: &'a Path,
    pub tmp: &'a Path,
    /// githostd's files for this session: its git configuration, which its git reads.
    pub files: &'a Path,
    /// githostd's program, which its git runs.
    pub exe: &'a Path,
}

impl Walls {
    pub fn new(p: &Places) -> Walls {
        let real = |x: &Path| resolve(Path::new("/"), x).unwrap_or_else(|| x.to_path_buf());
        let projects = p.claude.join("projects");
        // What else Claude Code keeps there of its sessions' words and files, the computer's other
        // ones included, and the person's own sign-in. Not the whole folder: a session's shell
        // starts from a snapshot kept in it.
        let others = [
            ".credentials.json",
            "backups",
            "daemon",
            "daemon.log",
            "debug",
            "file-history",
            "history.jsonl",
            "jobs",
            "paste-cache",
            "plans",
            "sessions",
            "tasks",
            "todos",
        ];
        let mut read = vec![
            real(p.workdir),
            real(p.tmp),
            real(p.files),
            // Its own conversation's: Claude Code keeps a long result there, for it to read.
            real(&projects.join(project(&real(p.workdir)))),
        ];
        let mut hidden = vec![real(p.home), real(p.root), real(&projects)];
        hidden.extend(others.iter().map(|n| real(&p.claude.join(n))));
        let exe = real(p.exe);
        if hidden.iter().any(|h| under(&exe, h)) {
            read.push(exe);
        }
        let workdir = real(p.workdir);
        Walls {
            hidden,
            read,
            kept: vec![workdir.join(".claude"), workdir.join(".mcp.json")],
            write: vec![workdir, real(p.tmp)],
        }
    }

    /// The sandbox's read rules: what's hidden, and the session's own given back. `helper` is the
    /// Unix socket its git reaches githostd through, if it's one.
    pub fn sandbox(&self, helper: &str) -> (Vec<String>, Vec<String>) {
        let names = |v: &[PathBuf]| v.iter().map(|p| p.display().to_string()).collect();
        let (hidden, mut read): (_, Vec<String>) = (names(&self.hidden), names(&self.read));
        if !crate::helper::is_tcp(helper) {
            read.push(helper.to_string());
        }
        (hidden, read)
    }

    /// Claude Code's `Read` rules for what's hidden, its paths as it takes absolute ones (`//`). A rule
    /// can't give back a folder inside a denied one, so each step of the way down to the session's own
    /// is every name but that one, which covers an agent that arrives later.
    pub fn rules(&self) -> Vec<String> {
        let [home, root, projects, claudes @ ..] = &self.hidden[..] else {
            return Vec::new();
        };
        let at = |p: &Path| literal(&p.display().to_string());
        let mut out: Vec<String> = KEPT_FILES.iter().map(|n| at(&home.join(n))).collect();
        out.extend(claudes.iter().map(|p| at(p)));
        // The session's own, as `new` has them: its folder, its temporary one, its files, and the
        // folder of its conversation.
        let [workdir, tmp, files, conversation, ..] = &self.read[..] else {
            return Vec::new();
        };
        // A session's id is random, so its first letters tell it from any other.
        for own in [tmp, files] {
            if let (Some(up), Some(id)) = (own.parent(), own.file_name()) {
                let id: String = id.to_string_lossy().chars().take(8).collect();
                out.extend(differing(&id).iter().map(|n| format!("{}/{n}", at(up))));
            }
        }
        let Ok(login) = workdir.strip_prefix(root) else {
            return Vec::new();
        };
        let mut up = at(root);
        for name in login.components() {
            let name = name.as_os_str().to_string_lossy();
            out.extend(all_but(&name).iter().map(|n| format!("{up}/{n}")));
            up = format!("{up}/{}", literal(&name));
        }
        // Claude Code names a conversation's folder for the whole path: another agent's differs where
        // its login does.
        let name = conversation.file_name().unwrap_or_default();
        let (all, shared) = (name.to_string_lossy(), project(root) + "-");
        if let Some(login) = all.strip_prefix(&shared) {
            let up = format!("{}/{}", at(projects), literal(&shared));
            out.extend(all_but(login).iter().map(|n| format!("{up}{n}")));
        }
        out.iter().map(|p| format!("Read(/{p})")).collect()
    }

    /// Why this tool call is refused, if it is.
    pub fn refuse(&self, tool: &str, input: &Value, cwd: &Path) -> Option<String> {
        // Its commands are the sandbox's to hold, and another server's tools take no paths here.
        if matches!(tool, "Bash" | "Monitor") || tool.starts_with("mcp__") {
            return None;
        }
        let writes = matches!(tool, "Edit" | "MultiEdit" | "Write" | "NotebookEdit");
        let mut paths = Vec::new();
        named(input, &mut paths);
        if tool == "Glob"
            && let Some(p) = input["pattern"].as_str()
        {
            // The folder a pattern starts from: all before its first wildcard.
            let fixed = p.split(['*', '?', '[', '{']).next().unwrap_or("");
            paths.push(if fixed.len() == p.len() {
                p
            } else {
                fixed.rsplit_once('/').map_or("", |(d, _)| d)
            });
            if p.split('/').any(|c| c == "..") {
                return Some(format!("{p}: a pattern with `..` in it"));
            }
        }
        if matches!(tool, "Grep" | "Glob") {
            paths.push(".");
        }
        paths.iter().find_map(|p| {
            self.refuse_path(p, cwd, writes)
                .map(|why| format!("{p}: {why}"))
        })
    }

    fn refuse_path(&self, p: &str, cwd: &Path, writes: bool) -> Option<&'static str> {
        let p = p.strip_prefix("file://").unwrap_or(p);
        let p = match p.strip_prefix("~/") {
            Some(rest) => PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(rest),
            None => PathBuf::from(p),
        };
        let Some(at) = resolve(cwd, &p) else {
            return Some("githostd can't tell where this leads");
        };
        let within = |v: &[PathBuf]| v.iter().any(|b| under(&at, b));
        if writes {
            if !within(&self.write) {
                return Some("a session's tools write only in its own folder and its $TMPDIR");
            }
            if within(&self.kept) || at.components().any(|c| is_git(c)) {
                return Some("Claude Code and git act on this outside the sandbox");
            }
            return None;
        }
        // Linux shows every process's environment there, other sessions' too.
        if cfg!(target_os = "linux") && at.starts_with("/proc") {
            return Some("other processes' files");
        }
        if within(&self.read) {
            return None;
        }
        if within(&self.hidden) {
            return Some("githostd's own files, and other agents', aren't this session's to read");
        }
        if at.is_dir() && self.hidden.iter().any(|h| under(h, &at)) {
            return Some("this folder holds githostd's own files: name one inside it");
        }
        None
    }
}

/// A path as a pattern that means only itself.
fn literal(s: &str) -> String {
    s.chars()
        .flat_map(|c| {
            let special = "*?[]{}()!+@|\\".contains(c);
            special.then_some('\\').into_iter().chain([c])
        })
        .collect()
}

/// A set of every letter an agent's name, a session's id or a folder of Claude Code's can have, but
/// `c`, in either case, as a Mac's disk takes either. How it's written matters:
/// - it says what's in it, since Claude Code (2.1.348) takes `[!x]` and `[^x]` for sets with `x` in them;
/// - `-` comes first, since in a Mac's sandbox a set that ends in `-` has every letter in it;
/// - the letters are ranges, since a Mac's sandbox refuses a set that lists them one by one.
fn others(c: char) -> String {
    let mut set: String = "-._".chars().filter(|l| *l != c).collect();
    for (first, last) in [('0', '9'), ('A', 'Z'), ('a', 'z')] {
        let within = |l: char| (first..=last).contains(&l);
        let gap = [c.to_ascii_uppercase(), c.to_ascii_lowercase()]
            .into_iter()
            .find(|l| within(*l));
        let runs = match gap {
            None => vec![(first, last)],
            Some(g) => vec![
                (first, (g as u8 - 1) as char),
                ((g as u8 + 1) as char, last),
            ],
        };
        for (a, b) in runs {
            match a.cmp(&b) {
                std::cmp::Ordering::Less => set.push_str(&format!("{a}-{b}")),
                std::cmp::Ordering::Equal => set.push(a),
                std::cmp::Ordering::Greater => {}
            }
        }
    }
    format!("[{set}]")
}

/// Patterns for the names that differ from `name` at one of its letters.
fn differing(name: &str) -> Vec<String> {
    name.char_indices()
        .map(|(i, c)| format!("{}{}*", literal(&name[..i]), others(c)))
        .collect()
}

/// Patterns that between them match every name but `name`: those that differ at some letter, end
/// before it does, or go on after it.
fn all_but(name: &str) -> Vec<String> {
    let mut out = differing(name);
    out.extend(
        name.char_indices()
            .skip(1)
            .map(|(i, _)| literal(&name[..i])),
    );
    out.push(format!("{}?*", literal(name)));
    out
}

/// In githostd's folder, the files a link must not lead Claude Code to.
const KEPT_FILES: [&str; 5] = [
    "clones",
    "config.json",
    "records.jsonl",
    "runner-token",
    "state.json",
];

/// Whether an agent's shell could put something else at `path`: it's in the agents' folders or
/// githostd's, or in the temporary folder Claude Code lets every session's shell write
/// (`/tmp/claude`, or `/tmp/claude-<uid>`). By the path's own words, or where its folder leads.
pub fn agents_can_write(path: &Path, home: &Path, root: &Path) -> bool {
    let real = path.parent().and_then(|d| d.canonicalize().ok());
    [Some(path), real.as_deref()]
        .into_iter()
        .flatten()
        .any(|p| {
            let shared = ["/tmp", "/private/tmp"].iter().any(|t| {
                p.strip_prefix(t).is_ok_and(|rest| {
                    rest.iter()
                        .next()
                        .is_some_and(|n| n.to_string_lossy().starts_with("claude"))
                })
            });
            shared
                || [home, root]
                    .iter()
                    .any(|d| p.starts_with(d) || d.canonicalize().is_ok_and(|d| p.starts_with(d)))
        })
}

/// Claude Code's shared scratch folders, kept out of every session's shell. On Linux its sandbox
/// mounts them into each session the same, whatever `denyRead`/`allowRead` and `CLAUDE_CODE_TMPDIR`
/// say, and its shell doesn't need them: each session has its own temporary folder. On a Mac its
/// shell keeps its own working files there (2.1.348), so they stay.
pub fn shared_tmp() -> Vec<String> {
    if !cfg!(target_os = "linux") {
        return Vec::new();
    }
    let uid = unsafe { libc::getuid() };
    vec!["/tmp/claude".to_string(), format!("/tmp/claude-{uid}")]
}

/// In a session's environment: a file named with `@` isn't read into the message.
pub const NO_MENTIONS: (&str, &str) = ("CLAUDE_CODE_DISABLE_FILE_MENTIONS", "1");

/// The settings' hook: asks `githostd guard` before every tool call. Claude Code goes on with the
/// call when a hook fails in any way but exiting 2, or takes too long, so every failure is made that.
///
/// A running session keeps this command, and asks whichever githostd is installed by then. Change
/// `guard` or `--rules` and the sessions an older version started have every call refused: go on
/// answering the old form too.
pub fn hooks(exe: &str, rules: &str) -> Value {
    json!({ "PreToolUse": [{ "hooks": [{
        "type": "command",
        "command": format!("{exe} guard --rules {rules} || exit 2"),
        "onFailure": "block"
    }] }] })
}

/// The oldest Claude Code the walls were tried with (tests/walls.rs). One that doesn't know a setting
/// they rest on passes over it without a word, and there'd be no wall.
const OLDEST: [u32; 3] = [2, 1, 348];

/// Whether this Claude Code (`claude --version`) is one the walls are known to hold in.
pub fn new_enough(version: &str) -> Result<(), String> {
    let said = version.split_whitespace().next().unwrap_or("");
    let have: Vec<u32> = said.split('.').map_while(|n| n.parse().ok()).collect();
    if have.len() == 3 && have[..] >= OLDEST[..] {
        return Ok(());
    }
    let [a, b, c] = OLDEST;
    Err(format!(
        "no agent starts on this computer, as its Claude Code ({}) may not keep agents to their own \
         files: update it to {a}.{b}.{c} or later with `claude update`",
        if said.is_empty() {
            "of no known version"
        } else {
            said
        }
    ))
}

/// Whether Claude Code's sandbox can run here, and if not, what to do about it. On Linux it's
/// bubblewrap, with socat for its network: not always installed, and not always allowed to run
/// (Ubuntu's AppArmor rules on user namespaces, WSL 1, a container without the privileges). So it's
/// tried, the way Claude Code starts it, in the session's own environment.
#[cfg(target_os = "linux")]
pub fn sandbox_works(env: &[(String, String)]) -> Result<(), String> {
    const NO: &str = "no agent starts on this computer, as Claude Code's sandbox can't run here and \
                      nothing else would keep agents to their own files";
    let run = |program: &str, args: &[&str]| {
        std::process::Command::new(program)
            .args(args)
            .env_clear()
            .envs(env.iter().map(|(k, v)| (k, v)))
            .stdin(std::process::Stdio::null())
            .output()
    };
    if run("socat", &["-V"]).is_err() || run("bwrap", &["--version"]).is_err() {
        return Err(format!(
            "{NO}: install the packages `bubblewrap` and `socat`"
        ));
    }
    let tried = run(
        "bwrap",
        &[
            "--new-session",
            "--die-with-parent",
            "--ro-bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--unshare-net",
            "--unshare-pid",
            "--proc",
            "/proc",
            "--",
            "/bin/sh",
            "-c",
            // Claude Code's own second step, inside: Ubuntu can let bubblewrap start and stop this.
            "command -v unshare >/dev/null || exit 0; exec unshare --user --map-root-user true",
        ],
    )
    .map_err(|e| format!("{NO}: bwrap: {e}"))?;
    if tried.status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&tried.stderr);
    Err(format!(
        "{NO}: bubblewrap is installed but can't start ({}). \
         https://code.claude.com/docs/en/sandbox-troubleshooting says what to change",
        said.lines().last().unwrap_or("it gave no reason").trim()
    ))
}

/// On a Mac the sandbox is the system's own, always there.
#[cfg(not(target_os = "linux"))]
pub fn sandbox_works(_env: &[(String, String)]) -> Result<(), String> {
    Ok(())
}

/// `githostd guard --rules <file>`: the call Claude Code is about to make, on stdin. 0 lets it
/// go on; 2 refuses it, with why on stderr, which the model reads.
pub fn guard(rules: &Path, call: &[u8]) -> Result<(), String> {
    let walls: Walls = std::fs::read(rules)
        .map_err(|e| e.to_string())
        .and_then(|b| serde_json::from_slice(&b).map_err(|e| e.to_string()))
        .map_err(|e| format!("{}: {e}", rules.display()))?;
    let call: Value = serde_json::from_slice(call).map_err(|e| format!("the call: {e}"))?;
    let (Some(tool), Some(cwd)) = (call["tool_name"].as_str(), call["cwd"].as_str()) else {
        return Err("the call names no tool or folder".into());
    };
    match walls.refuse(tool, &call["tool_input"], Path::new(cwd)) {
        Some(why) => Err(why),
        None => Ok(()),
    }
}

/// Every path a tool's input names: the text under a key that says it's one, at any depth, so a
/// tool this build hasn't heard of is held too.
fn named<'a>(v: &'a Value, out: &mut Vec<&'a str>) {
    match v {
        Value::Object(o) => {
            for (k, v) in o {
                let k = k.to_ascii_lowercase();
                let says = ["path", "file", "dir", "folder", "cwd"]
                    .iter()
                    .any(|w| k.contains(w));
                match v {
                    Value::String(s) if says && !s.is_empty() => out.push(s),
                    Value::Array(a) if says => out.extend(a.iter().filter_map(Value::as_str)),
                    _ => {}
                }
                named(v, out);
            }
        }
        Value::Array(a) => a.iter().for_each(|v| named(v, out)),
        _ => {}
    }
}

/// Where `p` leads from `cwd`, every link followed, for a path whose end may not be there yet.
/// None: a link that can't be followed, or a `..` after what isn't there.
fn resolve(cwd: &Path, p: &Path) -> Option<PathBuf> {
    let mut at = cwd.join(p);
    let mut rest = Vec::new();
    loop {
        match at.canonicalize() {
            Ok(real) => return Some(rest.iter().rev().fold(real, |a, c| a.join(c))),
            // There, but not followed: a link to nowhere, or a folder that can't be entered.
            Err(_) if at.symlink_metadata().is_ok() => return None,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => return None,
            Err(_) => {}
        }
        match at.components().next_back()? {
            Component::Normal(n) => rest.push(n.to_os_string()),
            _ => return None,
        }
        at = at.parent()?.to_path_buf();
    }
}

/// `p` is `base` or in it. A Mac's disk takes `A` and `a` for one name, so there they are one.
fn under(p: &Path, base: &Path) -> bool {
    if cfg!(target_os = "macos") {
        let low = |x: &Path| PathBuf::from(x.to_string_lossy().to_lowercase());
        low(p).starts_with(low(base))
    } else {
        p.starts_with(base)
    }
}

fn is_git(c: Component) -> bool {
    c.as_os_str().eq_ignore_ascii_case(".git")
}

/// The name of Claude Code's folder for the sessions that work in `workdir`.
pub fn project(workdir: &Path) -> String {
    workdir
        .display()
        .to_string()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_can_write_its_folders_and_claude_codes_temporary_one() {
        let top = std::env::temp_dir().join(format!("githostd-writes-{}", crate::util::uuid()));
        let (home, root) = (top.join("home"), top.join("agents"));
        for d in [&home, &root] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::os::unix::fs::symlink(&root, top.join("aka")).unwrap();
        let can = |p: &Path| agents_can_write(p, &home, &root);
        assert!(can(&root.join("a/githostd")));
        assert!(can(&home.join("tmp/s/githostd")));
        assert!(can(&top.join("aka/githostd")), "where its folder leads");
        assert!(can(Path::new("/tmp/claude/githostd")));
        assert!(can(Path::new("/private/tmp/claude-501/x/githostd")));
        assert!(!can(Path::new("/opt/homebrew/bin/githostd")));
        // Homebrew's own folder on Linux, the same on every machine.
        assert!(!can(Path::new("/home/linuxbrew/.linuxbrew/bin/githostd"))); // paths-ok
        std::fs::remove_dir_all(&top).unwrap();
    }

    /// Whether a set, without its brackets, has `c` in it.
    fn in_set(set: &[char], c: char) -> bool {
        let mut i = 0;
        while i < set.len() {
            if i + 2 < set.len() && set[i + 1] == '-' {
                if (set[i]..=set[i + 2]).contains(&c) {
                    return true;
                }
                i += 3;
            } else if set[i] == c {
                return true;
            } else {
                i += 1;
            }
        }
        false
    }

    struct Computer {
        d: PathBuf,
        walls: Walls,
    }

    impl Drop for Computer {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.d);
        }
    }

    /// The default layout: the agents' folders and the sessions' temporary ones inside githostd's.
    fn computer(tag: &str) -> Computer {
        let d = std::env::temp_dir().join(format!("githostd-walls-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let d = d.canonicalize().unwrap();
        for x in [
            "g/agents/o/me/work/.git",
            "g/agents/o/sib",
            "g/tmp/s1",
            "g/tmp/s2",
            "g/sessions/s1",
            "g/sessions/s2",
            "claude/projects/other",
            "elsewhere",
        ] {
            std::fs::create_dir_all(d.join(x)).unwrap();
        }
        for x in [
            "g/runner-token",
            "g/sessions/s2/settings.json",
            "g/agents/o/sib/notes",
            "claude/projects/other/c.jsonl",
            "elsewhere/tool",
        ] {
            std::fs::write(d.join(x), "x").unwrap();
        }
        let g = d.join("g");
        let walls = Walls::new(&Places {
            home: &g,
            root: &g.join("agents"),
            claude: &d.join("claude"),
            workdir: &g.join("agents/o/me"),
            tmp: &g.join("tmp/s1"),
            files: &g.join("sessions/s1"),
            exe: &g.join("bin/githostd"),
        });
        Computer { d, walls }
    }

    impl Computer {
        fn refused(&self, tool: &str, input: Value) -> bool {
            self.walls
                .refuse(tool, &input, &self.d.join("g/agents/o/me"))
                .is_some()
        }

        fn at(&self, p: &str) -> String {
            self.d.join(p).display().to_string()
        }
    }

    #[test]
    fn a_tool_reads_the_sessions_own_folders_and_the_rest_of_the_computer() {
        let c = computer("own");
        for p in [
            "g/agents/o/me/work/a",
            "g/tmp/s1/x",
            "g/sessions/s1/gitconfig",
            "elsewhere/tool",
        ] {
            assert!(!c.refused("Read", json!({ "file_path": c.at(p) })), "{p}");
        }
        assert!(!c.refused("Grep", json!({ "pattern": "x" })));
        assert!(!c.refused("Glob", json!({ "pattern": "**/*.rs" })));
        assert!(!c.refused("Edit", json!({ "file_path": "work/new/file" })));
        assert!(!c.refused(
            "Bash",
            json!({ "command": "cat ../sib/notes", "path": "/x" })
        ));
    }

    #[test]
    fn a_tool_reads_nothing_of_githostds_or_another_agents() {
        let c = computer("others");
        for p in [
            "g/runner-token",
            "g/agents/o/sib/notes",
            "g/tmp/s2/x",
            "g/sessions/s2/settings.json",
            "claude/projects/other/c.jsonl",
        ] {
            assert!(c.refused("Read", json!({ "file_path": c.at(p) })), "{p}");
            assert!(
                c.refused("SomeNewTool", json!({ "in": [{ "filePaths": [c.at(p)] }] })),
                "{p}"
            );
        }
        // Reached another way: from the folder it's in, through a link, above, or by a pattern.
        assert!(c.refused("Read", json!({ "file_path": "../sib/notes" })));
        std::os::unix::fs::symlink(c.at("g/runner-token"), c.at("g/agents/o/me/t")).unwrap();
        std::os::unix::fs::symlink(c.at("g"), c.at("g/agents/o/me/up")).unwrap();
        assert!(c.refused("Read", json!({ "file_path": "t" })));
        assert!(c.refused("Read", json!({ "file_path": "up/runner-token" })));
        assert!(c.refused("Read", json!({ "file_path": "up/none/../runner-token" })));
        assert!(c.refused("Grep", json!({ "pattern": "x", "path": c.at("") })));
        assert!(c.refused("Glob", json!({ "pattern": "../*/notes" })));
        assert!(c.refused("Glob", json!({ "pattern": format!("{}/*", c.at("g")) })));
        assert!(c.refused("Glob", json!({ "pattern": c.at("g/runner-token") })));
    }

    #[test]
    fn an_agent_that_arrives_later_is_behind_the_wall_too() {
        let c = computer("later");
        std::fs::create_dir_all(c.at("g/agents/p/new")).unwrap();
        std::fs::write(c.at("g/agents/p/new/notes"), "x").unwrap();
        assert!(c.refused("Read", json!({ "file_path": c.at("g/agents/p/new/notes") })));
        let (hidden, read) = c.walls.sandbox("tcp:127.0.0.1:1");
        assert!(hidden.contains(&c.at("g")));
        assert!(
            !read
                .iter()
                .any(|r| c.at("g/agents/p/new").starts_with(r.as_str()))
        );
    }

    #[test]
    fn a_tool_writes_only_where_the_shell_may_and_never_what_runs_outside_it() {
        let c = computer("writes");
        for p in [
            "g/sessions/s1/settings.json",
            "g/sessions/s1/walls.json",
            "g/agents/o/sib/notes",
            "elsewhere/tool",
            "g/agents/o/me/.claude/settings.json",
            "g/agents/o/me/.mcp.json",
            "g/agents/o/me/work/.git/hooks/pre-commit",
        ] {
            assert!(c.refused("Write", json!({ "file_path": c.at(p) })), "{p}");
        }
        assert!(!c.refused("Write", json!({ "file_path": c.at("g/tmp/s1/new") })));
        assert!(!c.refused(
            "Write",
            json!({ "file_path": c.at("g/agents/o/me/work/.gitignore") })
        ));
    }

    #[test]
    fn the_sandbox_gives_back_the_sessions_own_with_its_gits_way_to_githostd() {
        let c = computer("sandbox");
        let sock = c.at("g/githostd.sock");
        let (hidden, read) = c.walls.sandbox(&sock);
        assert!(hidden.contains(&c.at("g")) && hidden.contains(&c.at("claude/projects")));
        for p in [
            "g/agents/o/me",
            "g/tmp/s1",
            "g/sessions/s1",
            "g/bin/githostd",
            "g/githostd.sock",
        ] {
            assert!(read.contains(&c.at(p)), "{p} in {read:?}");
        }
        assert!(!read.contains(&c.at("g/sessions")) && !read.contains(&c.at("g")));
    }

    /// A pattern of `all_but`'s against a name.
    fn matches(pattern: &str, name: &str) -> bool {
        let (mut p, mut n) = (pattern.chars(), name.chars());
        while let Some(c) = p.next() {
            match c {
                '*' => return true,
                '?' if n.next().is_none() => return false,
                '?' => {}
                '[' => {
                    let set: Vec<char> = p.by_ref().take_while(|c| *c != ']').collect();
                    let Some(c) = n.next() else { return false };
                    if !in_set(&set, c) {
                        return false;
                    }
                }
                '\\' if p.next() != n.next() => return false,
                '\\' => {}
                c if n.next() != Some(c) => return false,
                _ => {}
            }
        }
        n.next().is_none()
    }

    #[test]
    fn every_name_but_its_own_is_matched() {
        for own in ["run-1", "a", "zed", "Z9_.-"] {
            let all = all_but(own);
            assert!(!all.iter().any(|p| matches(p, own)), "{all:?}");
            let more = format!("{own}0");
            for other in [
                "r", "run", "run-", "run-2", "run-10", "x", "un-1", "-", "9", &more,
            ] {
                assert!(
                    other == own || all.iter().any(|p| matches(p, other)),
                    "{other} in {all:?}"
                );
            }
        }
        assert_eq!(others('b'), "[-._0-9AC-Zac-z]");
        assert_eq!(others('z'), "[-._0-9A-Ya-y]");
        assert_eq!(others('0'), "[-._1-9A-Za-z]");
        assert_eq!(others('-'), "[._0-9A-Za-z]");
        let letters: Vec<char> = ('0'..='9')
            .chain('A'..='Z')
            .chain('a'..='z')
            .chain(['-', '.', '_'])
            .collect();
        for c in &letters {
            let set: Vec<char> = others(*c).trim_matches(['[', ']']).chars().collect();
            for l in &letters {
                assert_eq!(in_set(&set, *l), !l.eq_ignore_ascii_case(c), "{c} {l}");
            }
        }
    }

    #[test]
    fn the_rules_cover_who_comes_later_and_never_its_own() {
        let c = computer("rules");
        let rules = c.walls.rules();
        let covered = |p: &str| {
            let p = c.at(p);
            rules.iter().any(|r| {
                let r = r.strip_prefix("Read(/").unwrap().strip_suffix(')').unwrap();
                // A rule covers what it names and all beneath it.
                let (r, p): (Vec<_>, Vec<_>) = (r.split('/').collect(), p.split('/').collect());
                r.len() <= p.len() && r.iter().zip(&p).all(|(r, p)| matches(r, p))
            })
        };
        for p in [
            "g/runner-token",
            "g/state.json",
            "g/agents/o/sib/notes",
            "g/agents/o/m",
            "g/agents/o/me2/x",
            "g/agents/later/x",
            "g/tmp/s2/x",
            "g/sessions/s2/settings.json",
            "claude/history.jsonl",
        ] {
            assert!(covered(p), "{p} in {rules:?}");
        }
        for p in [
            "g/agents/o/me/x",
            "g/tmp/s1/x",
            "g/sessions/s1/gitconfig",
            "elsewhere/tool",
        ] {
            assert!(!covered(p), "{p} in {rules:?}");
        }
        // A long name's, still few and short enough for a Mac's sandbox.
        assert!(rules.len() < 150, "{}", rules.len());
    }

    #[test]
    fn an_older_claude_code_isnt_taken_at_its_word() {
        for v in [
            "2.1.348 (Claude Code)\n",
            "2.1.1000",
            "2.2.0",
            "3.0.1 (Claude Code)",
        ] {
            assert!(new_enough(v).is_ok(), "{v}");
        }
        for v in [
            "2.1.347 (Claude Code)",
            "2.0.999",
            "1.9.400",
            "",
            "unknown",
            "2.1",
        ] {
            assert!(new_enough(v).is_err(), "{v}");
        }
    }

    #[test]
    fn a_guard_that_cant_answer_refuses() {
        let c = computer("guard");
        let f = c.d.join("walls.json");
        let call = json!({ "tool_name": "Read", "cwd": c.at("g/agents/o/me"), "tool_input": { "file_path": "a" } });
        let call = call.to_string();
        assert!(guard(&f, call.as_bytes()).is_err(), "no rules");
        std::fs::write(&f, serde_json::to_vec(&c.walls).unwrap()).unwrap();
        assert_eq!(guard(&f, call.as_bytes()), Ok(()));
        assert!(guard(&f, b"{}").is_err());
        assert!(guard(&f, b"").is_err());
    }
}
