//! The web sign-in door: how an agent's browser, in githost's container, signs in to githost's pages
//! as the agent (program projects/runner/notebooks/web-session.md, condition 7).
//!
//! The agent opens `http://127.0.0.1:7702/signin?next=/path` ($GITHOST_SIGNIN) in any browser
//! context, Chrome or WebKit. githostd asks githost for a one-time code for the session it runs
//! (`POST /api/v3/user/sessions/{session}/web-session`, on that session's own token, as its usage
//! is reported) and answers 302 to the URL githost gives, `/signin/session?code=…`. That page
//! finishes on its own (a form that submits itself) and lands on `next`, signed in with a cookie of
//! kind `browser` that dies with the session. Nothing is printed, and the
//! code is only ever in the 302's `Location`, so it never reaches a transcript.
//!
//! Who can reach the door gets the agent's web session. That is safe only where loopback is the
//! agent's alone, so the door opens only in githost's container (`githostd container`), which runs
//! one agent (the engine refuses another), with at most one session not ended (`capacity` 1). A
//! container that could hold more than one session would need a door per session; the runner
//! doesn't open this one unless `capacity` is 1, and refuses when more than one session runs.
//! Against a page the agent visits:
//! - The listener is on 127.0.0.1 only.
//! - `Host` must be exactly `127.0.0.1:<port>` or `localhost:<port>`. A page that rebinds its own
//!   name to 127.0.0.1 fetches the door same-origin, with no `Origin` and no `Referer`; only `Host`
//!   gives it away.
//! - Any `Origin`, or a `Referer` that isn't githost's or the door's own, is refused: a page can't
//!   drive the browser through the door from a script or a form.
//! - There are no CORS headers. The code is in `Location` and nowhere else, with
//!   `Cache-Control: no-store`.
//! - `next` must be a path on githost (`/…`, not `//…` or `/\…`); githost checks it again.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::Ordering;
use std::time::Duration;

/// Connections the door answers at once.
const MAX_OPEN: usize = 16;

/// The door's port in a container (`GITHOST_SIGNIN`).
pub const PORT: u16 = 7702;

/// The address agents open, on `port`.
pub fn address(port: u16) -> String {
    format!("http://127.0.0.1:{port}/signin")
}

/// What githost answered for a sign-in: the URL to send the browser to, or why not, with the
/// status the door answers with.
pub type Signed = Result<String, (u16, String)>;

