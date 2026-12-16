//! githost runner: runs `.github/workflows` for githost. Its RunnerDomain hands it each dispatch,
//! and every call back goes to githost's `/api/runner/ci/dispatches/<id>/…` (crates/runner's
//! gateway.rs). Holds no state worth keeping: a dispatch's objects and each job's
//! workspace live under `--data` only while they run.
//!
//! - `POST /dispatch` (JSON [`Dispatch`]) → 202; the dispatch runs in the background.
//! - `POST /job` (JSON [`JobReq`]) → 202; that one job runs in the background (one.rs).
//! - `POST /cancel` `{runId}`, or `{repoId, jobId}` → 200.
//! - `GET /health` → 200.
//!
//! All but `/health` need `x-githost-secret`: GITHOST_RUNNER_SECRET, which RunnerDomain holds as
//! RUNNER_SECRET. The runner holds no credential of githost's own (it refuses to start with
//! GITHOST_INTERNAL_SECRET set): each dispatch carries a token for that dispatch alone, and every
//! call it makes for the dispatch, git's fetch included, carries that token.
//!
//! Without a working sandbox the runner runs no jobs: each run fails, saying why. Only the
//! operator's explicit choice runs them without one: GITHOST_RUNNER_ISOLATION=container (the
//! Container image's: the container is the boundary, and the runner, as root, runs each job as a
//! user of its own), GITHOST_RUNNER_ISOLATION=job (the container is one job's own, which may be root
//! in it: it takes one `POST /job` and no dispatch), or GITHOST_RUNNER_ALLOW_UNISOLATED=1 (unisolated).
//!
//! Environment: GITHOST_RUNNER_SECRET (required), GITHOST_GATEWAY (default for --gateway),
//! GITHOST_PUBLIC_URL (what jobs are told githost's address is, when it isn't the gateway's),
//! GITHOST_RUNNER_ISOLATION (container: without a sandbox, the container is the boundary;
//! job: the container is one job's own),
//! GITHOST_RUNNER_ALLOW_UNISOLATED (1: run jobs even without a sandbox, unisolated),
//! GITHOST_RUNNER_NETWORK (1 lets sandboxed jobs reach beyond loopback),
//! GITHOST_RUNNER_ALLOW_READ (colon-separated paths sandboxed jobs may read),
//! GITHOST_RUNNER_JOBS (jobs at once; default the CPUs, at most 4; --jobs overrides),
//! GITHOST_RUNNER_ALLOW_WRITE (colon-separated paths sandboxed jobs may write and read: caches the
//! operator shares between jobs, such as a cargo target directory; every job can change them).

