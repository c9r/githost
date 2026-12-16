//! Docker for a job whose container is its own. It starts when something first connects to it, so a job
//! that never uses it doesn't pay for it.

use std::io;
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};

pub const SOCKET: &str = "/var/run/docker.sock";
pub const LOG: &str = "/var/log/dockerd.log";
/// Asked before Docker Hub for its images. Hub limits how often one address may pull without signing in,
/// and our containers share theirs with strangers. What this doesn't have comes from Hub.
const MIRROR: &str = "https://mirror.gcr.io";

/// Listen where Docker does, and hand the socket to `dockerd` at its first connection (systemd's
/// socket activation). The connection that woke it waits in the socket until it's ready.
pub fn on_demand() -> io::Result<()> {
    std::fs::remove_file(SOCKET).ok();
    let listener = UnixListener::bind(SOCKET)?;
    // The job may be root here, so there's nobody to keep from Docker.
    std::fs::set_permissions(SOCKET, std::fs::Permissions::from_mode(0o666))?;
    std::thread::spawn(move || {
        if let Err(e) = wake(listener) {
            eprintln!("runner: docker: {e}");
        }
    });
    Ok(())
}

fn wake(listener: UnixListener) -> io::Result<()> {
    let mut p = libc::pollfd { fd: listener.as_raw_fd(), events: libc::POLLIN, revents: 0 };
    while unsafe { libc::poll(&mut p, 1, -1) } < 1 {}
    let log = std::fs::File::create(LOG)?;
    let fd = listener.into_raw_fd();
    // LISTEN_PID must be dockerd's own: the shell says its pid and then becomes it.
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", &format!("LISTEN_PID=$$ LISTEN_FDS=1 exec dockerd -H fd:// --registry-mirror {MIRROR}")]).stdin(Stdio::null()).stdout(log.try_clone()?).stderr(log).process_group(0);
    unsafe {
        cmd.pre_exec(move || {
            // Its descriptor is the first after the standard three, and stays open across exec.
            let r = if fd == 3 { libc::fcntl(3, libc::F_SETFD, 0) } else { libc::dup2(fd, 3) };
            if r < 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
        });
    }
    let child = cmd.spawn();
    // Closed here, so that a client is refused, rather than left waiting, if dockerd dies.
    drop(unsafe { UnixListener::from_raw_fd(fd) });
    let status = child?.wait()?;
    Err(io::Error::other(format!("dockerd ended ({status}); its log is {LOG}")))
}
