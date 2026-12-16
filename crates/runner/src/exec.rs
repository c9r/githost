//! Running a step's process: its own process group (so a timeout or cancel kills everything it
//! started), resource limits, a clean environment, and an OS sandbox where one is available.
//!
//! What holds where is recorded in the program repository (projects/ci/notebooks/runner.md):
//! - macOS: `sandbox-exec` with a profile that denies writes outside the job's directory, reads
//!   of home directories and the runner's data, and network beyond loopback. Refused when the
//!   runner itself runs inside a sandbox (as agents' sessions do): then there's no OS sandbox.
//! - Linux: `bwrap` (bubblewrap) when installed and user namespaces are allowed: read-only root,
//!   the job directory writable, private /tmp, pid and network namespaces, die-with-parent.
//! - Neither: the runner refuses jobs (fail closed), unless its operator said otherwise:
//!   - GITHOST_RUNNER_ISOLATION=container (set in the Container image only): the container is the
//!     boundary. One container per dispatch, and the runner (root) runs each job as
//!     a user of its own, so a job can't read the runner's memory, environment or files, or
//!     another job's. Refused if the runner isn't root, since it couldn't drop jobs to their users.
//!   - GITHOST_RUNNER_ISOLATION=job: the container is one job's own, and nothing in it is kept from
//!     that job. It runs as `runner`, who may `sudo`, as on GitHub's machines.
//!   - GITHOST_RUNNER_ALLOW_UNISOLATED=1: the process group, rlimits and the clean environment
//!     are all there is, and every job's log says that it isn't isolated.

use std::io;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq)]
pub enum Kind {
    /// No OS sandbox, and why; allowed by GITHOST_RUNNER_ALLOW_UNISOLATED=1.
    None(String),
    /// No OS sandbox (why), in a container of its own per dispatch: each job runs as its own user
    /// (GITHOST_RUNNER_ISOLATION=container, the Container image's setting; the runner is root).
    Container(String),
    /// A container that is one job's own (GITHOST_RUNNER_ISOLATION=job): the job is `runner`, who can
    /// become root. Whatever is in the container, it may take.
    Own,
    /// No OS sandbox, and why; jobs are refused.
    Refused(String),
    SandboxExec,
    Bwrap(PathBuf),
}

/// What a runner does without a working OS sandbox: the operator's explicit choice, never a guess.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Fallback {
    /// Run no jobs (the default).
    Refuse,
    /// GITHOST_RUNNER_ALLOW_UNISOLATED=1: run them, unisolated.
    Unisolated,
    /// GITHOST_RUNNER_ISOLATION=container: the container is the boundary; each job its own user.
    Container,
}

/// `runner` in the image: who a job is in a container of its own.
pub const RUNNER_UID: u32 = 1001;
/// That user's home in the system's own list. It leads to the job's HOME, because ssh reads it there.
pub const RUNNER_HOME: &str = "/home/runner";
/// Where setup actions keep the tools they install, in the image: GitHub's path.
pub const TOOL_CACHE: &str = "/opt/hostedtoolcache";

/// The first user id jobs run as in a container; each job of the dispatch gets the next one.
pub const JOB_UID_BASE: u32 = 20_000;
const JOB_UIDS: u32 = 10_000;

/// A user id for the next job (in a container, where the runner is root and jobs aren't).
pub fn next_job_uid() -> u32 {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    JOB_UID_BASE + NEXT.fetch_add(1, Ordering::Relaxed) % JOB_UIDS
}

/// Whether this process is root (its effective user id is 0).
pub fn is_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

/// Make everything under `root` (not following symlinks) belong to `uid` and `gid`, so a job
/// running as that user can use what the runner put there (its checkout, its files). Skips what
/// it owns already.
pub fn give(root: &Path, uid: u32, gid: u32) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let mut stack = vec![root.to_path_buf()];
    while let Some(p) = stack.pop() {
        let m = std::fs::symlink_metadata(&p)?;
        if m.uid() != uid || m.gid() != gid {
            std::os::unix::fs::lchown(&p, Some(uid), Some(gid))?;
        }
        if m.is_dir() {
            for e in std::fs::read_dir(&p)? {
                stack.push(e?.path());
            }
        }
    }
    Ok(())
}

