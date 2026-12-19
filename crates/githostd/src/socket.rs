//! A computer's socket to githost (MECHANISMS.md §8): `GET /api/runner/channel`, a WebSocket githost
//! pushes this runner's jobs down, `{"kind":"job","job":…}`, so githostd never polls for work. It pings
//! each minute ("ping"; githost's runtime answers "pong" without waking anything), and githost sees it
//! gone by the socket closing or its pings stopping: no heartbeat is written anywhere.
//!
//! One thread holds it and reconnects with backoff; jobs reach the main loop over a channel. A job
//! comes again when the socket connects anew (githost hands back what it holds that isn't answered,
//! in case this githostd restarted), so the main loop ignores one it's running or has answered. While the
//! socket can't connect, the main loop takes over HTTP as before, so work never waits on it.
//! A container's githostd doesn't use it: its egress passes no upgrade, and its liveness is its
//! Container's.
use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use tungstenite::client::IntoClientRequest;
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{HandshakeError, Message, WebSocket};

use crate::api::Job;

/// How often it pings. githost counts a socket silent after three minutes without one.
const PING_EVERY: Duration = Duration::from_secs(60);
/// How long after a ping githost may stay silent before the socket counts as dropped. Writes into a dead
/// TCP connection succeed for minutes (a laptop that slept, or changed networks), so only an answer
/// says it's alive.
const PONG_WITHIN: Duration = if cfg!(test) {
    Duration::from_millis(500)
} else {
    Duration::from_secs(10)
};
/// The longest one step of connecting waits (TCP, then each read and write of the handshakes), so a
/// hung one neither stops reconnecting nor holds up shutting down.
const CONNECT_WITHIN: Duration = if cfg!(test) {
    Duration::from_millis(500)
} else {
    Duration::from_secs(10)
};
/// A socket that lived this long was a good one: the next attempt starts from the shortest wait.
const LIVED: Duration = Duration::from_secs(60);
/// The clock on the wall moving on this far between two reads means the machine slept: ping at once.
const SLEPT: Duration = Duration::from_secs(20);
/// How long a read waits before the thread looks at the clock and the stop flag.
const READ_TICK: Duration = Duration::from_secs(1);
/// The longest wait between attempts to connect.
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// The reason githost reads as shutting down, rather than dropping (link-ops.ts SHUTDOWN_REASON).
const SHUTDOWN_REASON: &str = "shutdown";

#[derive(serde::Deserialize)]
struct Frame {
    kind: String,
    #[serde(default)]
    job: Option<Job>,
}

/// The socket's thread, as the main loop sees it.
pub struct Channel {
    jobs: Receiver<Job>,
    connected: Arc<AtomicBool>,
    connects: Arc<AtomicU64>,
    stopping: Arc<AtomicBool>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    /// The last thing that went wrong connecting, once, for the record.
    pub problems: Arc<Mutex<Vec<String>>>,
}

impl Channel {
    /// Start holding the socket at `url` (ws:// or wss://) with the runner's `token`.
    pub fn open(url: String, token: String) -> Channel {
        let (tx, rx) = channel();
        let connected = Arc::new(AtomicBool::new(false));
        let connects = Arc::new(AtomicU64::new(0));
        let stopping = Arc::new(AtomicBool::new(false));
        let problems = Arc::new(Mutex::new(Vec::new()));
        let (c, n) = (connected.clone(), connects.clone());
        let (s, p) = (stopping.clone(), problems.clone());
        let thread = std::thread::spawn(move || hold(&url, &token, &tx, (&c, &n), &s, &p));
        Channel {
            jobs: rx,
            connected,
            connects,
            stopping,
            thread: Mutex::new(Some(thread)),
            problems,
        }
    }

