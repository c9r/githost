//! Test support: a fake githost. Real git serves the repositories (`git receive-pack
//! --stateless-rpc` and `git upload-pack`, behind Basic auth), so a pack githostd writes is
//! checked by git itself (receive.fsckObjects). The runner API (`/api/runner/*`) is a scripted
//! queue of jobs that records every call. Only tests run git; githostd never does in ended work.
#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};

pub fn tmp(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "githostd-test-{tag}-{}-{}",
        std::process::id(),
        rand()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d.canonicalize().unwrap()
}

fn rand() -> u64 {
    let mut b = [0u8; 8];
    std::fs::File::open("/dev/urandom")
        .unwrap()
        .read_exact(&mut b)
        .unwrap();
    u64::from_le_bytes(b)
}

/// Run git in `dir` with no global or system config; panics with stderr on failure.
pub fn git(dir: &Path, args: &[&str]) -> String {
    let o = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@t")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@t")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(
        o.status.success(),
        "git {args:?} in {}: {}",
        dir.display(),
        String::from_utf8_lossy(&o.stderr)
    );
    String::from_utf8_lossy(&o.stdout).trim().to_string()
}

#[derive(Default)]
pub struct State {
    /// login → token that git and the API accept for that agent.
    pub tokens: BTreeMap<String, String>,
    /// Jobs to hand out, in order.
    pub jobs: VecDeque<serde_json::Value>,
    /// What each request made with the runner's own token said it came from (`User-Agent`).
    pub user_agents: BTreeSet<String>,
    /// Every API call: (method, path, body).
    pub calls: Vec<(String, String, serde_json::Value)>,
    /// Transcript bytes by session.
    pub transcripts: BTreeMap<String, Vec<u8>>,
    pub finals: Vec<String>,
    pub minted: usize,
    /// Jobs handed out, by id.
    pub handed: BTreeMap<String, serde_json::Value>,
    /// Sessions as githost has them: session → {session, agent, state, native_id}.
    pub sessions: BTreeMap<String, serde_json::Value>,
    /// Repositories (`<name>.git`) whose git requests wait until released: a slow clone.
    pub holds: BTreeSet<String>,
    /// Git requests waiting on a hold now.
    pub held: usize,
    /// Agents that may read but not push: receive-pack answers them 403, saying so.
    pub read_only: BTreeSet<String>,
    /// Repositories (`<name>.git`) whose pushes are answered 413, as a push too big for githost is.
    pub too_large: BTreeSet<String>,
    /// Jobs whose answers are lost: the reply is cut off before its status, and the call is
    /// recorded as `LOST`.
    pub lose_acks: BTreeSet<String>,
    /// What each socket to `/api/runner/channel` is handed as it's accepted, a list a connection.
    /// With none left, the socket is refused (404), as by a githost that has none.
    pub sockets: VecDeque<Vec<serde_json::Value>>,
    /// Sockets accepted, and how many of those to close, oldest first.
    pub accepted: usize,
    pub close: usize,
    /// Where it says it serves MCP, when something does; else [`MCP_URL`].
    pub mcp_url: Option<String>,
    /// What an agent's containers saved (`/disk`), each object with its version.
    pub disk: BTreeMap<String, (Vec<u8>, u64)>,
    /// While this folder is there, a pack's read waits: a clone half way back (`hold_disk`).
    pub disk_hold: Option<PathBuf>,
}

/// Where the fake says it serves MCP: another host than its API, as a deployed githost's is.
pub const MCP_URL: &str = "http://mcp.githost.test/mcp";

pub struct Fake {
    pub url: String,
    pub repos: PathBuf,
    pub runner_token: String,
    pub state: Arc<(Mutex<State>, Condvar)>,
    server: Arc<tiny_http::Server>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.server.unblock();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        let _ = std::fs::remove_dir_all(&self.repos);
    }
}

impl Fake {
    pub fn start() -> Fake {
        Fake::start_at("127.0.0.1:0", None)
    }

