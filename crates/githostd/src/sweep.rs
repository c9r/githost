//! Stopping what a session left running (handover §5 and §9: on December 13, two orphaned
//! servers held 30,000 sockets and ran the machine out of ports).
//!
//! A process is the session's if its working directory is inside the agent's folder, if an argument
//! names a path inside it, or if it carries the session's nonce in its environment
//! (`GITHOST_SESSION=<nonce>`, which the session's settings give every process it starts). The
//! environment is a marker only where the OS shows it: macOS 26 returns other processes' argv but
//! not their environment from KERN_PROCARGS2 (measured 2026-12-13), so there the folder is what
//! marks a leftover. Only this user's processes are looked at, and one with a terminal is matched by
//! the nonce alone (a person's shell in the folder is theirs). Each gets SIGTERM, then SIGKILL after
//! a grace period.

use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, serde::Serialize)]
pub struct Swept {
    pub pid: i32,
    pub command: String,
    /// `env` (carried the nonce) or `cwd` (worked in the folder).
    pub by: &'static str,
    /// `term`, `kill`, or `gone` (exited before the signal).
    pub how: &'static str,
}

struct Proc {
    pid: i32,
    cwd: Option<String>,
    args: Vec<String>,
    env: Vec<String>,
    /// Has a controlling terminal: a person's shell, say, not something a session left behind.
    tty: bool,
}

/// Find and stop the session's leftover processes. `keep` are pids never touched (the session's
/// own process while it still runs).
pub fn sweep(nonce: &str, folder: &Path, keep: &[i32], grace: Duration) -> Vec<Swept> {
    let me = std::process::id() as i32;
    let marker = format!("GITHOST_SESSION={nonce}");
    let folder = folder
        .canonicalize()
        .unwrap_or_else(|_| folder.to_path_buf());
    let mut found: Vec<Swept> = Vec::new();
    for p in processes() {
        if p.pid == me || p.pid <= 1 || keep.contains(&p.pid) {
            continue;
        }
        let by = if p.env.iter().any(|e| e == &marker) {
            "env"
        } else if p.tty {
            // A process with a terminal working in the folder is a person's (a shell that cd'd
            // there), not the session's: only the nonce marks those.
            continue;
        } else if p
            .cwd
            .as_deref()
            .map(|c| Path::new(c).starts_with(&folder))
            .unwrap_or(false)
        {
            "cwd"
        } else if p
            .args
            .iter()
            .skip(1)
            .any(|a| Path::new(a).is_absolute() && Path::new(a).starts_with(&folder))
        {
            "args"
        } else {
            continue;
        };
        found.push(Swept {
            pid: p.pid,
            command: p.args.join(" ").chars().take(200).collect(),
            by,
            how: "term",
        });
    }
    for s in &mut found {
        if unsafe { libc::kill(s.pid, libc::SIGTERM) } != 0 {
            s.how = "gone";
        }
    }
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline && found.iter().any(|s| s.how == "term" && alive(s.pid)) {
        std::thread::sleep(Duration::from_millis(100));
    }
    for s in &mut found {
        if s.how == "term" && alive(s.pid) {
            unsafe { libc::kill(s.pid, libc::SIGKILL) };
            s.how = "kill";
        }
    }
    found
}

fn alive(pid: i32) -> bool {
    // A zombie we're the parent of counts as gone; reap it if it's ours.
    unsafe {
        let mut st = 0;
        if libc::waitpid(pid, &mut st, libc::WNOHANG) == pid {
            return false;
        }
        libc::kill(pid, 0) == 0
    }
}

#[cfg(target_os = "macos")]
fn processes() -> Vec<Proc> {
    let uid = unsafe { libc::geteuid() };
    let n = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if n <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0i32; n as usize + 64];
    let n = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr() as *mut libc::c_void,
            (pids.len() * 4) as libc::c_int,
        )
    };
    pids.truncate(n.max(0) as usize);
    let mut out = Vec::new();
    for pid in pids {
        // Same user only.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let sz = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        if unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                &mut info as *mut _ as *mut libc::c_void,
                sz,
            )
        } != sz
            || info.pbi_uid != uid
        {
            continue;
        }
        let mut vp: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let sz = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
        let cwd = if unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                &mut vp as *mut _ as *mut libc::c_void,
                sz,
            )
        } == sz
        {
            let raw = &vp.pvi_cdir.vip_path;
            let bytes: Vec<u8> = raw
                .iter()
                .flat_map(|r| r.iter())
                .take_while(|&&c| c != 0)
                .map(|&c| c as u8)
                .collect();
            Some(String::from_utf8_lossy(&bytes).into_owned())
        } else {
            None
        };
        let (args, env) = procargs(pid);
        let tty = info.e_tdev != u32::MAX && info.e_tdev != 0;
        out.push(Proc {
            pid,
            cwd,
            args,
            env,
            tty,
        });
    }
    out
}