    /// Whether the socket is open now: jobs come down it, and the main loop doesn't take.
    pub fn connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }

    /// How many times it has connected: one more than the last look means githost may have called this
    /// runner lost meanwhile.
    pub fn connects(&self) -> u64 {
        self.connects.load(Ordering::Relaxed)
    }

    /// The next job pushed, waiting at most `wait`; None when none came (or the socket dropped).
    pub fn next(&self, wait: Duration) -> Option<Job> {
        self.jobs.recv_timeout(wait).ok()
    }

    /// Close it as shutting down, and wait for the thread.
    pub fn close(&self) {
        self.stopping.store(true, Ordering::Relaxed);
        if let Some(t) = self
            .thread
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
        {
            let _ = t.join();
        }
    }
}

/// The socket's URL for a githost at `host`: its scheme as ws or wss.
pub fn channel_url(host: &str) -> String {
    let host = host.trim_end_matches('/');
    let ws = if let Some(rest) = host.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = host.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        host.to_string()
    };
    format!("{ws}/api/runner/channel")
}

/// Where GITHOSTD_CHANNEL says the socket is. Only a test sets it.
#[derive(Debug, PartialEq)]
pub enum Reach {
    /// Unset: at the host itself.
    Host,
    /// `off`: there's none, and jobs are taken over HTTP.
    Off,
    /// A ws:// URL on this machine, where the walk's stand-in for the network listens.
    At(String),
}

impl Reach {
    /// The runner's credential goes to whatever this names, so anything but this machine is refused.
    pub fn of(value: Option<&str>) -> Result<Reach, String> {
        let url = match value {
            None | Some("") => return Ok(Reach::Host),
            Some("off") => return Ok(Reach::Off),
            Some(url) => url,
        };
        let here = url.parse::<tungstenite::http::Uri>().is_ok_and(|u| {
            u.scheme_str() == Some("ws")
                && u.authority().is_some_and(|a| !a.as_str().contains('@'))
                && matches!(u.host(), Some("127.0.0.1" | "[::1]"))
        });
        if here {
            return Ok(Reach::At(url.to_string()));
        }
        Err(
            "GITHOSTD_CHANNEL is for githostd's tests: \"off\", or a ws:// URL at 127.0.0.1 or [::1]. \
             Unset it, and githostd connects to its githost"
                .into(),
        )
    }
}

type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

/// A TCP connection to the host `uri` names, with every later read and write bounded.
fn dial(uri: &tungstenite::http::Uri) -> Result<TcpStream, String> {
    let host = uri.host().ok_or("a githost with no host name")?;
    let port = uri.port_u16().unwrap_or(match uri.scheme_str() {
        Some("wss") => 443,
        _ => 80,
    });
    // An IPv6 address comes in brackets, which the resolver doesn't take.
    let name = host.trim_start_matches('[').trim_end_matches(']');
    let mut last = format!("{host} has no address");
    for addr in (name, port).to_socket_addrs().map_err(|e| e.to_string())? {
        match TcpStream::connect_timeout(&addr, CONNECT_WITHIN) {
            Ok(tcp) => {
                tcp.set_read_timeout(Some(CONNECT_WITHIN))
                    .and_then(|()| tcp.set_write_timeout(Some(CONNECT_WITHIN)))
                    .and_then(|()| tcp.set_nodelay(true))
                    .map_err(|e| e.to_string())?;
                return Ok(tcp);
            }
            Err(e) => last = e.to_string(),
        }
    }
    Err(last)
}