    /// Listening at `bind`, and reached at `url`, or there.
    pub fn start_at(bind: &str, url: Option<String>) -> Fake {
        let server = Arc::new(tiny_http::Server::http(bind).unwrap());
        let url = url.unwrap_or_else(|| {
            format!(
                "http://127.0.0.1:{}",
                server.server_addr().to_ip().unwrap().port()
            )
        });
        let repos = tmp("repos");
        let state: Arc<(Mutex<State>, Condvar)> = Arc::default();
        let runner_token = "runner-token-0123456789".to_string();
        let (s2, st2, r2, rt2) = (
            server.clone(),
            state.clone(),
            repos.clone(),
            runner_token.clone(),
        );
        let thread = std::thread::spawn(move || {
            for rq in s2.incoming_requests() {
                let (st, r, rt) = (st2.clone(), r2.clone(), rt2.clone());
                std::thread::spawn(move || handle(rq, &st, &r, &rt));
            }
        });
        Fake {
            url,
            repos,
            runner_token,
            state,
            server,
            thread: Some(thread),
        }
    }

    /// A bare repository `<name>.git` with one commit on main; returns its clone URL.
    pub fn repo(&self, name: &str) -> String {
        let bare = self.repos.join(format!("{name}.git"));
        git(
            &self.repos,
            &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()],
        );
        git(&bare, &["config", "receive.fsckObjects", "true"]);
        let seed = tmp("seed");
        git(&seed, &["init", "-q", "-b", "main"]);
        std::fs::write(seed.join("README.md"), "hello\n").unwrap();
        std::fs::write(seed.join(".gitignore"), "build/\n*.log\n").unwrap();
        std::fs::create_dir_all(seed.join("src")).unwrap();
        std::fs::write(seed.join("src/lib.rs"), "fn main() {}\n").unwrap();
        git(&seed, &["add", "-A"]);
        git(&seed, &["commit", "-q", "-m", "seed"]);
        git(&seed, &["push", "-q", bare.to_str().unwrap(), "main"]);
        let _ = std::fs::remove_dir_all(&seed);
        format!("{}/{name}.git", self.url)
    }

    pub fn bare(&self, name: &str) -> PathBuf {
        self.repos.join(format!("{name}.git"))
    }

    pub fn agent(&self, login: &str, token: &str) {
        self.state
            .0
            .lock()
            .unwrap()
            .tokens
            .insert(login.into(), token.into());
    }

    /// Answer every push to `name` 413, after advertising its refs as usual.
    pub fn refuse_pushes(&self, name: &str) {
        self.state
            .0
            .lock()
            .unwrap()
            .too_large
            .insert(format!("{name}.git"));
    }

    /// Hold every git request to `<name>.git` until `release`.
    pub fn hold(&self, name: &str) {
        self.state
            .0
            .lock()
            .unwrap()
            .holds
            .insert(format!("{name}.git"));
    }

    /// Also from a test's guard while it panics: a failed wait may have poisoned the lock.
    pub fn release(&self, name: &str) {
        let (m, cv) = &*self.state;
        m.lock()
            .unwrap_or_else(|e| e.into_inner())
            .holds
            .remove(&format!("{name}.git"));
        cv.notify_all();
    }

    /// Git requests waiting on a hold now.
    pub fn held(&self) -> usize {
        self.state.0.lock().unwrap().held
    }

    /// Hold every read of a saved pack made while `folder` is there, until `None`.
    pub fn hold_disk(&self, folder: Option<PathBuf>) {
        let (m, cv) = &*self.state;
        m.lock().unwrap_or_else(|e| e.into_inner()).disk_hold = folder;
        cv.notify_all();
    }

    /// Wait until a git request is waiting on a hold.
    pub fn wait_held(&self, secs: u64) {
        let (m, cv) = &*self.state;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        let mut g = m.lock().unwrap();
        while g.held == 0 {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(!left.is_zero(), "no git request reached the hold");
            g = cv.wait_timeout(g, left).unwrap().0;
        }
    }

    /// As githost queues it: the job says whether its agent has a budget (none, unless the test does).
    pub fn push_job(&self, mut job: serde_json::Value) {
        if job["agent"]["budget"].is_null() {
            job["agent"]["budget"] = serde_json::json!(false);
        }
        let (m, cv) = &*self.state;
        m.lock().unwrap().jobs.push_back(job);
        cv.notify_all();
    }

    pub fn calls(&self, path_prefix: &str) -> Vec<(String, String, serde_json::Value)> {
        self.state
            .0
            .lock()
            .unwrap()
            .calls
            .iter()
            .filter(|c| c.1.starts_with(path_prefix))
            .cloned()
            .collect()
    }

    /// Wait until a call matching `pred` has been recorded.
    pub fn wait_call(
        &self,
        secs: u64,
        pred: impl Fn(&(String, String, serde_json::Value)) -> bool,
    ) -> (String, String, serde_json::Value) {
        let (m, cv) = &*self.state;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        let mut g = m.lock().unwrap();
        loop {
            if let Some(c) = g.calls.iter().find(|c| pred(c)) {
                return c.clone();
            }
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(
                !left.is_zero(),
                "timed out waiting for a call; calls so far: {:#?}",
                g.calls
            );
            g = cv.wait_timeout(g, left).unwrap().0;
        }
    }
}

