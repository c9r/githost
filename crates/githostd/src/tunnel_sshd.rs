//! The SSH server a person ends up in through `gh codespace ssh` and `cp`: OpenSSH's own sshd,
//! started for one `StartRemoteServerAsync` (tunnel_grpc.rs) and stopped with the tunnel that asked
//! for it. Real OpenSSH, not a server of ours, because `cp` is scp and people expect sftp, port
//! forwards and a login shell as sshd gives them.
//!
//! githostd runs as the agent's user, so sshd does too: unprivileged, it lets in only that user,
//! which is who gh's person should be. It listens on a free loopback port, which tunnel.rs bridges
//! gh's forwarded channel to.
//!
//! Each start is a folder of its own, mode 0700, under `root()` (tmpfs: memory, never disk):
//! - `sshd_config`, fixed text only: nothing a person or a secret wrote becomes sshd's syntax. Key
//!   login only (no password, no keyboard-interactive), only the agent's user.
//! - `authorized_keys`: the one key gh posted, checked to be a single plain key (no options).
//! - `env`: the machine door shell's environment as shell `export`s, the codespace secrets
//!   among them (GitHub gives a codespace's ssh sessions its secrets). sshd's config points at it
//!   with `SetEnv GITHOST_SSH_ENV=… BASH_ENV=…`: bash sources BASH_ENV for `ssh host cmd`, and
//!   /etc/profile.d/githost-ssh-env.sh sources GITHOST_SSH_ENV for a login shell. With no tmpfs
//!   there's no `env` and the session has sshd's plain environment.
//!
//! The files are made O_CREAT|O_EXCL|O_NOFOLLOW at 0600, and the folder is removed when its sshd
//! exits; `sweep` removes any a crash left. Nothing here prints a value, a key or sshd's output.

use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// OpenSSH's server, as Debian installs it (sshd re-executes itself, so the path is absolute).
const SSHD: &str = "/usr/sbin/sshd";
/// The tmpfs we keep sshd's files in.
const SHM: &str = "/dev/shm";
/// Linux's tmpfs magic (statfs's f_type).
const TMPFS_MAGIC: i64 = 0x0102_1994;
/// How long a started sshd has to listen.
const LISTENING: Duration = Duration::from_secs(5);

/// Where every start's folder is: githostd's own, under a tmpfs, or the temporary folder when
/// there's no tmpfs (and then no environment file is written).
pub fn root() -> (PathBuf, bool) {
    let uid = unsafe { libc::geteuid() };
    let name = format!("githostd-ssh-{uid}");
    if on_tmpfs(Path::new(SHM)) {
        (Path::new(SHM).join(name), true)
    } else {
        (std::env::temp_dir().join(name), false)
    }
}

fn on_tmpfs(p: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(p.as_os_str().as_bytes()) else {
        return false;
    };
    let mut s: libc::statfs = unsafe { std::mem::zeroed() };
    // SAFETY: a valid C string and a zeroed statfs to fill.
    (unsafe { libc::statfs(c.as_ptr(), &mut s) } == 0) && s.f_type as i64 == TMPFS_MAGIC
}

/// Remove what an earlier githostd left: every start's folder (the host key is made again).
pub fn sweep() {
    let (root, _) = root();
    let _ = std::fs::remove_dir_all(root);
}

/// The user sshd runs as and lets in: githostd's own.
pub fn user() -> Option<String> {
    // SAFETY: getpwuid's answer is read before any other call could reuse it.
    unsafe {
        let pw = libc::getpwuid(libc::geteuid());
        if pw.is_null() {
            return None;
        }
        Some(
            std::ffi::CStr::from_ptr((*pw).pw_name)
                .to_string_lossy()
                .into_owned(),
        )
    }
}