fn connect(url: &str, token: &str) -> Result<Socket, String> {
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    let auth = format!("Bearer {token}")
        .parse()
        .map_err(|_| "a token that isn't a header value".to_string())?;
    req.headers_mut().insert("Authorization", auth);
    req.headers_mut().insert(
        "User-Agent",
        tungstenite::http::HeaderValue::from_static(crate::util::USER_AGENT),
    );
    let tcp = dial(req.uri())?;
    let (ws, _) = tungstenite::client_tls(req, tcp).map_err(|e| match e {
        HandshakeError::Failure(tungstenite::Error::Http(r)) => {
            format!("githost answered {} to the channel", r.status())
        }
        HandshakeError::Failure(e) => e.to_string(),
        HandshakeError::Interrupted(_) => "githost didn't finish the handshake in time".into(),
    })?;
    let tcp = match ws.get_ref() {
        MaybeTlsStream::Plain(s) => s,
        MaybeTlsStream::Rustls(s) => s.get_ref(),
        _ => return Err("an unexpected stream".into()),
    };
    tcp.set_read_timeout(Some(READ_TICK))
        .map_err(|e| e.to_string())?;
    Ok(ws)
}

fn hold(
    url: &str,
    token: &str,
    jobs: &Sender<Job>,
    (connected, connects): (&AtomicBool, &AtomicU64),
    stopping: &AtomicBool,
    problems: &Mutex<Vec<String>>,
) {
    let mut backoff = Duration::from_secs(1);
    let mut said: Option<String> = None;
    while !stopping.load(Ordering::Relaxed) {
        let problem = match connect(url, token) {
            Ok(mut ws) => {
                let since = Instant::now();
                connects.fetch_add(1, Ordering::Relaxed);
                connected.store(true, Ordering::Relaxed);
                let end = serve(&mut ws, jobs, stopping);
                connected.store(false, Ordering::Relaxed);
                // One that drops as soon as it opens waits longer each time, as one refused does.
                if since.elapsed() >= LIVED {
                    backoff = Duration::from_secs(1);
                    said = None;
                }
                match end {
                    Ok(()) => continue,
                    Err(e) => e,
                }
            }
            Err(e) => e,
        };
        // Said once until it changes, so a githost that's away doesn't fill the record.
        if said.as_deref() != Some(problem.as_str()) {
            problems
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(format!("channel: {problem}"));
            said = Some(problem);
        }
        let until = Instant::now() + backoff;
        while Instant::now() < until && !stopping.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

/// Read jobs until the socket closes or githostd stops, pinging on time. Ok when it closed as asked.
fn serve(ws: &mut Socket, jobs: &Sender<Job>, stopping: &AtomicBool) -> Result<(), String> {
    let mut pinged = Instant::now();
    // The last ping with nothing heard since.
    let mut unanswered = Some(pinged);
    let mut clock = SystemTime::now();
    ws.send(Message::text("ping")).map_err(|e| e.to_string())?;
    loop {
        if stopping.load(Ordering::Relaxed) {
            let _ = ws.close(Some(CloseFrame {
                code: CloseCode::Normal,
                reason: SHUTDOWN_REASON.into(),
            }));
            // Read until githost answers the close, a few seconds at most.
            let until = Instant::now() + Duration::from_secs(3);
            while Instant::now() < until {
                match ws.read() {
                    Ok(_) => {}
                    Err(tungstenite::Error::Io(e))
                        if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                    Err(_) => break,
                }
            }
            return Ok(());
        }
        if unanswered.is_some_and(|at| at.elapsed() >= PONG_WITHIN) {
            return Err("githost didn't answer a ping".into());
        }
        // `Instant` stands still while some machines sleep, so the wall clock says it slept.
        let slept = clock.elapsed().is_ok_and(|d| d >= SLEPT);
        clock = SystemTime::now();
        if pinged.elapsed() >= PING_EVERY || (slept && unanswered.is_none()) {
            ws.send(Message::text("ping")).map_err(|e| e.to_string())?;
            pinged = Instant::now();
            unanswered.get_or_insert(pinged);
        }
        let read = ws.read();
        if read.is_ok() {
            unanswered = None;
        }
        match read {
            Ok(Message::Text(t)) => {
                if t.as_str() == "pong" {
                    continue;
                }
                match serde_json::from_str::<Frame>(t.as_str()) {
                    Ok(Frame {
                        kind,
                        job: Some(job),
                    }) if kind == "job" => {
                        if jobs.send(job).is_err() {
                            return Ok(());
                        }
                    }
                    Ok(_) => {}
                    Err(e) => return Err(format!("a frame githostd can't read: {e}")),
                }
            }
            Ok(Message::Close(f)) => {
                return Err(match f {
                    Some(f) => format!("githost closed it: {} {}", u16::from(f.code), f.reason),
                    None => "githost closed it".into(),
                });
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(e) => return Err(e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    /// Until `is` holds, 10 s at most.
    fn within(what: &str, is: impl Fn() -> bool) {
        let until = Instant::now() + Duration::from_secs(10);
        while !is() {
            assert!(Instant::now() < until, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn said(ch: &Channel, what: &str) -> bool {
        let all = ch.problems.lock().unwrap();
        all.iter().any(|p| p.contains(what))
    }

    #[test]
    fn the_credential_goes_nowhere_but_its_host_or_this_machine() {
        assert_eq!(Reach::of(None), Ok(Reach::Host));
        assert_eq!(Reach::of(Some("off")), Ok(Reach::Off));
        for here in ["ws://127.0.0.1:81/api/runner/channel", "ws://[::1]:81/x"] {
            assert_eq!(Reach::of(Some(here)), Ok(Reach::At(here.into())));
        }
        for other in [
            "ws://example.com/x",
            "wss://githost.ai/api/runner/channel",
            "ws://127.0.0.1.example.com/x",
            "ws://127.0.0.1@example.com/x",
            "http://127.0.0.1/x",
            "Off",
            "127.0.0.1:81",
        ] {
            assert!(Reach::of(Some(other)).is_err(), "{other}");
        }
    }

    #[test]
    fn a_githost_that_answers_no_ping_counts_as_dropped_and_is_connected_to_again() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}", server.local_addr().unwrap());
        let ch = Channel::open(url, "t".into());
        // It opens the socket, then says nothing and closes nothing, as a dead connection looks.
        let first = tungstenite::accept(server.accept().unwrap().0).unwrap();
        within("the silence is noticed", || {
            said(&ch, "didn't answer a ping")
        });
        // Accepted again while the first is still open: githostd gave up on it by itself.
        let _second = tungstenite::accept(server.accept().unwrap().0).unwrap();
        within("a second connection", || ch.connects() == 2);
        drop(first);
        ch.close();
    }

    #[test]
    fn a_githost_that_answers_its_pings_stays_connected() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}", server.local_addr().unwrap());
        let ch = Channel::open(url, "t".into());
        let mut ws = tungstenite::accept(server.accept().unwrap().0).unwrap();
        assert_eq!(ws.read().unwrap(), Message::text("ping"));
        ws.send(Message::text("pong")).unwrap();
        std::thread::sleep(PONG_WITHIN * 4);
        assert!(ch.connected());
        assert_eq!(ch.connects(), 1);
        // Read on, so its close is answered.
        let reader = std::thread::spawn(move || while ws.read().is_ok() {});
        ch.close();
        reader.join().unwrap();
    }

    #[test]
    fn a_handshake_that_hangs_is_given_up_and_never_holds_up_closing() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}", server.local_addr().unwrap());
        let ch = Channel::open(url, "t".into());
        // Accepted, and never answered.
        let _held = server.accept().unwrap();
        within("the handshake is given up", || {
            said(&ch, "didn't finish the handshake")
        });
        assert!(!ch.connected());
        let from = Instant::now();
        ch.close();
        assert!(from.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn the_channel_is_the_hosts_with_its_scheme_as_a_sockets() {
        assert_eq!(
            channel_url("https://githost.ai"),
            "wss://githost.ai/api/runner/channel"
        );
        assert_eq!(
            channel_url("http://127.0.0.1:8787/"),
            "ws://127.0.0.1:8787/api/runner/channel"
        );
    }
}