use githost_runner::dispatch::{self, Shared, Slots};
use githost_runner::exec::{Fallback, Limits, Sandbox};
use githost_runner::gateway::{Dispatch, Http};
use githost_runner::job::Config;
use githost_runner::one::{self, JobReq};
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
    // GITHOST_RUNNER_JOBS (or --jobs): how many jobs run at once. 1 on a machine that should run
    // one heavy job at a time: jobs then wait for the slot, and none is cancelled for it.
    let mut jobs = match std::env::var("GITHOST_RUNNER_JOBS").ok().filter(|v| !v.is_empty()) {
        Some(v) => v.parse().ok().filter(|&n: &usize| n >= 1).unwrap_or_else(|| {
            eprintln!("GITHOST_RUNNER_JOBS must be a whole number of at least 1, not {v:?}");
            std::process::exit(2);
        }),
        None => std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 4),
    };
    // The sources this binary was built from (build.rs): scripts/serve.ts checks it before starting us.
    if std::env::args().nth(1).as_deref() == Some("--source-hash") {
        println!("{}", env!("GITHOST_SOURCE_HASH"));
        return;
    }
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
    if std::env::var_os("GITHOST_INTERNAL_SECRET").is_some() {
        // Whatever a job can read of this process must not open the gateway: refuse to hold it.
        eprintln!("runner: GITHOST_INTERNAL_SECRET is set, and the runner must never hold the gateway's secret. Give it GITHOST_RUNNER_SECRET instead (RunnerDomain's RUNNER_SECRET) and rotate INTERNAL_SECRET, which jobs on this runner may have seen.");
        std::process::exit(2);
    }
    let secret = std::env::var("GITHOST_RUNNER_SECRET").ok().filter(|s| s.len() >= 32).unwrap_or_else(|| {
        eprintln!("GITHOST_RUNNER_SECRET must be set (at least 32 characters)");
        std::process::exit(2);
    });
    std::fs::create_dir_all(&data).expect("data dir");
    let data = std::fs::canonicalize(&data).unwrap_or(data);
    // Leftovers of a previous process (a crash) aren't anyone's any more.
    std::fs::remove_dir_all(data.join("work")).ok();
    std::fs::remove_dir_all(data.join("dispatch")).ok();

    if let Ok(v) = std::env::var("GITHOST_RUNNER_SANDBOX") {
        eprintln!("runner: GITHOST_RUNNER_SANDBOX={v} is no longer read: a sandbox is always required, unless GITHOST_RUNNER_ALLOW_UNISOLATED=1");
    }
    let own = std::env::var("GITHOST_RUNNER_ISOLATION").is_ok_and(|v| v == "job");
    let fallback = match std::env::var("GITHOST_RUNNER_ISOLATION").as_deref() {
        Ok("job") => Fallback::Refuse,
        Ok("container") => Fallback::Container,
        Ok(v) if !v.is_empty() => {
            eprintln!("GITHOST_RUNNER_ISOLATION={v} isn't known (`container` or `job`)");
            std::process::exit(2);
        }
        _ if std::env::var("GITHOST_RUNNER_ALLOW_UNISOLATED").is_ok_and(|v| v == "1") => Fallback::Unisolated,
        _ => Fallback::Refuse,
    };
    // As root (a container), jobs run as users of their own: they may pass through the data
    // directory to their own job's, and list or read nothing else of it.
    if githost_runner::exec::is_root() {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o711)).expect("data dir permissions");
    }
    if own {
        if let Err(e) = githost_runner::dockerd::on_demand() {
            eprintln!("runner: docker: {e}");
        }
    }
    let network = std::env::var("GITHOST_RUNNER_NETWORK").is_ok_and(|v| v == "1");
    let allow_read: Vec<PathBuf> = std::env::var("GITHOST_RUNNER_ALLOW_READ").map(|v| std::env::split_paths(&v).collect()).unwrap_or_default();
    let allow_write: Vec<PathBuf> = std::env::var("GITHOST_RUNNER_ALLOW_WRITE")
        .map(|v| std::env::split_paths(&v).filter(|p| !p.as_os_str().is_empty()).map(|p| std::fs::canonicalize(&p).unwrap_or(p)).collect())
        .unwrap_or_default();
    if let Some(p) = allow_write.iter().find(|p| data.starts_with(p) || p.starts_with(&data)) {
        // Jobs writing the runner's data could reach other jobs' workspaces and dispatches.
        eprintln!("runner: GITHOST_RUNNER_ALLOW_WRITE path {} overlaps the runner's data directory {}", p.display(), data.display());
        std::process::exit(2);
    }
    let found = if own { Ok(Sandbox::own(githost_runner::exec::is_root())) } else { Sandbox::probe(fallback, &data.join("probe"), vec![data.clone()], allow_read, network) };
    let sandbox = match found {
        Ok(s) => Sandbox { allow_write, ..s },
        Err(e) => {
            eprintln!("runner: {e}");
            std::process::exit(1);
        }
    };
    std::fs::remove_dir_all(data.join("probe")).ok();
    eprintln!("runner: sandbox: {}", sandbox.describe());
    if let Some(why) = sandbox.refusal() {
        eprintln!("runner: REFUSING JOBS. {why}");
    } else if matches!(sandbox.kind, githost_runner::exec::Kind::None(_)) {
        eprintln!("runner: WARNING: jobs on this runner are NOT ISOLATED (GITHOST_RUNNER_ALLOW_UNISOLATED=1): a job can read other jobs' files and this runner's environment. Use it only where every workflow is trusted.");
    }

    let cfg = Arc::new(Config {
        data,
        sandbox,
        limits: if own { Limits::own() } else { Limits::default() },
        actions_url: "https://github.com".into(),
        path: std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into()),
        name: format!("githost-runner-{}", hostname()),
        kill_grace: Duration::from_millis(2500),
        heartbeat: Duration::from_secs(30),
        concurrency_poll: Duration::from_secs(2),
    });
    let gw = Http::new(&gateway, &secret);
    let gw = match std::env::var("GITHOST_PUBLIC_URL").ok().filter(|u| !u.is_empty()) {
        Some(u) => gw.public(&u),
        None => gw,
    };
    let gw = Arc::new(gw);
    let shared = Arc::new(Shared {
        cfg,
        gw: gw.clone(),
        slots: Slots::new(jobs),
        runs: Arc::default(),
        jobs: Arc::default(),
        cancelled: Arc::default(),
    });
    let server = tiny_http::Server::http(&listen).expect("listen");
    println!("runner listening on {}", server.server_addr().to_ip().expect("ip address"));
    std::io::stdout().flush().ok();
    let seen: Arc<Mutex<VecDeque<String>>> = Arc::default();
    for req in server.incoming_requests() {
        let (shared, gw, secret, seen) = (shared.clone(), gw.clone(), secret.clone(), seen.clone());
        std::thread::spawn(move || handle(&shared, &gw, &secret, &seen, req));
    }
}