/// The door's answer to one request's head (request line and headers, without the body).
/// `githost` is githost's public origin (`https://githost.ai`); `sign(next)` asks githost for a
/// code and gives where to send the browser.
pub fn answer(head: &str, port: u16, githost: &str, sign: &dyn Fn(&str) -> Signed) -> String {
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let (method, target) = (first.next().unwrap_or(""), first.next().unwrap_or(""));
    let mut host = None;
    let mut origin = None;
    let mut referer = None;
    for l in lines {
        let Some((k, v)) = l.split_once(':') else {
            continue;
        };
        let v = v.trim();
        match k.trim().to_ascii_lowercase().as_str() {
            // Two of any of these is a request no browser sends.
            "host" if host.replace(v).is_some() => return refuse(400, "two Host headers"),
            "origin" => origin = Some(v),
            "referer" => referer = Some(v),
            _ => {}
        }
    }
    let own = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
    if !host.is_some_and(|h| own.iter().any(|o| o.eq_ignore_ascii_case(h))) {
        return refuse(
            403,
            &format!("this door answers only at 127.0.0.1:{port}, the agent's own"),
        );
    }
    if origin.is_some() {
        return refuse(
            403,
            "a page's script or form can't sign this browser in; open the door's address itself",
        );
    }
    if let Some(r) = referer {
        let from_here = std::iter::once(githost.trim_end_matches('/').to_string())
            .chain(own.iter().map(|o| format!("http://{o}")))
            .any(|o| r == o || r.starts_with(&format!("{o}/")));
        if !from_here {
            return refuse(
                403,
                "only githost's pages, or the agent itself, can open this door",
            );
        }
    }
    if method != "GET" {
        return refuse(405, "GET the door's address to sign in");
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != "/signin" {
        return refuse(404, "githost's sign-in door is /signin?next=/path");
    }
    // One `next` at most, so the door and githost can't read different ones.
    let mut nexts = query
        .split('&')
        .filter(|p| *p == "next" || p.starts_with("next="))
        .map(|p| p.strip_prefix("next=").unwrap_or(""));
    let next = match (nexts.next(), nexts.next()) {
        (None, _) => "/".to_string(),
        (Some(v), None) => match decode(v) {
            Some(n) => n,
            None => return refuse(400, "`next` isn't a percent-encoded path"),
        },
        (Some(_), Some(_)) => return refuse(400, "one `next`, not several"),
    };
    if !same_origin_path(&next) {
        return refuse(400, "`next` is a path on githost: it starts with one `/`");
    }
    match sign(&next) {
        Ok(url) => {
            let to = if url.starts_with('/') {
                format!("{}{url}", githost.trim_end_matches('/'))
            } else {
                url
            };
            // The door sends a browser to githost's own sign-in, and nowhere else.
            let signin = format!("{}/signin/session?", githost.trim_end_matches('/'));
            if !to.starts_with(&signin) || to.chars().any(|c| c.is_control()) {
                return refuse(
                    502,
                    "githost answered with an address that isn't its sign-in",
                );
            }
            format!(
                "HTTP/1.1 302 Found\r\nLocation: {to}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
        }
        Err((status, why)) => refuse(status, &why),
    }
}

/// A path on the same origin: one leading `/`, and nothing a browser would read as another host.
fn same_origin_path(p: &str) -> bool {
    p.starts_with('/')
        && !p.starts_with("//")
        && !p.starts_with("/\\")
        && !p.chars().any(|c| c.is_control() || c == '\\')
}

/// `%XX` and `+` decoded; None for a broken escape or bytes that aren't UTF-8.
pub(crate) fn decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn refuse(status: u16, why: &str) -> String {
    let reason = match status {
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let body = format!("githost's sign-in door: {why}\n");
    format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

/// Serve the door on 127.0.0.1:`port` until the process ends; returns the port bound (0 picks one).
pub fn serve(
    port: u16,
    githost: String,
    sign: impl Fn(&str) -> Signed + Send + Sync + 'static,
) -> std::io::Result<u16> {
    let l = TcpListener::bind(("127.0.0.1", port))?;
    let bound = l.local_addr()?.port();
    let sign = std::sync::Arc::new(sign);
    let open = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    std::thread::spawn(move || {
        for mut s in l.incoming().flatten() {
            // A few connections at once is all one agent's browser makes; more are turned away.
            if open.fetch_add(1, Ordering::SeqCst) >= MAX_OPEN {
                open.fetch_sub(1, Ordering::SeqCst);
                let _ = s.write_all(refuse(503, "too many sign-ins at once; try again").as_bytes());
                continue;
            }
            let (sign, githost, open) = (sign.clone(), githost.clone(), open.clone());
            std::thread::spawn(move || {
                let _ = one(s, bound, &githost, &*sign);
                open.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    Ok(bound)
}

/// Read one request's head (at most 16 KB, within 10 s) and answer it.
fn one(
    mut s: TcpStream,
    port: u16,
    githost: &str,
    sign: &(dyn Fn(&str) -> Signed + Send + Sync),
) -> std::io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut head = Vec::new();
    let mut buf = [0u8; 2048];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = s.read(&mut buf)?;
        if n == 0 || head.len() > 16 << 10 {
            return Ok(());
        }
        head.extend_from_slice(&buf[..n]);
    }
    let end = head.windows(4).position(|w| w == b"\r\n\r\n").unwrap_or(0);
    let head = String::from_utf8_lossy(&head[..end]);
    s.write_all(answer(&head, port, githost, sign).as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    const GH: &str = "https://githost.example";

    fn get(target: &str, headers: &[&str]) -> String {
        let mut h = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1:7702");
        for l in headers {
            h.push_str("\r\n");
            h.push_str(l);
        }
        h
    }

    fn signs(next: &str) -> Signed {
        Ok(format!("/signin/session?code=c0de&next={next}"))
    }

    fn never(_: &str) -> Signed {
        panic!("asked githost for a code on a request it should refuse")
    }

    #[test]
    fn signs_in_with_a_302_whose_location_alone_holds_the_code() {
        let a = answer(
            &get("/signin?next=%2Fgithost%2Fprogram", &[]),
            7702,
            GH,
            &signs,
        );
        assert!(a.starts_with("HTTP/1.1 302 Found\r\n"), "{a}");
        assert!(a.contains(
            "\r\nLocation: https://githost.example/signin/session?code=c0de&next=/githost/program\r\n"
        ));
        assert!(a.contains("\r\nCache-Control: no-store\r\n"));
        assert!(
            a.ends_with("Content-Length: 0\r\nConnection: close\r\n\r\n"),
            "{a}"
        );
        assert!(!a.to_ascii_lowercase().contains("access-control"));
        // No next: githost's front page. An absolute URL on githost is used as given.
        let a = answer(&get("/signin", &[]), 7702, GH, &|n| {
            assert_eq!(n, "/");
            Ok(format!("{GH}/signin/session?code=x"))
        });
        assert!(a.contains("\r\nLocation: https://githost.example/signin/session?code=x\r\n"));
    }

    #[test]
    fn sends_a_browser_to_githosts_sign_in_and_nowhere_else() {
        for url in [
            "https://other.example/signin/session?code=x",
            "https://githost.example.other.example/signin/session?code=x",
            "https://githost.example/elsewhere?code=x",
            "/elsewhere",
            "//other.example/signin/session?code=x",
        ] {
            let a = answer(&get("/signin", &[]), 7702, GH, &|_| Ok(url.into()));
            assert!(a.starts_with("HTTP/1.1 502 "), "{url}: {a}");
            assert!(!a.contains("Location"));
        }
    }

    #[test]
    fn asks_githost_for_a_fresh_code_each_time() {
        let n = AtomicUsize::new(0);
        let sign = |_: &str| -> Signed {
            Ok(format!(
                "/signin/session?code={}",
                n.fetch_add(1, Ordering::SeqCst)
            ))
        };
        let a = answer(&get("/signin", &[]), 7702, GH, &sign);
        let b = answer(&get("/signin", &[]), 7702, GH, &sign);
        assert!(
            a.contains("code=0\r\n") && b.contains("code=1\r\n"),
            "{a}\n{b}"
        );
    }

    #[test]
    fn refuses_any_host_but_its_own_as_a_rebinding_page_would_send() {
        for h in [
            "Host: evil.example:7702",
            "Host: 127.0.0.1",
            "Host: 127.0.0.1:7703",
            "Host: 127.0.0.1.evil.example:7702",
        ] {
            let a = answer(&format!("GET /signin HTTP/1.1\r\n{h}"), 7702, GH, &never);
            assert!(a.starts_with("HTTP/1.1 403 "), "{h}: {a}");
            assert!(!a.contains("Location"));
        }
        let a = answer("GET /signin HTTP/1.1", 7702, GH, &never);
        assert!(a.starts_with("HTTP/1.1 403 "), "no Host: {a}");
        let a = answer(
            "GET /signin HTTP/1.1\r\nHost: 127.0.0.1:7702\r\nHost: evil.example:7702",
            7702,
            GH,
            &never,
        );
        assert!(a.starts_with("HTTP/1.1 400 "), "two Hosts: {a}");
        let a = answer(
            "GET /signin HTTP/1.1\r\nHost: LOCALHOST:7702",
            7702,
            GH,
            &signs,
        );
        assert!(a.starts_with("HTTP/1.1 302 "), "localhost: {a}");
    }

    #[test]
    fn refuses_an_origin_and_a_referer_from_anywhere_else() {
        for h in [
            "Origin: https://evil.example",
            "Origin: null",
            &format!("Origin: {GH}"),
        ] {
            let a = answer(&get("/signin", &[h]), 7702, GH, &never);
            assert!(a.starts_with("HTTP/1.1 403 "), "{h}: {a}");
        }
        for h in [
            "Referer: https://evil.example/",
            "Referer: https://githost.example.evil.example/",
        ] {
            let a = answer(&get("/signin", &[h]), 7702, GH, &never);
            assert!(a.starts_with("HTTP/1.1 403 "), "{h}: {a}");
        }
        for h in [
            "Referer: https://githost.example/githost/program",
            "Referer: http://127.0.0.1:7702/signin",
        ] {
            let a = answer(&get("/signin", &[h]), 7702, GH, &signs);
            assert!(a.starts_with("HTTP/1.1 302 "), "{h}: {a}");
        }
    }

    #[test]
    fn next_is_a_path_on_githost() {
        for n in [
            "//evil.example",
            "/%2Fevil.example",
            "https://evil.example",
            "/\\evil.example",
            "/%5Cx",
            "/a%0D%0ASet-Cookie:x",
            "%ZZ",
            "evil",
        ] {
            let a = answer(&get(&format!("/signin?next={n}"), &[]), 7702, GH, &never);
            assert!(a.starts_with("HTTP/1.1 400 "), "{n}: {a}");
        }
    }

    #[test]
    fn takes_one_next_only() {
        for q in [
            "next=/a&next=//evil.example",
            "next=/a&next",
            "next&next=/a",
        ] {
            let a = answer(&get(&format!("/signin?{q}"), &[]), 7702, GH, &never);
            assert!(a.starts_with("HTTP/1.1 400 "), "{q}: {a}");
        }
        let a = answer(&get("/signin?x=1&next=%2Fa", &[]), 7702, GH, &|n| {
            assert_eq!(n, "/a");
            signs(n)
        });
        assert!(a.starts_with("HTTP/1.1 302 "), "{a}");
    }

    #[test]
    fn turns_away_connections_past_its_limit() {
        let port = serve(0, GH.into(), signs).unwrap();
        // Connections that never finish their request hold their threads.
        let held: Vec<TcpStream> = (0..MAX_OPEN)
            .map(|_| TcpStream::connect(("127.0.0.1", port)).unwrap())
            .collect();
        std::thread::sleep(Duration::from_millis(200));
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let mut got = String::new();
        s.read_to_string(&mut got).unwrap();
        assert!(got.starts_with("HTTP/1.1 503 "), "{got}");
        drop(held);
        std::thread::sleep(Duration::from_millis(200));
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(s, "GET /signin HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").unwrap();
        let mut got = String::new();
        s.read_to_string(&mut got).unwrap();
        assert!(got.starts_with("HTTP/1.1 302 "), "{got}");
    }

    #[test]
    fn answers_get_at_signin_only() {
        let a = answer(
            "POST /signin HTTP/1.1\r\nHost: 127.0.0.1:7702",
            7702,
            GH,
            &never,
        );
        assert!(a.starts_with("HTTP/1.1 405 "), "{a}");
        let a = answer(&get("/", &[]), 7702, GH, &never);
        assert!(a.starts_with("HTTP/1.1 404 "), "{a}");
    }

    #[test]
    fn says_why_githost_refused_and_shows_no_half_signed_page() {
        let a = answer(&get("/signin", &[]), 7702, GH, &|_| {
            Err((503, "no session is running in this container".into()))
        });
        assert!(a.starts_with("HTTP/1.1 503 "), "{a}");
        assert!(a.ends_with("githost's sign-in door: no session is running in this container\n"));
        assert!(!a.contains("Location"));
        let a = answer(&get("/signin", &[]), 7702, GH, &|_| {
            Ok("/x\r\nSet-Cookie: a=b".into())
        });
        assert!(a.starts_with("HTTP/1.1 502 "), "{a}");
    }

    #[test]
    fn serves_on_loopback() {
        let port = serve(0, GH.into(), signs).unwrap();
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(
            s,
            "GET /signin?next=/x HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"
        )
        .unwrap();
        let mut got = String::new();
        s.read_to_string(&mut got).unwrap();
        assert!(got.starts_with("HTTP/1.1 302 Found\r\n"), "{got}");
        assert!(
            got.contains("Location: https://githost.example/signin/session?code=c0de&next=/x\r\n")
        );
    }
}
