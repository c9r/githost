//! A computer's socket to githost (MECHANISMS.md §8): `GET /api/runner/channel`, a WebSocket githost
//! pushes this runner's jobs down, `{"kind":"job","job":…}`, so githostd never polls for work. It pings
//! each minute ("ping"; githost's runtime answers "pong" without waking anything), and githost sees it
//! gone by the socket closing or its pings stopping: no heartbeat is written anywhere.
//!
//! One thread holds it and reconnects with backoff; jobs reach the main loop over a channel. A job
//! comes again when the socket connects anew (githost hands back what it holds that isn't answered,
//! in case this githostd restarted), so the main loop ignores one it's already running. While the
//! socket can't connect, the main loop takes over HTTP as before, so work never waits on it.
//! A container's githostd doesn't use it: its egress passes no upgrade, and its liveness is its
//! Container's.
use std::io::ErrorKind;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use tungstenite::client::IntoClientRequest;
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::api::Job;

/// How often it pings. githost counts a socket silent after three minutes without one.
const PING_EVERY: Duration = Duration::from_secs(60);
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
        let stopping = Arc::new(AtomicBool::new(false));
        let problems = Arc::new(Mutex::new(Vec::new()));
        let (c, s, p) = (connected.clone(), stopping.clone(), problems.clone());
        let thread = std::thread::spawn(move || hold(&url, &token, &tx, &c, &s, &p));
        Channel {
            jobs: rx,
            connected,
            stopping,
            thread: Mutex::new(Some(thread)),
            problems,
        }
    }

    /// Whether the socket is open now: jobs come down it, and the main loop doesn't take.
    pub fn connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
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

type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

fn connect(url: &str, token: &str) -> Result<Socket, String> {
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    let auth = format!("Bearer {token}")
        .parse()
        .map_err(|_| "a token that isn't a header value".to_string())?;
    req.headers_mut().insert("Authorization", auth);
    let (ws, _) = tungstenite::connect(req).map_err(|e| match e {
        tungstenite::Error::Http(r) => format!("githost answered {} to the channel", r.status()),
        e => e.to_string(),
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
    connected: &AtomicBool,
    stopping: &AtomicBool,
    problems: &Mutex<Vec<String>>,
) {
    let mut backoff = Duration::from_secs(1);
    let mut said: Option<String> = None;
    while !stopping.load(Ordering::Relaxed) {
        match connect(url, token) {
            Ok(mut ws) => {
                backoff = Duration::from_secs(1);
                said = None;
                connected.store(true, Ordering::Relaxed);
                let end = serve(&mut ws, jobs, stopping);
                connected.store(false, Ordering::Relaxed);
                if let Err(e) = end {
                    problems
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .push(format!("channel: {e}"));
                }
            }
            Err(e) => {
                // Said once until it changes, so a githost that's away doesn't fill the record.
                if said.as_deref() != Some(e.as_str()) {
                    problems
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .push(format!("channel: {e}"));
                    said = Some(e);
                }
            }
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
        if pinged.elapsed() >= PING_EVERY {
            ws.send(Message::text("ping")).map_err(|e| e.to_string())?;
            pinged = Instant::now();
        }
        match ws.read() {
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