fn basic_login(rq: &tiny_http::Request) -> Option<(String, String)> {
    let h = rq
        .headers()
        .iter()
        .find(|h| h.field.equiv("Authorization"))?;
    let v = h.value.as_str().strip_prefix("Basic ")?;
    let raw = unb64(v)?;
    let s = String::from_utf8(raw).ok()?;
    let (u, p) = s.split_once(':')?;
    Some((u.into(), p.into()))
}

fn bearer(rq: &tiny_http::Request) -> Option<String> {
    let h = rq
        .headers()
        .iter()
        .find(|h| h.field.equiv("Authorization"))?;
    h.value.as_str().strip_prefix("Bearer ").map(str::to_string)
}

fn unb64(s: &str) -> Option<Vec<u8>> {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut n = 0;
    for c in s.bytes().filter(|&c| c != b'=') {
        buf = buf << 6 | T.iter().position(|&t| t == c)? as u32;
        n += 6;
        if n >= 8 {
            n -= 8;
            out.push((buf >> n) as u8);
        }
    }
    Some(out)
}

fn respond(rq: tiny_http::Request, status: u16, ctype: &str, body: Vec<u8>) {
    let h = tiny_http::Header::from_bytes("Content-Type", ctype).unwrap();
    let _ = rq.respond(
        tiny_http::Response::from_data(body)
            .with_status_code(status)
            .with_header(h),
    );
}

fn json(rq: tiny_http::Request, status: u16, v: serde_json::Value) {
    respond(
        rq,
        status,
        "application/json",
        serde_json::to_vec(&v).unwrap(),
    );
}

/// A runner's socket: `jobs` pushed at once, its first ping answered, and closed when `until` returns.
fn socket(rq: tiny_http::Request, jobs: Vec<serde_json::Value>, until: impl FnOnce()) {
    use tungstenite::{Message, WebSocket, protocol::Role};
    let key = rq
        .headers()
        .iter()
        .find(|h| h.field.equiv("Sec-WebSocket-Key"))
        .map(|h| h.value.to_string())
        .unwrap();
    let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
    let answer = tiny_http::Response::empty(101).with_header(
        tiny_http::Header::from_bytes("Sec-WebSocket-Accept", accept.as_bytes()).unwrap(),
    );
    let stream = rq.upgrade("websocket", answer);
    let mut ws = WebSocket::from_raw_socket(stream, Role::Server, None);
    for job in jobs {
        let frame = serde_json::json!({ "kind": "job", "job": job }).to_string();
        ws.send(Message::text(frame)).unwrap();
    }
    if ws.read().is_ok() {
        let _ = ws.send(Message::text("pong"));
    }
    until();
    let _ = ws.close(None);
    let _ = ws.flush();
}