/// From here on this thread opens, writes and follows links to files as `uid`, and no more: what
/// the kernel refuses that user, it refuses the runner. None is the runner itself again. Threads
/// it starts begin as it is; a program it starts gets the rights of its own user, so `spawn` says
/// which. Only root can change it.
#[cfg(target_os = "linux")]
pub fn act_as(uid: Option<u32>) -> io::Result<()> {
    let id = uid.unwrap_or(0);
    unsafe {
        libc::setfsgid(id as libc::gid_t);
        libc::setfsuid(id as libc::uid_t);
        // Neither reports a failure: asking for an impossible id changes nothing and says which holds.
        if libc::setfsuid(libc::uid_t::MAX) as u32 != id || libc::setfsgid(libc::gid_t::MAX) as u32 != id {
            return Err(io::Error::other(format!("this system doesn't let the runner use files as user {id}")));
        }
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
pub fn act_as(uid: Option<u32>) -> io::Result<()> {
    match uid {
        Some(_) => Err(io::Error::other("a user for each job needs Linux; don't run this runner as root")),
        None => Ok(()),
    }
}

/// A regular file's text (at most `max` bytes of it), or none: never waits on a pipe that a job
/// put where the file belongs.
pub fn read_regular(path: &Path, max: u64) -> Option<String> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let f = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK).open(path).ok()?;
    if !f.metadata().ok()?.is_file() {
        return None;
    }
    let mut b = Vec::new();
    f.take(max).read_to_end(&mut b).ok()?;
    Some(String::from_utf8_lossy(&b).into_owned())
}

#[derive(Debug, Clone)]
pub struct Sandbox {
    pub kind: Kind,
    /// Paths jobs may read even where reads are otherwise denied (toolchains under a home dir).
    pub allow_read: Vec<PathBuf>,
    /// Paths jobs may write (and read) besides their own directory: caches the operator shares
    /// between jobs, such as a cargo target directory (GITHOST_RUNNER_ALLOW_WRITE).
    pub allow_write: Vec<PathBuf>,
    /// Paths jobs may not read (the runner's data directory; home directories on macOS).
    pub deny_read: Vec<PathBuf>,
    /// Whether jobs may reach the network beyond loopback.
    pub network: bool,
    /// Each job runs as a user of its own (JOB_UID_BASE…): the runner is root (a container), so
    /// a job can't read the runner's memory, environment or files, or another job's.
    pub job_users: bool,
}

impl Sandbox {
    pub fn none(reason: &str) -> Sandbox {
        Sandbox { kind: Kind::None(reason.into()), allow_read: vec![], allow_write: vec![], deny_read: vec![], network: true, job_users: false }
    }

    pub fn refused(reason: &str) -> Sandbox {
        Sandbox { kind: Kind::Refused(reason.into()), allow_read: vec![], allow_write: vec![], deny_read: vec![], network: false, job_users: false }
    }

    /// One job's own container. The runner is root there, to make the job's directory and then be `runner`.
    pub fn own(root: bool) -> Sandbox {
        if !root {
            return Sandbox::refused("GITHOST_RUNNER_ISOLATION=job needs the runner to start as root, in its image");
        }
        Sandbox { kind: Kind::Own, allow_read: vec![], allow_write: vec![], deny_read: vec![], network: true, job_users: true }
    }

    /// The user the next job runs as, where jobs aren't the runner's own user.
    pub fn job_uid(&self) -> Option<u32> {
        match self.kind {
            Kind::Own => Some(RUNNER_UID),
            _ => self.job_users.then(next_job_uid),
        }
    }