/// The posted key as one `authorized_keys` line, if it's a single plain public key: a known key
/// type, base64, and an optional comment, with nothing (no options) before it.
pub fn key_line(key: &str) -> Result<String, String> {
    let key = key.trim();
    if key.is_empty() {
        return Err("no public key was given".into());
    }
    if key.contains(['\n', '\r', '\0']) {
        return Err("the public key must be one line".into());
    }
    let mut parts = key.split_ascii_whitespace();
    let (kind, body) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let known = kind.starts_with("ssh-")
        || kind.starts_with("ecdsa-sha2-")
        || kind.starts_with("sk-ssh-")
        || kind.starts_with("sk-ecdsa-");
    let base64 = !body.is_empty()
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=');
    if !known || !kind.bytes().all(|b| b.is_ascii_graphic() && b != b'"') || !base64 {
        return Err("that isn't an OpenSSH public key".into());
    }
    Ok(format!("{kind} {body}\n"))
}

/// A name a shell takes as a variable.
pub fn variable_name(k: &str) -> bool {
    let mut b = k.bytes();
    b.next()
        .is_some_and(|c| c == b'_' || c.is_ascii_alphabetic())
        && b.all(|c| c == b'_' || c.is_ascii_alphanumeric())
}

/// Variables sshd sets for a session itself, which the environment file leaves alone.
const SSHD_OWN: &[&str] = &[
    "HOME", "USER", "LOGNAME", "SHELL", "TERM", "PWD", "OLDPWD", "SHLVL", "MAIL", "_",
];

/// The environment file: `env` as shell `export`s (each `'` written `'\''`, which carries any
/// byte but NUL), BASH_ENV unset at its end so it's read once. A name a shell can't take, and a
/// value holding NUL, are left out and named in the second list.
pub fn env_file(env: &[(String, String)]) -> (String, Vec<String>) {
    let mut ok = Vec::new();
    let mut left = Vec::new();
    for (k, v) in env {
        if SSHD_OWN.contains(&k.as_str()) || k == "BASH_ENV" || k == "GITHOST_SSH_ENV" {
            continue;
        }
        if !variable_name(k) || v.contains('\0') {
            left.push(k.clone());
            continue;
        }
        ok.push((k.clone(), v.clone()));
    }
    let mut text = crate::runner::exports(&ok);
    text.push_str("unset BASH_ENV\n");
    (text, left)
}

/// sshd's configuration for one start in `dir`: fixed text and githostd's own paths only.
///
/// `StrictModes no` is deliberate: every file sshd reads is in githostd's own 0700 folder, under
/// /dev/shm, whose sticky world-writable mode StrictModes refuses outright. Turned on, it would
/// refuse every key; `own_dir` and `create` make the checks it would make, on the folder itself.
pub fn config(dir: &Path, host_key: &Path, port: u16, user: &str, env: bool) -> String {
    let d = dir.display();
    let mut c = format!(
        "ListenAddress 127.0.0.1:{port}\n\
         HostKey {hk}\n\
         AuthorizedKeysFile {d}/authorized_keys\n\
         AuthorizedPrincipalsFile none\n\
         AuthenticationMethods publickey\n\
         PubkeyAuthentication yes\n\
         PasswordAuthentication no\n\
         KbdInteractiveAuthentication no\n\
         PermitEmptyPasswords no\n\
         HostbasedAuthentication no\n\
         PermitRootLogin no\n\
         AllowUsers {user}\n\
         UsePAM no\n\
         StrictModes no\n\
         PidFile none\n\
         PrintMotd no\n\
         PrintLastLog no\n\
         X11Forwarding no\n\
         PermitUserEnvironment no\n\
         Subsystem sftp internal-sftp\n",
        hk = host_key.display(),
    );
    if env {
        c.push_str(&format!(
            "SetEnv GITHOST_SSH_ENV={d}/env BASH_ENV={d}/env\n"
        ));
    }
    c
}

/// Write a new file at 0600: never one that's there already, never through a link.
fn create(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    f.write_all(data)
}