fn handle(
    mut rq: tiny_http::Request,
    st: &Arc<(Mutex<State>, Condvar)>,
    repos: &Path,
    runner_token: &str,
) {
    let url = rq.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    let path = path.to_string();
    let method = rq.method().to_string();
    if bearer(&rq).as_deref() == Some(runner_token) {
        let said = rq
            .headers()
            .iter()
            .find(|h| h.field.equiv("User-Agent"))
            .map_or_else(|| "(none)".to_string(), |h| h.value.to_string());
        st.0.lock().unwrap().user_agents.insert(said);
    }
    let mut body = Vec::new();
    // An upgrade's body is the whole connection, which ends only when the socket does.
    if path != "/api/runner/channel" {
        rq.as_reader().read_to_end(&mut body).unwrap();
    }

    if path == "/api/runner" {
        if bearer(&rq).as_deref() != Some(runner_token) {
            return json(rq, 401, serde_json::json!({"error": "runner token"}));
        }
        let g = st.0.lock().unwrap();
        let sessions: Vec<serde_json::Value> = g.sessions.values().cloned().collect();
        let mcp_url = g.mcp_url.clone().unwrap_or_else(|| MCP_URL.into());
        drop(g);
        return json(
            rq,
            200,
            serde_json::json!({"id": "r1", "name": "test", "kind": "local", "capacity": 2, "mcp_url": mcp_url, "sessions": sessions}),
        );
    }
    if let Some(rest) = path.strip_prefix("/api/runner/") {
        if bearer(&rq).as_deref() != Some(runner_token) {
            return json(rq, 401, serde_json::json!({"error": "runner token"}));
        }
        let v: serde_json::Value = if rest.contains("/transcript") {
            serde_json::json!({"bytes": body.len(), "query": query})
        } else {
            serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null)
        };
        let (m, cv) = &**st;
        if rest == "channel" {
            let mut g = m.lock().unwrap();
            let Some(jobs) = g.sockets.pop_front() else {
                drop(g);
                return json(rq, 404, serde_json::json!({"error": "no channel"}));
            };
            g.calls.push(("SOCKET".into(), path.clone(), v.clone()));
            g.accepted += 1;
            let n = g.accepted;
            cv.notify_all();
            drop(g);
            return socket(rq, jobs, || {
                let mut g = m.lock().unwrap();
                while g.close < n {
                    g = cv.wait(g).unwrap();
                }
            });
        }
        if rest == "jobs/take" {
            let wait = v["wait"].as_u64().unwrap_or(0).min(5);
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(wait);
            let mut g = m.lock().unwrap();
            g.calls.push((method.clone(), path.clone(), v.clone()));
            cv.notify_all();
            loop {
                if let Some(j) = g.jobs.pop_front() {
                    g.handed
                        .insert(j["id"].as_str().unwrap_or("").to_string(), j.clone());
                    drop(g);
                    return json(rq, 200, serde_json::json!({"job": j}));
                }
                let left = deadline.saturating_duration_since(std::time::Instant::now());
                if left.is_zero() {
                    drop(g);
                    return json(rq, 200, serde_json::json!({"job": null}));
                }
                g = cv.wait_timeout(g, left).unwrap().0;
            }
        }
        let mut g = m.lock().unwrap();
        let acked = rest
            .strip_prefix("jobs/")
            .and_then(|r| r.strip_suffix("/ack"));
        if acked.is_some_and(|id| g.lose_acks.contains(id)) {
            g.calls.push(("LOST".into(), path.clone(), v.clone()));
            cv.notify_all();
            drop(g);
            // Cut off mid-reply: nothing in it says whether githost heard. (Dropping the request
            // would answer 500, and its writer alone leaves the connection open.)
            let mut w = rq.into_writer();
            let _ = w.write_all(b"cut off\r\n\r\n").and_then(|()| w.flush());
            return;
        }
        g.calls.push((method.clone(), path.clone(), v.clone()));
        cv.notify_all();
        // Keep githost's view of the sessions, as the runner queue does.
        if let Some(id) = rest
            .strip_prefix("jobs/")
            .and_then(|r| r.strip_suffix("/ack"))
            && let Some(j) = g.handed.get(id).cloned()
        {
            let sid = j["session"].as_str().unwrap_or("").to_string();
            let agent = j["agent"]["login"].clone();
            match j["kind"].as_str().unwrap_or("") {
                "start" | "fresh" => {
                    if let Some(old) = j["ends"].as_str() {
                        g.sessions.remove(old);
                    }
                    if v["ok"] == true {
                        g.sessions.insert(sid.clone(), serde_json::json!({"session": sid, "agent": agent, "state": "running", "native_id": v["native_id"]}));
                    }
                }
                "stop" | "retire" => {
                    g.sessions.remove(&sid);
                    g.sessions.retain(|_, s| s["agent"] != agent);
                }
                _ => {}
            }
        }
        if let Some(sid) = rest
            .strip_prefix("sessions/")
            .and_then(|r| r.strip_suffix("/state"))
            && let Some(x) = g.sessions.get_mut(sid)
        {
            x["state"] = v["state"].clone();
        }
        if let Some(s) = rest.strip_prefix("sessions/") {
            if let Some(sid) = s.strip_suffix("/token") {
                g.minted += 1;
                let token = format!("tok-{sid}-{}", g.minted);
                // The agent is whoever the test registered for this session's agent; accept the new token for it.
                let login = g.tokens.keys().find(|l| sid.contains(l.as_str())).cloned();
                if let Some(l) = login {
                    g.tokens.insert(l, token.clone());
                }
                drop(g);
                return json(
                    rq,
                    200,
                    serde_json::json!({"token": token, "expires_at": now() + 3600}),
                );
            }
            if let Some(sid) = s.strip_suffix("/transcript") {
                if g.finals.iter().any(|f| f == sid) {
                    drop(g);
                    return json(
                        rq,
                        409,
                        serde_json::json!({"error": "closed", "final": true}),
                    );
                }
                let off: usize = query
                    .split('&')
                    .find_map(|kv| kv.strip_prefix("offset="))
                    .and_then(|x| x.parse().ok())
                    .unwrap_or(0);
                let t = g.transcripts.entry(sid.to_string()).or_default();
                if off != t.len() {
                    let have = t.len();
                    drop(g);
                    return json(
                        rq,
                        409,
                        serde_json::json!({"error": "offset", "have": have}),
                    );
                }
                t.extend_from_slice(&body);
                if query.contains("final=1") {
                    g.finals.push(sid.to_string());
                }
                return json(rq, 200, serde_json::json!({}));
            }
            return json(rq, 200, serde_json::json!({}));
        }
        if rest == "report" {
            return json(rq, 200, serde_json::json!({"stop": [], "unknown": []}));
        }
        return json(rq, 200, serde_json::json!({}));
    }

    // An agent's saved memory, as the gateway answers it for its container: R2's conditional writes.
    if let Some(name) = path.strip_prefix("/disk/") {
        if bearer(&rq).as_deref() != Some(runner_token) {
            return json(rq, 401, serde_json::json!({"error": "runner token"}));
        }
        let header = |k: &str| {
            let h = rq.headers().iter().find(|h| h.field.to_string().eq_ignore_ascii_case(k));
            h.map(|h| h.value.to_string())
        };
        let (m, cv) = &**st;
        let mut g = m.lock().unwrap();
        let version = g.disk.get(name).map(|(_, v)| *v);
        match method.as_str() {
            "GET" if name.is_empty() => {
                let names: Vec<String> = g.disk.keys().cloned().collect();
                drop(g);
                return json(rq, 200, serde_json::json!({"names": names, "cursor": null}));
            }
            "GET" => {
                while name.starts_with("pack-") && g.disk_hold.as_ref().is_some_and(|p| p.exists()) {
                    g = cv.wait(g).unwrap();
                }
                let Some((b, v)) = g.disk.get(name).cloned() else {
                    drop(g);
                    return respond(rq, 404, "text/plain", vec![]);
                };
                drop(g);
                let tag = tiny_http::Header::from_bytes("ETag", v.to_string()).unwrap();
                let _ = rq.respond(tiny_http::Response::from_data(b).with_header(tag));
            }
            "PUT" => {
                let lost = (header("if-none-match").is_some() && version.is_some())
                    || header("if-match").is_some_and(|t| Some(t) != version.map(|v| v.to_string()));
                if lost {
                    drop(g);
                    return respond(rq, 412, "text/plain", vec![]);
                }
                let v = version.unwrap_or(0) + 1;
                g.disk.insert(name.to_string(), (body, v));
                drop(g);
                let tag = tiny_http::Header::from_bytes("ETag", v.to_string()).unwrap();
                let _ = rq.respond(tiny_http::Response::empty(200).with_header(tag));
            }
            _ => {
                g.disk.remove(name);
                drop(g);
                respond(rq, 204, "text/plain", vec![]);
            }
        }
        return;
    }

    // A session's usage, on that session's own token (`tok-<session>-<n>`), as auth's
    // POST /session/usage admits only it.
    if let Some(sid) = path
        .strip_prefix("/api/v3/user/sessions/")
        .and_then(|r| r.strip_suffix("/usage"))
    {
        let own = bearer(&rq).is_some_and(|t| t.starts_with(&format!("tok-{sid}-")));
        if !own {
            return json(
                rq,
                403,
                serde_json::json!({"error": "not this session's token"}),
            );
        }
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
        let (m, cv) = &**st;
        m.lock().unwrap().calls.push((method, path.clone(), v));
        cv.notify_all();
        return json(rq, 200, serde_json::json!({"recorded": 1}));
    }

    // Git over smart HTTP: /<name>.git/info/refs?service=… and /<name>.git/git-…-pack.
    let Some((login, pass)) = basic_login(&rq) else {
        let h =
            tiny_http::Header::from_bytes("WWW-Authenticate", "Basic realm=\"githost\"").unwrap();
        let _ = rq.respond(tiny_http::Response::empty(401).with_header(h));
        return;
    };
    if st.0.lock().unwrap().tokens.get(&login) != Some(&pass) {
        return respond(rq, 401, "text/plain", b"bad credentials".to_vec());
    }
    let (repo, op) = match path.find(".git/") {
        Some(i) => (&path[1..i + 4], &path[i + 5..]),
        None => return respond(rq, 404, "text/plain", vec![]),
    };
    let bare = repos.join(repo);
    if !bare.is_dir() {
        return respond(rq, 404, "text/plain", vec![]);
    }
    {
        let (m, cv) = &**st;
        let mut g = m.lock().unwrap();
        if g.holds.contains(repo) {
            g.held += 1;
            cv.notify_all();
            while g.holds.contains(repo) {
                g = cv.wait(g).unwrap();
            }
            g.held -= 1;
        }
    }
    let service = if op == "info/refs" {
        query.strip_prefix("service=").unwrap_or("").to_string()
    } else {
        op.to_string()
    };
    if op == "git-receive-pack" && st.0.lock().unwrap().too_large.contains(repo) {
        return respond(rq, 413, "text/plain", b"Payload Too Large\n".to_vec());
    }
    if service == "git-receive-pack" && st.0.lock().unwrap().read_only.contains(&login) {
        return respond(
            rq,
            403,
            "text/plain",
            b"Only read access: this agent's grant doesn't let it push here\n".to_vec(),
        );
    }
    let sub = match service.as_str() {
        "git-receive-pack" => "receive-pack",
        "git-upload-pack" => "upload-pack",
        _ => return respond(rq, 403, "text/plain", vec![]),
    };
    let mut cmd = Command::new("git");
    cmd.env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .arg(sub)
        .arg("--stateless-rpc");
    if op == "info/refs" {
        cmd.arg("--advertise-refs");
    }
    let mut child = cmd
        .arg(&bare)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(&body).unwrap();
    let out = child.wait_with_output().unwrap();
    let mut b = Vec::new();
    if op == "info/refs" {
        let line = format!("# service={service}\n");
        b.extend(format!("{:04x}{line}0000", line.len() + 4).as_bytes());
        b.extend(out.stdout);
        respond(
            rq,
            200,
            &format!("application/x-{service}-advertisement"),
            b,
        );
    } else {
        respond(
            rq,
            200,
            &format!("application/x-{service}-result"),
            out.stdout,
        );
    }
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}