    /// Why this runner runs no jobs, when it has no sandbox and wasn't told to run them unisolated.
    pub fn refusal(&self) -> Option<String> {
        match &self.kind {
            Kind::Refused(why) => Some(format!(
                "This runner has no working sandbox ({why}), so it runs no jobs: unisolated, a job could read other jobs' files and the runner's own credentials. Install a sandbox (bubblewrap on Linux), or, where every workflow is trusted, start the runner with GITHOST_RUNNER_ALLOW_UNISOLATED=1."
            )),
            _ => None,
        }
    }

    /// The shared writable paths, as describe() names them ("" without any).
    fn shared(&self) -> String {
        if self.allow_write.is_empty() {
            return String::new();
        }
        let paths: Vec<String> = self.allow_write.iter().map(|p| p.display().to_string()).collect();
        format!(" and the shared {} (GITHOST_RUNNER_ALLOW_WRITE: every job may change them)", paths.join(", "))
    }

    pub fn describe(&self) -> String {
        match &self.kind {
            Kind::None(why) => format!(
                "NONE ({why}; GITHOST_RUNNER_ALLOW_UNISOLATED=1): jobs are NOT isolated from each other or from the runner; they run as the runner's user with only a clean environment, their own process group and rlimits"
            ),
            Kind::Refused(why) => format!("none ({why}): this runner refuses jobs"),
            Kind::Container(why) => format!(
                "the container ({why}; GITHOST_RUNNER_ISOLATION=container): one container per dispatch, each job as a user of its own, so it can't read the runner's memory, environment or files, or another job's; jobs of one dispatch share the container's network and /tmp"
            ),
            Kind::Own => "this container is the job's own: steps run as `runner`, who can use sudo".into(),
            Kind::SandboxExec => format!(
                "macOS sandbox-exec: writes only inside the job directory{}, no reads of home directories or runner data, network {}",
                self.shared(),
                if self.network { "allowed" } else { "loopback only" }
            ),
            Kind::Bwrap(_) => format!(
                "bubblewrap: read-only system, writable job directory{}, private /tmp and pid namespace, network {}",
                self.shared(),
                if self.network { "allowed" } else { "none" }
            ),
        }
    }

    /// Find a working sandbox. Without one: what `fallback` says, the operator's explicit choice
    /// (refused by default). Never a silent fallback.
    pub fn probe(fallback: Fallback, scratch: &Path, deny_read: Vec<PathBuf>, allow_read: Vec<PathBuf>, network: bool) -> Result<Sandbox, String> {
        let mut candidates = Vec::new();
        if cfg!(target_os = "macos") && Path::new("/usr/bin/sandbox-exec").exists() {
            candidates.push(Kind::SandboxExec);
        }
        if cfg!(target_os = "linux") {
            if let Some(b) = which("bwrap") {
                candidates.push(Kind::Bwrap(b));
            }
        }
        let mut why = if candidates.is_empty() {
            if cfg!(target_os = "linux") { "bwrap isn't installed".to_string() } else { "no sandbox tool on this OS".to_string() }
        } else {
            String::new()
        };
        std::fs::create_dir_all(scratch).map_err(|e| e.to_string())?;
        // As root (a container), jobs run as users of their own: the probe tries as one of them.
        let root = is_root();
        let probe_uid = JOB_UID_BASE - 1;
        if root {
            give(scratch, probe_uid, probe_uid).map_err(|e| e.to_string())?;
        }
        for kind in candidates {
            let sb = Sandbox { kind: kind.clone(), allow_read: allow_read.clone(), allow_write: vec![], deny_read: deny_read.clone(), network, job_users: root };
            let argv = sb.wrap(vec!["/bin/sh".into(), "-c".into(), "echo ok > probe".into()], scratch);
            let mut cmd = Command::new(&argv[0]);
            cmd.args(&argv[1..]).current_dir(scratch).stdin(Stdio::null());
            if root {
                as_user(&mut cmd, probe_uid);
            }
            let out = cmd.output();
            match out {
                Ok(o) if o.status.success() && std::fs::read_to_string(scratch.join("probe")).is_ok_and(|s| s.trim() == "ok") => {
                    std::fs::remove_file(scratch.join("probe")).ok();
                    return Ok(sb);
                }
                Ok(o) => {
                    why = format!("{} refused: {}", argv[0], String::from_utf8_lossy(&o.stderr).trim());
                }
                Err(e) => why = format!("{}: {e}", argv[0]),
            }
        }
        Ok(Sandbox::without(fallback, &why, is_root()))
    }