/// argv and environment from KERN_PROCARGS2: argc, the exec path, padding, argv, then envp.
#[cfg(target_os = "macos")]
fn procargs(pid: i32) -> (Vec<String>, Vec<String>) {
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size: libc::size_t = 0;
    if unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    } != 0
        || size < 4
    {
        return (Vec::new(), Vec::new());
    }
    let mut buf = vec![0u8; size];
    if unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            buf.as_mut_ptr() as *mut libc::c_void,
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    } != 0
    {
        return (Vec::new(), Vec::new());
    }
    buf.truncate(size);
    let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]).max(0) as usize;
    let mut rest = &buf[4..];
    // Skip the exec path and its NUL padding.
    let end = rest.iter().position(|&c| c == 0).unwrap_or(rest.len());
    rest = &rest[end..];
    let start = rest.iter().position(|&c| c != 0).unwrap_or(rest.len());
    rest = &rest[start..];
    let strings: Vec<String> = rest
        .split(|&c| c == 0)
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect();
    let args: Vec<String> = strings.iter().take(argc).cloned().collect();
    let env: Vec<String> = strings
        .iter()
        .skip(argc)
        .take_while(|s| !s.is_empty())
        .cloned()
        .collect();
    (args, env)
}

#[cfg(target_os = "linux")]
fn processes() -> Vec<Proc> {
    use std::os::unix::fs::MetadataExt;
    let uid = unsafe { libc::geteuid() };
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir("/proc") else {
        return out;
    };
    for e in rd.flatten() {
        let Ok(pid) = e.file_name().to_string_lossy().parse::<i32>() else {
            continue;
        };
        if e.metadata().map(|m| m.uid()).ok() != Some(uid) {
            continue;
        }
        let split = |b: Vec<u8>| -> Vec<String> {
            b.split(|&c| c == 0)
                .filter(|s| !s.is_empty())
                .map(|s| String::from_utf8_lossy(s).into_owned())
                .collect()
        };
        let cwd = std::fs::read_link(e.path().join("cwd"))
            .ok()
            .map(|p| p.display().to_string());
        let args = split(std::fs::read(e.path().join("cmdline")).unwrap_or_default());
        let env = split(std::fs::read(e.path().join("environ")).unwrap_or_default());
        // Field 7 of /proc/<pid>/stat (after the parenthesized command) is tty_nr.
        let stat = std::fs::read_to_string(e.path().join("stat")).unwrap_or_default();
        let tty = stat
            .rsplit_once(')')
            .and_then(|(_, r)| r.split_whitespace().nth(4))
            .and_then(|t| t.parse::<i64>().ok())
            .unwrap_or(0)
            != 0;
        out.push(Proc {
            pid,
            cwd,
            args,
            env,
            tty,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    fn folder(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("githostd-sweep-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    #[test]
    fn stops_what_works_in_the_folder_and_leaves_the_rest() {
        let f = folder("a");
        let other = folder("b");
        let mut inside = std::process::Command::new("sleep")
            .arg("30")
            .current_dir(&f)
            .spawn()
            .unwrap();
        // The file first: `tail -f` on a missing file exits at once, and under load it could be
        // gone before the sweep looks (plat-record's gate, 2026-12-14).
        std::fs::write(f.join("log"), "").unwrap();
        let mut named = std::process::Command::new("tail")
            .arg("-f")
            .arg(f.join("log"))
            .current_dir(&other)
            .spawn()
            .unwrap();
        let mut outside = std::process::Command::new("sleep")
            .arg("30")
            .current_dir(&other)
            .spawn()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(200));
        let swept = super::sweep("n0nce-test", &f, &[], std::time::Duration::from_secs(2));
        let ids: Vec<i32> = swept.iter().map(|s| s.pid).collect();
        assert!(ids.contains(&(inside.id() as i32)), "{swept:?}");
        assert!(ids.contains(&(named.id() as i32)), "{swept:?}");
        assert!(!ids.contains(&(outside.id() as i32)), "{swept:?}");
        // The sweep reaps what it stopped; neither is still running.
        assert!(unsafe { libc::kill(inside.id() as i32, 0) } != 0);
        assert!(unsafe { libc::kill(named.id() as i32, 0) } != 0);
        let _ = inside.try_wait();
        let _ = named.try_wait();
        let _ = outside.kill();
        let _ = outside.wait();
        let _ = std::fs::remove_dir_all(&f);
        let _ = std::fs::remove_dir_all(&other);
    }
}