fn hostname() -> String {
    std::env::var("HOSTNAME").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| "local".into())
}

fn respond(req: tiny_http::Request, status: u16, body: serde_json::Value) {
    let h = tiny_http::Header::from_bytes("content-type", "application/json").unwrap();
    req.respond(tiny_http::Response::from_data(serde_json::to_vec(&body).unwrap_or_default()).with_status_code(status).with_header(h)).ok();
}

/// The shared secret against what a request sent, in time that doesn't depend on where they first
/// differ (only on the length, which isn't secret): a byte-by-byte `==` would let a caller who can
/// time many requests learn the secret a prefix at a time.
fn secret_eq(sent: &[u8], secret: &[u8]) -> bool {
    sent.len() == secret.len() && sent.iter().zip(secret).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// The largest request taken: a job's comes with its workflow file, its event and what it needs of other jobs.
const BODY_MAX: u64 = 32 << 20;

#[derive(Debug, PartialEq)]
enum Seen {
    New,
    /// A request retried: it runs once.
    Again,
    /// Another came first, where only one may.
    Full,
}

/// Whether `id` is new here, remembering it. Where `only_one`, nothing is new after the first. One lock
/// for both questions, so that two sent together can't both be the first.
fn admit(seen: &Mutex<VecDeque<String>>, id: String, only_one: bool) -> Seen {
    let mut s = seen.lock().unwrap();
    if s.contains(&id) {
        return Seen::Again;
    }
    if only_one && !s.is_empty() {
        return Seen::Full;
    }
    s.push_back(id);
    if s.len() > 1000 {
        s.pop_front();
    }
    Seen::New
}

/// Whether this container is one job's own.
fn one_job(sh: &Shared) -> bool {
    matches!(sh.cfg.sandbox.kind, githost_runner::exec::Kind::Own)
}

fn handle(sh: &Arc<Shared>, gw: &Http, secret: &str, seen: &Mutex<VecDeque<String>>, mut req: tiny_http::Request) {
    let url = req.url().split('?').next().unwrap_or("").to_string();
    if url == "/health" {
        req.respond(tiny_http::Response::from_string("ok")).ok();
        return;
    }
    let authed = req.headers().iter().any(|h| h.field.equiv("x-githost-secret") && secret_eq(h.value.as_str().as_bytes(), secret.as_bytes()));
    if !authed {
        return respond(req, 403, serde_json::json!({"error": "forbidden"}));
    }
    let mut body = Vec::new();
    if req.as_reader().take(BODY_MAX).read_to_end(&mut body).is_err() {
        return respond(req, 400, serde_json::json!({"error": "unreadable body"}));
    }
    match (req.method(), url.as_str()) {
        (tiny_http::Method::Post, "/dispatch") if one_job(sh) => respond(req, 409, serde_json::json!({"error": "this container runs one job (POST /job), not a dispatch"})),
        (tiny_http::Method::Post, "/dispatch") => {
            let d: Dispatch = match serde_json::from_slice(&body) {
                Ok(d) => d,
                Err(e) => return respond(req, 400, serde_json::json!({"error": format!("invalid dispatch: {e}")})),
            };
            if d.dispatch_id.is_empty() || d.repo.is_empty() || d.repo.contains("..") || !d.repo.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b)) {
                return respond(req, 400, serde_json::json!({"error": "dispatchId and a valid repo are required"}));
            }
            // Every event the gateway dispatches (ci/trigger.ts, ci/store.ts): a kind missing here is
            // refused with a 400 the gateway retries forever, so nothing runs and nothing says why.
            if !matches!(d.event.as_str(), "push" | "pull_request" | "merge_group" | "workflow_dispatch") {
                return respond(req, 400, serde_json::json!({"error": format!("event {:?} isn't one the runner handles", d.event)}));
            }
            if admit(seen, d.dispatch_id.clone(), false) != Seen::New {
                return respond(req, 202, serde_json::json!({"accepted": true, "duplicate": true}));
            }
            respond(req, 202, serde_json::json!({"accepted": true}));
            dispatch::handle(sh, d);
        }
        (tiny_http::Method::Post, "/job") => {
            let j: JobReq = match serde_json::from_slice(&body) {
                Ok(j) => j,
                Err(e) => return respond(req, 400, serde_json::json!({"error": format!("invalid job: {e}")})),
            };
            if let Err(e) = j.check() {
                return respond(req, 400, serde_json::json!({"error": e}));
            }
            // Nothing in a job's own container is kept from it, so no second job may join or follow it there.
            match admit(seen, format!("job {}", j.id()), one_job(sh)) {
                Seen::New => {}
                Seen::Again => return respond(req, 202, serde_json::json!({"accepted": true, "duplicate": true})),
                Seen::Full => return respond(req, 409, serde_json::json!({"error": "this container has had its one job"})),
            }
            let flag = one::take(sh, &j);
            respond(req, 202, serde_json::json!({"accepted": true}));
            one::run(sh, gw, j, flag);
            // Its container has nothing left to do. The runner is the container's first process, so
            // this ends it, with whatever the job's steps left running.
            if one_job(sh) {
                std::process::exit(0);
            }
        }
        (tiny_http::Method::Post, "/cancel") => {
            let what = serde_json::from_slice::<serde_json::Value>(&body).unwrap_or_default();
            if let (Some(repo), Some(job)) = (what["repoId"].as_str(), what["jobId"].as_u64()) {
                let running = one::cancel(sh, repo, job);
                return respond(req, 200, serde_json::json!({"ok": true, "running": running}));
            }
            let run_id = what["runId"].as_u64();
            match run_id {
                Some(id) => {
                    let running = sh.cancel(id);
                    respond(req, 200, serde_json::json!({"ok": true, "running": running}))
                }
                None => respond(req, 400, serde_json::json!({"error": "runId, or repoId and jobId, is required"})),
            }
        }
        _ => respond(req, 404, serde_json::json!({"error": "not found"})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_container_of_its_own_takes_one_job() {
        let seen = Arc::new(Mutex::new(VecDeque::new()));
        let together: Vec<_> = (0..16).map(|i| { let seen = seen.clone(); std::thread::spawn(move || admit(&seen, format!("job {i}"), true)) }).collect();
        let got: Vec<Seen> = together.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(got.iter().filter(|s| **s == Seen::New).count(), 1, "{got:?}");
        let first = seen.lock().unwrap()[0].clone();
        assert_eq!(admit(&seen, first.clone(), true), Seen::Again);
        assert_eq!(admit(&seen, "another".into(), false), Seen::New);
    }
}
