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
pub const MIRROR: &str = "https://mirror.gcr.io";

/// Stand between Docker and the mirror, on this machine alone, and say where. Docker offers a mirror the
/// password it has for Hub, and the mirror isn't Hub: nothing a request signs in with goes on from here.
/// Whatever isn't plainly the image is "not found", and Docker then asks Hub itself.
pub fn mirror(upstream: &'static str) -> io::Result<String> {
    let server = tiny_http::Server::http("127.0.0.1:0").map_err(io::Error::other)?;
    let at = format!("http://{}", server.server_addr());
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .build()
        .into();
    std::thread::spawn(move || {
        for req in server.incoming_requests() {
            let agent = agent.clone();
            std::thread::spawn(move || {
                let r = pass_on(&agent, upstream, &req);
                req.respond(r).ok();
            });
        }
    });
    Ok(at)
}

fn pass_on(
    agent: &ureq::Agent,
    upstream: &str,
    req: &tiny_http::Request,
) -> tiny_http::ResponseBox {
    let none = |status: u16| tiny_http::Response::empty(status).boxed();
    // How Docker asks whether this is a registry, and how to sign in: it is, and there's no need to.
    if req.url() == "/v2/" {
        return none(200);
    }
    let url = format!("{upstream}{}", req.url());
    let mut r = match req.method() {
        tiny_http::Method::Get => agent.get(&url),
        tiny_http::Method::Head => agent.head(&url),
        _ => return none(404),
    };
    for h in req
        .headers()
        .iter()
        .filter(|h| h.field.equiv("accept") || h.field.equiv("range"))
    {
        r = r.header(h.field.as_str().as_str(), h.value.as_str());
    }
    let Ok(resp) = r.call() else { return none(404) };
    let status = resp.status().as_u16();
    if !matches!(status, 200 | 206 | 301 | 302 | 307 | 308) {
        return none(404);
    }
    let header = |name: &str| {
        resp.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(String::from)
    };
    let headers = [
        "content-type",
        "docker-content-digest",
        "location",
        "content-range",
    ]
    .iter()
    .filter_map(|n| tiny_http::Header::from_bytes(*n, header(n)?).ok())
    .collect();
    let length = header("content-length").and_then(|l| l.parse().ok());
    tiny_http::Response::new(
        status.into(),
        headers,
        resp.into_body().into_reader(),
        length,
        None,
    )
    .with_chunked_threshold(usize::MAX)
    .boxed()
}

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
    let mut p = libc::pollfd {
        fd: listener.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    while unsafe { libc::poll(&mut p, 1, -1) } < 1 {}
    let log = std::fs::File::create(LOG)?;
    let mirror = mirror(MIRROR)?;
    let fd = listener.into_raw_fd();
    // LISTEN_PID must be dockerd's own: the shell says its pid and then becomes it.
    let mut cmd = Command::new("/bin/sh");
    cmd.args([
        "-c",
        &format!("LISTEN_PID=$$ LISTEN_FDS=1 exec dockerd -H fd:// --registry-mirror {mirror}"),
    ])
    .stdin(Stdio::null())
    .stdout(log.try_clone()?)
    .stderr(log)
    .process_group(0);
    unsafe {
        cmd.pre_exec(move || {
            // Its descriptor is the first after the standard three, and stays open across exec.
            let r = if fd == 3 {
                libc::fcntl(3, libc::F_SETFD, 0)
            } else {
                libc::dup2(fd, 3)
            };
            if r < 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let child = cmd.spawn();
    // Closed here, so that a client is refused, rather than left waiting, if dockerd dies.
    drop(unsafe { UnixListener::from_raw_fd(fd) });
    let status = child?.wait()?;
    Err(io::Error::other(format!(
        "dockerd ended ({status}); its log is {LOG}"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mirror_never_sees_a_password() {
        let upstream = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let at: &'static str =
            Box::leak(format!("http://{}", upstream.server_addr()).into_boxed_str());
        let seen = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for (status, body) in [(200, "the manifest"), (401, ""), (307, "")] {
                let req = upstream.recv().unwrap();
                seen.push(
                    req.headers()
                        .iter()
                        .map(|h| h.field.to_string().to_lowercase())
                        .collect::<Vec<_>>(),
                );
                let location =
                    tiny_http::Header::from_bytes("location", "http://blobs.invalid/x").unwrap();
                req.respond(
                    tiny_http::Response::from_string(body)
                        .with_status_code(status)
                        .with_header(location),
                )
                .unwrap();
            }
            seen
        });
        let m = mirror(at).unwrap();
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .max_redirects_will_error(false)
            .build()
            .into();
        let ask = |path: &str| {
            agent
                .get(format!("{m}{path}"))
                .header("authorization", "Basic bm9yYTp4")
                .header("accept", "application/x")
                .call()
                .unwrap()
        };
        assert_eq!(ask("/v2/").status(), 200);
        let mut whole = ask("/v2/library/a/manifests/1");
        assert_eq!(
            (
                whole.status().as_u16(),
                whole.body_mut().read_to_string().unwrap().as_str()
            ),
            (200, "the manifest")
        );
        assert_eq!(ask("/v2/library/a/manifests/2").status(), 404);
        let sent_on = ask("/v2/library/a/blobs/3");
        assert_eq!(
            (
                sent_on.status().as_u16(),
                sent_on.headers()["location"].to_str().unwrap()
            ),
            (307, "http://blobs.invalid/x")
        );
        for headers in seen.join().unwrap() {
            assert!(
                headers.contains(&"accept".into()) && !headers.contains(&"authorization".into()),
                "{headers:?}"
            );
        }
    }
}