    /// No working sandbox (`why`): what `fallback` makes of it. Container mode needs `root`.
    pub fn without(fallback: Fallback, why: &str, root: bool) -> Sandbox {
        match fallback {
            Fallback::Refuse => Sandbox::refused(why),
            Fallback::Unisolated => Sandbox::none(why),
            Fallback::Container if root => Sandbox { kind: Kind::Container(why.into()), allow_read: vec![], allow_write: vec![], deny_read: vec![], network: true, job_users: true },
            Fallback::Container => Sandbox::refused(&format!(
                "{why}; GITHOST_RUNNER_ISOLATION=container needs the runner to start as root, to run each job as a user of its own"
            )),
        }
    }

    /// The command line that runs `argv` inside the sandbox, for a job rooted at `root`.
    pub fn wrap(&self, argv: Vec<String>, root: &Path) -> Vec<String> {
        let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let root_s = root.to_string_lossy().to_string();
        match &self.kind {
            Kind::None(_) | Kind::Container(_) | Kind::Own => argv,
            // Never runs a job (dispatches are refused first); if anything asked, it fails.
            Kind::Refused(_) => vec!["/bin/sh".into(), "-c".into(), "echo 'githost-runner: no sandbox; jobs are refused' >&2; exit 1".into()],
            Kind::SandboxExec => {
                let q = |p: &Path| {
                    let p = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
                    format!("\"{}\"", p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\""))
                };
                let mut prof = String::from("(version 1)\n(allow default)\n(deny file-write*)\n");
                let writable: String = self.allow_write.iter().map(|p| format!(" (subpath {})", q(p))).collect();
                prof.push_str(&format!(
                    "(allow file-write* (subpath {}){writable} (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/tty\") (literal \"/dev/dtracehelper\") (regex #\"^/dev/fd/\") (regex #\"^/dev/ttys\"))\n",
                    q(&root)
                ));
                let mut deny: Vec<String> = self.deny_read.iter().map(|p| format!("(subpath {})", q(p))).collect();
                deny.push("(subpath \"/Users\")".into());
                prof.push_str(&format!("(deny file-read* {})\n", deny.join(" ")));
                let mut allow: Vec<String> = self.allow_read.iter().map(|p| format!("(subpath {})", q(p))).collect();
                allow.extend(self.allow_write.iter().map(|p| format!("(subpath {})", q(p))));
                allow.push(format!("(subpath {})", q(&root)));
                prof.push_str(&format!("(allow file-read* {})\n(allow file-read-metadata)\n", allow.join(" ")));
                if !self.network {
                    prof.push_str("(deny network*)\n(allow network* (remote ip \"localhost:*\") (local ip \"localhost:*\") (remote unix-socket))\n");
                }
                let mut v = vec!["/usr/bin/sandbox-exec".to_string(), "-p".into(), prof];
                v.extend(argv);
                v
            }
            Kind::Bwrap(bin) => {
                let mut v = vec![bin.to_string_lossy().to_string()];
                for a in ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"] {
                    v.push(a.into());
                }
                // The runner's data (other jobs' workspaces, other dispatches' objects) is hidden
                // even though this job's directory lives in it: an empty tmpfs over it, then the
                // job's own directory bound back in below. The probe runs this same shape.
                for p in &self.deny_read {
                    if p.exists() {
                        v.extend(["--tmpfs".to_string(), p.to_string_lossy().to_string()]);
                    }
                }
                v.extend(["--bind".to_string(), root_s.clone(), root_s.clone()]);
                for p in self.allow_write.iter().filter(|p| p.exists()) {
                    let p = p.to_string_lossy().to_string();
                    v.extend(["--bind".to_string(), p.clone(), p]);
                }
                v.extend(["--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent"].map(String::from));
                if !self.network {
                    v.push("--unshare-net".into());
                }
                v.push("--".into());
                v.extend(argv);
                v
            }
        }
    }
}

