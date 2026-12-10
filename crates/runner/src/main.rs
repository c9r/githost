//! githost runner: runs `.github/workflows` for the gateway (contract: program repo,
//! projects/ci/PLAN.md). Holds no state worth keeping: a dispatch's objects and each job's
//! workspace live under `--data` only while they run.
//!
//! - `POST /dispatch` (JSON [`Dispatch`]) → 202; the dispatch runs in the background.
//! - `POST /cancel` `{runId}` → 200.
//! - `GET /health` → 200.
//!
//! All but `/health` need `x-githost-secret`. Environment: GITHOST_INTERNAL_SECRET (required),
//! GITHOST_GATEWAY (default for --gateway), GITHOST_RUNNER_SANDBOX (auto | required | off),
//! GITHOST_RUNNER_NETWORK (1 lets sandboxed jobs reach beyond loopback),
//! GITHOST_RUNNER_ALLOW_READ (colon-separated paths sandboxed jobs may read).

use githost_runner::dispatch::{self, Shared, Slots};
use githost_runner::exec::{Limits, Sandbox};
use githost_runner::gateway::{Dispatch, Http};
use githost_runner::job::Config;
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn main() {
    let mut listen = "127.0.0.1:0".to_string();
    // Default: under $TMPDIR (a private temporary directory per user or agent).
    let mut data = std::env::temp_dir().join(format!("githost-runner-{}", std::process::id()));
    let mut gateway = std::env::var("GITHOST_GATEWAY").unwrap_or_else(|_| "http://127.0.0.1:8787".into());
    let mut jobs = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 4);
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let v = args.next().unwrap_or_default();
        match a.as_str() {
            "--listen" => listen = v,
            "--data" => data = v.into(),
            "--gateway" => gateway = v,
            "--jobs" => jobs = v.parse().expect("--jobs takes a number"),
            _ => {
                eprintln!("unknown argument {a}; usage: githost-runner [--listen addr] [--data dir] [--gateway url] [--jobs n]");
                std::process::exit(2);
            }
        }
    }
    let secret = std::env::var("GITHOST_INTERNAL_SECRET").unwrap_or_else(|_| {
        eprintln!("GITHOST_INTERNAL_SECRET must be set");
        std::process::exit(2);
    });
    std::fs::create_dir_all(&data).expect("data dir");
    let data = std::fs::canonicalize(&data).unwrap_or(data);
    // Leftovers of a previous process (a crash) aren't anyone's any more.
    std::fs::remove_dir_all(data.join("work")).ok();
    std::fs::remove_dir_all(data.join("dispatch")).ok();

    let mode = std::env::var("GITHOST_RUNNER_SANDBOX").unwrap_or_else(|_| "auto".into());
    let network = std::env::var("GITHOST_RUNNER_NETWORK").is_ok_and(|v| v == "1");
    let allow_read: Vec<PathBuf> = std::env::var("GITHOST_RUNNER_ALLOW_READ").map(|v| std::env::split_paths(&v).collect()).unwrap_or_default();
    let sandbox = match Sandbox::probe(&mode, &data.join("probe"), vec![data.clone()], allow_read, network) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("runner: {e}");
            std::process::exit(1);
        }
    };
    std::fs::remove_dir_all(data.join("probe")).ok();
    eprintln!("runner: sandbox: {}", sandbox.describe());

    let cfg = Arc::new(Config {
        data,
        sandbox,
        limits: Limits::default(),
        path: std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into()),
        name: format!("githost-runner-{}", hostname()),
        kill_grace: Duration::from_millis(2500),
        heartbeat: Duration::from_secs(30),
        concurrency_poll: Duration::from_secs(2),
    });
    let shared = Arc::new(Shared {
        cfg,
        gw: Arc::new(Http::new(&gateway, &secret)),
        slots: Slots::new(jobs),
        runs: Mutex::default(),
        cancelled: Mutex::default(),
    });
    let server = tiny_http::Server::http(&listen).expect("listen");
    println!("runner listening on {}", server.server_addr().to_ip().expect("ip address"));
    std::io::stdout().flush().ok();
    let seen: Arc<Mutex<VecDeque<String>>> = Arc::default();
    for req in server.incoming_requests() {
        let (shared, secret, seen) = (shared.clone(), secret.clone(), seen.clone());
        std::thread::spawn(move || handle(&shared, &secret, &seen, req));
    }
}

fn hostname() -> String {
    std::env::var("HOSTNAME").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| "local".into())
}

fn respond(req: tiny_http::Request, status: u16, body: serde_json::Value) {
    let h = tiny_http::Header::from_bytes("content-type", "application/json").unwrap();
    req.respond(tiny_http::Response::from_data(serde_json::to_vec(&body).unwrap_or_default()).with_status_code(status).with_header(h)).ok();
}

fn handle(sh: &Arc<Shared>, secret: &str, seen: &Mutex<VecDeque<String>>, mut req: tiny_http::Request) {
    let url = req.url().split('?').next().unwrap_or("").to_string();
    if url == "/health" {
        req.respond(tiny_http::Response::from_string("ok")).ok();
        return;
    }
    let authed = req.headers().iter().any(|h| h.field.equiv("x-githost-secret") && h.value.as_str() == secret);
    if !authed {
        return respond(req, 403, serde_json::json!({"error": "forbidden"}));
    }
    let mut body = Vec::new();
    if req.as_reader().take(1 << 20).read_to_end(&mut body).is_err() {
        return respond(req, 400, serde_json::json!({"error": "unreadable body"}));
    }
    match (req.method(), url.as_str()) {
        (tiny_http::Method::Post, "/dispatch") => {
            let d: Dispatch = match serde_json::from_slice(&body) {
                Ok(d) => d,
                Err(e) => return respond(req, 400, serde_json::json!({"error": format!("invalid dispatch: {e}")})),
            };
            if d.dispatch_id.is_empty() || d.repo.is_empty() || d.repo.contains("..") || !d.repo.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b)) {
                return respond(req, 400, serde_json::json!({"error": "dispatchId and a valid repo are required"}));
            }
            if !matches!(d.event.as_str(), "push" | "pull_request" | "workflow_dispatch") {
                return respond(req, 400, serde_json::json!({"error": format!("event {:?} isn't one the runner handles", d.event)}));
            }
            {
                // The same dispatch twice (a retried request) runs once.
                let mut s = seen.lock().unwrap();
                if s.contains(&d.dispatch_id) {
                    return respond(req, 202, serde_json::json!({"accepted": true, "duplicate": true}));
                }
                s.push_back(d.dispatch_id.clone());
                if s.len() > 1000 {
                    s.pop_front();
                }
            }
            respond(req, 202, serde_json::json!({"accepted": true}));
            dispatch::handle(sh, d);
        }
        (tiny_http::Method::Post, "/cancel") => {
            let run_id = serde_json::from_slice::<serde_json::Value>(&body).ok().and_then(|v| v["runId"].as_u64());
            match run_id {
                Some(id) => {
                    let running = sh.cancel(id);
                    respond(req, 200, serde_json::json!({"ok": true, "running": running}))
                }
                None => respond(req, 400, serde_json::json!({"error": "runId is required"})),
            }
        }
        _ => respond(req, 404, serde_json::json!({"error": "not found"})),
    }
}