/// A folder of githostd's own at 0700: refused if something else is there (a link, another's).
fn own_dir(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    match std::fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let m = std::fs::symlink_metadata(path)?;
            let uid = unsafe { libc::geteuid() };
            if m.file_type().is_dir() && m.uid() == uid && m.mode() & 0o077 == 0 {
                Ok(())
            } else {
                Err(std::io::Error::other(
                    "sshd's folder isn't githostd's own; not using it",
                ))
            }
        }
        Err(e) => Err(e),
    }
}

/// The host key, made at first use under `root`.
async fn host_key(root: &Path) -> Result<PathBuf, String> {
    let k = root.join("host_ed25519");
    if k.exists() {
        return Ok(k);
    }
    let out = tokio::process::Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", "githost", "-f"])
        .arg(&k)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .map_err(|e| format!("ssh-keygen didn't run: {e}"))?;
    // Another start may have made it meanwhile: that's as good.
    if out.success() || k.exists() {
        Ok(k)
    } else {
        Err("ssh-keygen couldn't make the host key".into())
    }
}

/// One running sshd and its folder: both go when this is dropped.
pub struct Sshd {
    child: tokio::process::Child,
    dir: PathBuf,
    pub port: u16,
}

impl Drop for Sshd {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

static STARTS: AtomicU64 = AtomicU64::new(0);

/// Start an sshd that lets `key` in as `user`, its sessions getting `env`. Says, as its second
/// part, the names left out of the environment (never their values).
pub async fn start(
    key: &str,
    user: &str,
    env: &[(String, String)],
) -> Result<(Sshd, Vec<String>), String> {
    let line = key_line(key)?;
    let (root, tmpfs) = root();
    own_dir(&root).map_err(|e| format!("sshd's folder: {e}"))?;
    let host_key = host_key(&root).await?;
    let mut last = String::new();
    // A port picked free can be taken before sshd binds it: try a few.
    for _ in 0..3 {
        let n = STARTS.fetch_add(1, Ordering::SeqCst);
        let dir = root.join(format!("{}-{n}", std::process::id()));
        own_dir(&dir).map_err(|e| format!("sshd's folder: {e}"))?;
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .map_err(|e| format!("no free port: {e}"))?
            .port();
        let mut left = Vec::new();
        let written = (|| -> std::io::Result<()> {
            create(&dir.join("authorized_keys"), line.as_bytes())?;
            if tmpfs {
                let (text, l) = env_file(env);
                left = l;
                create(&dir.join("env"), text.as_bytes())?;
            }
            create(
                &dir.join("sshd_config"),
                config(&dir, &host_key, port, user, tmpfs).as_bytes(),
            )
        })();
        if let Err(e) = written {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(format!("sshd's files: {e}"));
        }
        if !tmpfs {
            left = env.iter().map(|(k, _)| k.clone()).collect();
        }
        // sshd's own environment is githostd's least: it gives its sessions their own anyway.
        let child = tokio::process::Command::new(SSHD)
            .arg("-D")
            .arg("-e")
            .arg("-f")
            .arg(dir.join("sshd_config"))
            .env_clear()
            .env(
                "PATH",
                "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            )
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn();
        let child = match child {
            Ok(c) => c,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(format!("sshd didn't start: {e}"));
            }
        };
        let pid = child.id();
        let mut sshd = Sshd { child, dir, port };
        let deadline = tokio::time::Instant::now() + LISTENING;
        loop {
            if tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_ok()
            {
                // Whatever answers must be this sshd: a process of the agent's that took the port
                // first would otherwise get the person's session (gh doesn't pin host keys).
                if pid.is_some_and(|pid| listens(pid, port)) {
                    return Ok((sshd, left));
                }
                last = "another process holds the port sshd was given".into();
                break;
            }
            if let Ok(Some(_)) = sshd.child.try_wait() {
                last = "sshd exited as it started".into();
                break;
            }
            if tokio::time::Instant::now() > deadline {
                last = "sshd didn't listen in time".into();
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        drop(sshd);
    }
    Err(last)
}

/// Whether process `pid` holds the socket listening on 127.0.0.1:`port`: the listening socket's
/// inode in /proc/net/tcp is one of the process's open files.
pub fn listens(pid: u32, port: u16) -> bool {
    let Ok(tcp) = std::fs::read_to_string("/proc/net/tcp") else {
        return false;
    };
    let local = format!("0100007F:{port:04X}");
    let inodes: Vec<String> = tcp
        .lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            // local_address, state (0A is LISTEN), inode.
            (f.len() > 9 && f[1] == local && f[3] == "0A").then(|| format!("socket:[{}]", f[9]))
        })
        .collect();
    if inodes.is_empty() {
        return false;
    }
    let Ok(fds) = std::fs::read_dir(format!("/proc/{pid}/fd")) else {
        return false;
    };
    fds.flatten().any(|fd| {
        std::fs::read_link(fd.path())
            .is_ok_and(|t| inodes.iter().any(|i| t.as_os_str() == i.as_str()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_plain_key_is_taken() {
        let k = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq7 me@there";
        assert_eq!(
            key_line(k).unwrap(),
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq7\n"
        );
        assert!(key_line("").is_err());
        assert!(key_line("command=\"x\" ssh-ed25519 AAAA").is_err());
        assert!(key_line("ssh-ed25519 AAAA\nssh-rsa BBBB").is_err());
        assert!(key_line("ssh-ed25519 AA\"AA").is_err());
        assert!(key_line("ecdsa-sha2-nistp256 AAAA").is_ok());
    }

    #[test]
    fn the_environment_file_carries_any_value_and_no_bad_name() {
        let env = vec![
            (
                "PEM".to_string(),
                "-----BEGIN\nit's \"x\" \\ %h $HOME\n".to_string(),
            ),
            ("HOME".to_string(), "/elsewhere".to_string()),
            ("BAD NAME".to_string(), "x".to_string()),
            ("1X".to_string(), "x".to_string()),
        ];
        let (text, left) = env_file(&env);
        assert_eq!(left, vec!["BAD NAME".to_string(), "1X".to_string()]);
        assert!(!text.contains("HOME="));
        // bash reads it back exactly.
        let out = std::process::Command::new("bash")
            .arg("-c")
            .arg(format!("{text}\nprintf %s \"$PEM\""))
            .output()
            .unwrap();
        assert_eq!(String::from_utf8(out.stdout).unwrap(), env[0].1);
    }

    #[test]
    fn the_config_is_fixed_text_and_key_login_only() {
        let c = config(
            Path::new("/dev/shm/d"),
            Path::new("/dev/shm/hk"),
            2222,
            "agent",
            true,
        );
        assert!(c.contains("ListenAddress 127.0.0.1:2222\n"));
        assert!(c.contains("PasswordAuthentication no\n"));
        assert!(c.contains("KbdInteractiveAuthentication no\n"));
        assert!(c.contains("AllowUsers agent\n"));
        assert!(c.contains("SetEnv GITHOST_SSH_ENV=/dev/shm/d/env BASH_ENV=/dev/shm/d/env\n"));
        assert!(!config(Path::new("/d"), Path::new("/hk"), 1, "agent", false).contains("SetEnv"));
    }

    #[test]
    fn a_listening_socket_is_known_by_whose_it_is() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(listens(std::process::id(), port));
        // Not process 1's, and nobody's once closed.
        assert!(!listens(1, port));
        drop(l);
        assert!(!listens(std::process::id(), port));
    }

    #[test]
    fn names_a_shell_takes() {
        assert!(variable_name("A_1"));
        assert!(variable_name("_x"));
        assert!(!variable_name("1A"));
        assert!(!variable_name("A-B"));
        assert!(!variable_name(""));
    }
}