pub fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(name)).find(|p| p.is_file())
}

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// CPU seconds per process (RLIMIT_CPU).
    pub cpu_secs: u64,
    /// Largest file a process may write (RLIMIT_FSIZE).
    pub file_bytes: u64,
    /// Open files (RLIMIT_NOFILE).
    pub open_files: u64,
    /// Address space (RLIMIT_AS), Linux only: macOS accepts it and doesn't enforce it.
    pub address_space: Option<u64>,
    /// Processes of the user (RLIMIT_NPROC), Linux only: per user, so on a shared login it
    /// would count every other process too.
    pub processes: Option<u64>,
}

impl Limits {
    /// In a container of the job's own: its disk is the limit on files, and open files are GitHub's.
    pub fn own() -> Limits {
        Limits { file_bytes: 1 << 40, open_files: 65_536, ..Limits::default() }
    }
}

impl Default for Limits {
    fn default() -> Limits {
        Limits { cpu_secs: 6 * 3600, file_bytes: 8 << 30, open_files: 4096, address_space: None, processes: None }
    }
}

fn set_limit(res: libc::c_int, v: u64) {
    // Never raise a limit (that needs privilege and fails); only lower it.
    unsafe {
        let mut cur = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        #[allow(clippy::useless_conversion)]
        if libc::getrlimit(res as _, &mut cur) == 0 {
            let v = v as libc::rlim_t;
            let max = if cur.rlim_max == libc::RLIM_INFINITY { v } else { cur.rlim_max.min(v) };
            let soft = max;
            let lim = libc::rlimit { rlim_cur: soft, rlim_max: max };
            libc::setrlimit(res as _, &lim);
        }
    }
}

/// Run `cmd` as user (and group) `uid`, with no supplementary groups.
fn as_user(cmd: &mut Command, uid: u32) {
    unsafe {
        cmd.pre_exec(move || drop_to(uid));
    }
}

/// Become `uid`: groups first, then the group, then the user (after setuid nothing else can change).
fn drop_to(uid: u32) -> io::Result<()> {
    unsafe {
        if libc::setgroups(0, std::ptr::null()) != 0 || libc::setgid(uid as libc::gid_t) != 0 || libc::setuid(uid as libc::uid_t) != 0 {
            return Err(io::Error::last_os_error());
        }
        // A job that shares its container can't be raised by a setuid program, such as the image's sudo.
        // `runner` has its container to itself, and may sudo.
        #[cfg(target_os = "linux")]
        if uid != RUNNER_UID && libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// Start `argv` in `cwd` with exactly `env`, in a new process group, stdout and stderr piped;
/// with `uid`, as that user (and group), with no supplementary groups.
pub fn spawn(argv: &[String], cwd: &Path, env: &[(String, String)], limits: Limits, uid: Option<u32>) -> io::Result<Child> {
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]).current_dir(cwd).env_clear().envs(env.iter().map(|(k, v)| (k, v))).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0);
    let l = limits;
    unsafe {
        cmd.pre_exec(move || {
            set_limit(libc::RLIMIT_CORE as _, 0);
            set_limit(libc::RLIMIT_CPU as _, l.cpu_secs);
            set_limit(libc::RLIMIT_FSIZE as _, l.file_bytes);
            set_limit(libc::RLIMIT_NOFILE as _, l.open_files);
            #[cfg(target_os = "linux")]
            {
                if let Some(a) = l.address_space {
                    set_limit(libc::RLIMIT_AS as _, a);
                }
                if let Some(p) = l.processes {
                    set_limit(libc::RLIMIT_NPROC as _, p);
                }
            }
            match uid {
                Some(u) => drop_to(u),
                None => Ok(()),
            }
        });
    }
    cmd.spawn()
}

/// Signal a whole process group.
pub fn signal_group(pgid: u32, sig: libc::c_int) {
    unsafe {
        libc::killpg(pgid as libc::pid_t, sig);
    }
}

/// Stop a process group: SIGTERM, then SIGKILL after `grace` if the leader hasn't exited (and
/// SIGKILL to the group regardless, for anything it left behind).
pub fn kill_group(child: &mut Child, grace: Duration) {
    let pgid = child.id();
    signal_group(pgid, libc::SIGTERM);
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    signal_group(pgid, libc::SIGKILL);
    child.wait().ok();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn clean_env_and_group_kill() {
        let dir = std::env::temp_dir().join(format!("runner-exec-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let env = vec![("PATH".to_string(), "/usr/bin:/bin".to_string()), ("ONLY".to_string(), "this".to_string())];
        let mut c = spawn(&["/bin/sh".into(), "-c".into(), "echo $ONLY $HOME; ulimit -c".into()], &dir, &env, Limits::default(), None).unwrap();
        let mut out = String::new();
        c.stdout.take().unwrap().read_to_string(&mut out).unwrap();
        assert!(c.wait().unwrap().success());
        assert_eq!(out, "this\n0\n");

        // A background grandchild dies with the group.
        let marker = dir.join("survived");
        let script = format!("(sleep 2; touch {}) & sleep 30", marker.display());
        let mut c = spawn(&["/bin/sh".into(), "-c".into(), script], &dir, &env, Limits::default(), None).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let t = Instant::now();
        kill_group(&mut c, Duration::from_secs(2));
        assert!(t.elapsed() < Duration::from_secs(3));
        std::thread::sleep(Duration::from_millis(2500));
        assert!(!marker.exists(), "the background process outlived the group kill");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn file_size_limit() {
        let dir = std::env::temp_dir().join(format!("runner-fsize-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let env = vec![("PATH".to_string(), "/usr/bin:/bin".to_string())];
        let limits = Limits { file_bytes: 4096, ..Default::default() };
        let mut c = spawn(&["/bin/sh".into(), "-c".into(), "trap '' XFSZ; head -c 100000 /dev/zero > big; echo $?".into()], &dir, &env, limits, None).unwrap();
        c.wait().unwrap();
        assert!(std::fs::metadata(dir.join("big")).unwrap().len() <= 4096);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn probe_falls_back_or_works() {
        let dir = std::env::temp_dir().join(format!("runner-probe-{}", std::process::id()));
        // Either a sandbox works here, or jobs are refused and we say why: never a silent fallback.
        let sb = Sandbox::probe(Fallback::Refuse, &dir, vec![], vec![], false).unwrap();
        match &sb.kind {
            Kind::Refused(why) => assert!(!why.is_empty() && sb.refusal().is_some_and(|r| r.contains("GITHOST_RUNNER_ALLOW_UNISOLATED=1"))),
            Kind::None(_) => panic!("no sandbox without the operator's GITHOST_RUNNER_ALLOW_UNISOLATED"),
            _ => assert!(sb.refusal().is_none()),
        }
        // Only the explicit opt-out runs jobs without one, and says so.
        let open = Sandbox::probe(Fallback::Unisolated, &dir, vec![], vec![], false).unwrap();
        if let Kind::None(_) = &open.kind {
            assert!(open.describe().contains("NOT isolated"));
        }
        assert!(open.refusal().is_none());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn container_isolation_needs_root_and_runs_each_job_as_its_own_user() {
        // The container fallback: jobs run, each as a user of its own, only when the runner is root.
        let sb = Sandbox::without(Fallback::Container, "bwrap refused", true);
        assert!(matches!(sb.kind, Kind::Container(_)) && sb.job_users && sb.refusal().is_none());
        assert!(sb.describe().contains("each job as a user of its own"));
        assert_eq!(sb.wrap(vec!["true".into()], Path::new("/")), vec!["true".to_string()]);
        // Not root: it couldn't keep jobs apart from it, so it refuses, saying why.
        let not_root = Sandbox::without(Fallback::Container, "bwrap refused", false);
        assert!(matches!(not_root.kind, Kind::Refused(_)) && !not_root.job_users);
        assert!(not_root.refusal().is_some_and(|r| r.contains("needs the runner to start as root")));
        // The other fallbacks don't change with root.
        assert!(matches!(Sandbox::without(Fallback::Refuse, "x", true).kind, Kind::Refused(_)));
        assert!(matches!(Sandbox::without(Fallback::Unisolated, "x", true).kind, Kind::None(_)));
        // Each job a different user, all above the base.
        let (a, b) = (next_job_uid(), next_job_uid());
        assert!(a >= JOB_UID_BASE && b >= JOB_UID_BASE && a != b);
    }

    #[test]
    fn give_hands_a_tree_to_its_user_without_following_links() {
        use std::os::unix::fs::MetadataExt;
        let dir = std::env::temp_dir().join(format!("runner-give-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("a/b")).unwrap();
        std::fs::write(dir.join("a/b/f"), b"x").unwrap();
        std::os::unix::fs::symlink("/etc", dir.join("a/link")).unwrap();
        // Not root here: giving to ourselves walks everything and changes nothing; links aren't followed.
        let m = std::fs::metadata(&dir).unwrap();
        let (me, group) = (m.uid(), m.gid());
        give(&dir, me, group).unwrap();
        assert_eq!(std::fs::metadata(dir.join("a/b/f")).unwrap().uid(), me);
        if !is_root() {
            assert!(give(&dir, me + 1, group).is_err(), "only root can give files away");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn allow_write_in_profiles() {
        let root = std::env::temp_dir().join(format!("runner-aw-{}", std::process::id()));
        let shared = std::env::temp_dir().join(format!("runner-aw-shared-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&shared).unwrap();
        let shared_c = std::fs::canonicalize(&shared).unwrap();
        let sb = |kind| Sandbox { kind, allow_read: vec![], allow_write: vec![shared.clone()], deny_read: vec![root.clone()], network: false, job_users: false };
        let argv = vec!["true".to_string()];

        let mac = sb(Kind::SandboxExec).wrap(argv.clone(), &root);
        let prof = &mac[2];
        let quoted = format!("(subpath \"{}\")", shared_c.display());
        let write = prof.lines().find(|l| l.starts_with("(allow file-write*")).unwrap();
        let read = prof.lines().find(|l| l.starts_with("(allow file-read*")).unwrap();
        assert!(write.contains(&quoted) && read.contains(&quoted), "{prof}");
        // Later rules win in SBPL: the allows come after the denies.
        assert!(prof.find("(deny file-read*").unwrap() < prof.find("(allow file-read*").unwrap());

        let bw = sb(Kind::Bwrap("bwrap".into())).wrap(argv, &root);
        let s = shared.to_string_lossy().to_string();
        let at = bw.windows(3).position(|w| w[0] == "--bind" && w[1] == s && w[2] == s).expect("shared path bound");
        // Bound after the tmpfs that hides the runner's data, so a shared path inside it stays.
        let tmpfs = bw.iter().position(|a| a == "--tmpfs" ).unwrap();
        assert!(at > tmpfs);
        assert!(sb(Kind::SandboxExec).describe().contains("GITHOST_RUNNER_ALLOW_WRITE"));
        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_dir_all(&shared).ok();
    }
}
