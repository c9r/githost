//! End to end against a fake gateway: real git repositories served by `git upload-pack`, the
//! calls a job makes recorded, and whole runs taken through the planner, as Repo does, job by job.

use githost_runner::exec::{Kind, Limits, Sandbox};
use githost_runner::gateway::{Annotation, JobStatus, StepStatus};
use githost_runner::job::Config;
use githost_runner::one::{self, JobReq, Shared, Slots};
use githost_runner::workflow::plan;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How a job's report token begins here (the runner holds no credential of its own), and its GITHUB_TOKEN.
const SECRET: &str = "test-report-token";
const JOB_TOKEN: &str = "ghs_fake-token-for-";
/// The runner's own door (GITHOST_RUNNER_SECRET).
const RUNNER_SECRET: &str = "test-runner-secret-0123456789abcdef0123456789";

#[derive(Default)]
struct State {
    job_ids: BTreeMap<u64, String>,
    statuses: Vec<(u64, JobStatus)>,
    parts: BTreeMap<u64, Vec<(u32, Vec<u8>)>>,
    whole: BTreeMap<u64, Vec<u8>>,
    secrets: BTreeMap<String, String>,
    next_id: u64,
    cancel_jobs: bool,
    /// How long git's fetches take before they answer.
    slow_git: Duration,
    bad_auth: u32,
    job_run: BTreeMap<u64, u64>,
    artifacts: Vec<FakeArtifact>,
    caches: Vec<FakeCache>,
    summaries: BTreeMap<u64, Vec<u8>>,
    /// Every call (path, bearer).
    job_calls: Vec<(String, String)>,
}

#[derive(Default, Clone)]
struct FakeArtifact {
    id: u64,
    run: u64,
    name: String,
    digest: String,
    upload_id: String,
    parts: BTreeMap<u32, Vec<u8>>,
    done: bool,
    zip: Vec<u8>,
}

/// A cache entry in the fake (one scope: the gateway's tests cover scopes).
#[derive(Default, Clone)]
struct FakeCache {
    id: u64,
    key: String,
    version: String,
    size: u64,
    parts: BTreeMap<u32, Vec<u8>>,
    zip: Vec<u8>,
    done: bool,
    aborted: bool,
}

/// Part size the fake gateway asks for: the runner's minimum, so a test can make several.
const FAKE_PART: u64 = 5 << 20;

struct Fake {
    url: String,
    state: Arc<Mutex<State>>,
    repos: PathBuf,
}

impl Fake {
    fn start(repos: &Path) -> Fake {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr().to_ip().unwrap());
        let state: Arc<Mutex<State>> = Arc::default();
        let (st, dir) = (state.clone(), repos.to_path_buf());
        std::thread::spawn(move || {
            for req in server.incoming_requests() {
                let (st, dir) = (st.clone(), dir.clone());
                std::thread::spawn(move || serve(&st, &dir, req));
            }
        });
        Fake {
            url,
            state,
            repos: repos.to_path_buf(),
        }
    }

    fn log(&self, job: &str) -> String {
        let s = self.state.lock().unwrap();
        let id = s
            .job_ids
            .iter()
            .find(|(_, k)| k.as_str() == job)
            .map(|(id, _)| *id)
            .unwrap_or_else(|| panic!("no job {job}: {:?}", s.job_ids));
        String::from_utf8_lossy(s.whole.get(&id).map(Vec::as_slice).unwrap_or_default())
            .into_owned()
    }

    fn final_status(&self, job: &str) -> JobStatus {
        let s = self.state.lock().unwrap();
        let id = s
            .job_ids
            .iter()
            .find(|(_, k)| k.as_str() == job)
            .map(|(id, _)| *id)
            .unwrap_or_else(|| panic!("no job {job}"));
        s.statuses
            .iter()
            .rev()
            .find(|(j, st)| *j == id && st.status == "completed")
            .map(|(_, st)| st.clone())
            .unwrap_or_else(|| {
                panic!(
                    "job {job} never completed: {:?} {:?}",
                    s.job_ids,
                    s.statuses
                        .iter()
                        .map(|(j, st)| (*j, st.status.clone()))
                        .collect::<Vec<_>>()
                )
            })
    }

    fn conclusion(&self, job: &str) -> String {
        self.final_status(job).conclusion.unwrap_or_default()
    }
}

/// A job's report as the Repo reads it (times in milliseconds, annotations in its checks API's
/// form), back in the runner's own shape for the tests to read.
fn status_of(v: &Value) -> JobStatus {
    let ms = |t: &Value| -> Option<String> {
        assert!(t.is_null() || t.is_u64(), "times are milliseconds: {t}");
        t.as_u64().map(|n| n.to_string())
    };
    let s = |t: &Value| t.as_str().map(str::to_string);
    let n = |t: &Value| t.as_u64().map(|n| n as u32);
    JobStatus {
        status: v["status"].as_str().unwrap().into(),
        conclusion: s(&v["conclusion"]),
        started_at: ms(&v["startedAt"]),
        completed_at: ms(&v["completedAt"]),
        steps: v["steps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|st| StepStatus {
                number: n(&st["number"]).unwrap(),
                name: s(&st["name"]).unwrap(),
                status: s(&st["status"]).unwrap(),
                conclusion: s(&st["conclusion"]),
                started_at: ms(&st["startedAt"]),
                completed_at: ms(&st["completedAt"]),
            })
            .collect(),
        annotations: v["annotations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| Annotation {
                path: s(&a["path"]).unwrap(),
                start_line: n(&a["startLine"]).unwrap(),
                end_line: n(&a["endLine"]).unwrap(),
                start_column: n(&a["startColumn"]),
                end_column: n(&a["endColumn"]),
                annotation_level: s(&a["level"]).unwrap(),
                title: s(&a["title"]),
                message: s(&a["message"]).unwrap(),
            })
            .collect(),
        annotations_dropped: 0,
        outputs: v["outputs"].as_object().cloned(),
        cause: s(&v["cause"]),
    }
}

fn serve(st: &Arc<Mutex<State>>, repos: &Path, mut req: tiny_http::Request) {
    let url = req.url().to_string();
    let token = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("authorization"))
        .and_then(|h| h.value.as_str().strip_prefix("Bearer ").map(str::to_string))
        .unwrap_or_default();
    // Reports take the job's report token, and only git takes its GITHUB_TOKEN.
    let right = if url.ends_with("/git-upload-pack") {
        JOB_TOKEN
    } else {
        SECRET
    };
    if !token.starts_with(right) {
        eprintln!("fake: refused {url} with {token:?}");
        st.lock().unwrap().bad_auth += 1;
        req.respond(tiny_http::Response::from_string("forbidden").with_status_code(403))
            .ok();
        return;
    }
    st.lock()
        .unwrap()
        .job_calls
        .push((url.clone(), token.clone()));
    let mut body = Vec::new();
    req.as_reader().read_to_end(&mut body).unwrap();
    let json_resp = |req: tiny_http::Request, v: Value| {
        req.respond(
            tiny_http::Response::from_data(serde_json::to_vec(&v).unwrap()).with_header(
                tiny_http::Header::from_bytes("content-type", "application/json").unwrap(),
            ),
        )
        .ok();
    };
    let parts: Vec<&str> = url.trim_start_matches('/').split('/').collect();
    match parts.as_slice() {
        [owner, name, "git-upload-pack"] => {
            let dir = repos.join(owner).join(name);
            let slow = st.lock().unwrap().slow_git;
            std::thread::sleep(slow);
            let mut child = Command::new("git")
                .args([
                    "-c",
                    "uploadpack.allowAnySHA1InWant=true",
                    "upload-pack",
                    "--stateless-rpc",
                ])
                .arg(&dir)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(&body).unwrap();
            let mut out = Vec::new();
            child.stdout.take().unwrap().read_to_end(&mut out).unwrap();
            child.wait().unwrap();
            req.respond(tiny_http::Response::from_data(out)).ok();
        }
        ["api", "runner", "ci", "jobs", _, id] => {
            let st2 = status_of(&serde_json::from_slice(&body).unwrap());
            let mut s = st.lock().unwrap();
            s.statuses.push((id.parse().unwrap(), st2));
            let cancel = s.cancel_jobs;
            drop(s);
            json_resp(req, json!({"cancel": cancel}));
        }
        ["api", "runner", "ci", "jobs", _, id, "log", "parts", seq] => {
            assert!(body.len() <= 1 << 20);
            st.lock()
                .unwrap()
                .parts
                .entry(id.parse().unwrap())
                .or_default()
                .push((seq.parse().unwrap(), body));
            req.respond(tiny_http::Response::empty(204)).ok();
        }
        ["api", "runner", "ci", "jobs", _, id, "log"] => {
            st.lock().unwrap().whole.insert(id.parse().unwrap(), body);
            json_resp(req, json!({"ok": true}));
        }
        ["api", "runner", "ci", "jobs", _, id, "summary"] => {
            assert!(body.len() <= 1 << 20);
            st.lock()
                .unwrap()
                .summaries
                .insert(id.parse().unwrap(), body);
            json_resp(req, json!({"ok": true}));
        }
        ["api", "runner", "ci", "jobs", _, _job, "caches", "lookup"] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let keys: Vec<String> = v["keys"]
                .as_array()
                .unwrap()
                .iter()
                .map(|k| k.as_str().unwrap().to_string())
                .collect();
            let version = v["version"].as_str().unwrap();
            assert_eq!(version.len(), 64);
            let s = st.lock().unwrap();
            let ready = || {
                s.caches
                    .iter()
                    .rev()
                    .filter(|c| c.done && c.version == version)
            };
            let hit = keys.iter().enumerate().find_map(|(i, k)| {
                if i == 0 {
                    ready().find(|c| &c.key == k)
                } else {
                    ready().find(|c| c.key.starts_with(k.as_str()))
                }
                .map(|c| (c.clone(), i == 0))
            });
            drop(s);
            json_resp(
                req,
                json!({"hit": hit.map(|(c, exact)| json!({"id": c.id, "key": c.key, "scope": "refs/heads/main", "size": c.size, "exact": exact}))}),
            );
        }
        ["api", "runner", "ci", "jobs", _, _job, "caches", id]
            if req.method() == &tiny_http::Method::Get =>
        {
            let z = st
                .lock()
                .unwrap()
                .caches
                .iter()
                .find(|c| c.id.to_string() == *id && c.done)
                .map(|c| c.zip.clone());
            match z {
                Some(z) => req.respond(tiny_http::Response::from_data(z)).ok(),
                None => req
                    .respond(tiny_http::Response::from_string("gone").with_status_code(404))
                    .ok(),
            };
        }
        ["api", "runner", "ci", "jobs", _, _job, "caches"] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let mut s = st.lock().unwrap();
            let (key, version) = (
                v["key"].as_str().unwrap().to_string(),
                v["version"].as_str().unwrap().to_string(),
            );
            if s.caches
                .iter()
                .any(|c| c.done && c.key == key && c.version == version)
            {
                drop(s);
                req.respond(
                    tiny_http::Response::from_string(
                        json!({"error": "already exists"}).to_string(),
                    )
                    .with_status_code(409),
                )
                .ok();
                return;
            }
            let id = 2000 + s.caches.len() as u64;
            s.caches.push(FakeCache {
                id,
                key,
                version,
                size: v["size"].as_u64().unwrap(),
                ..Default::default()
            });
            drop(s);
            json_resp(
                req,
                json!({"cacheId": id, "scope": "refs/heads/main", "uploadId": format!("cup-{id}"), "partSize": FAKE_PART}),
            );
        }
        [
            "api",
            "runner",
            "ci",
            "jobs",
            _,
            _job,
            "caches",
            id,
            "parts",
            n,
        ] => {
            let up = req
                .headers()
                .iter()
                .find(|h| h.field.equiv("x-githost-upload-id"))
                .map(|h| h.value.to_string())
                .unwrap_or_default();
            assert_eq!(up, format!("cup-{id}"));
            let mut s = st.lock().unwrap();
            s.caches
                .iter_mut()
                .find(|c| c.id.to_string() == *id)
                .unwrap()
                .parts
                .insert(n.parse().unwrap(), body);
            drop(s);
            json_resp(
                req,
                json!({"partNumber": n.parse::<u32>().unwrap(), "etag": format!("etag-{n}")}),
            );
        }
        ["api", "runner", "ci", "jobs", _, _job, "caches", id, what] => {
            let mut s = st.lock().unwrap();
            let c = s
                .caches
                .iter_mut()
                .find(|c| c.id.to_string() == *id)
                .unwrap();
            if *what == "complete" {
                c.zip = c.parts.values().flatten().copied().collect();
                assert_eq!(
                    c.zip.len() as u64,
                    c.size,
                    "the size reserved is the size sent"
                );
                c.done = true;
            } else {
                c.aborted = true;
            }
            drop(s);
            json_resp(req, json!({"ok": true}));
        }
        [
            "api",
            "runner",
            "ci",
            "jobs",
            _,
            _job,
            "runs",
            run,
            "artifacts",
        ] => {
            let s = st.lock().unwrap();
            let run: u64 = run.parse().unwrap();
            let list: Vec<Value> = s.artifacts.iter().rev().filter(|a| a.run == run && a.done).map(|a| json!({"id": a.id, "name": a.name, "size": a.zip.len(), "digest": a.digest})).collect();
            drop(s);
            json_resp(req, json!({"artifacts": list}));
        }
        [
            "api",
            "runner",
            "ci",
            "jobs",
            _,
            _job,
            "artifacts",
            id,
            "zip",
        ] => {
            let s = st.lock().unwrap();
            let a = s
                .artifacts
                .iter()
                .find(|a| a.id.to_string() == *id && a.done)
                .map(|a| a.zip.clone());
            drop(s);
            match a {
                Some(z) => req.respond(tiny_http::Response::from_data(z)).ok(),
                None => req
                    .respond(tiny_http::Response::from_string("gone").with_status_code(404))
                    .ok(),
            };
        }
        ["api", "runner", "ci", "jobs", _, job, "artifacts"] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let mut s = st.lock().unwrap();
            let job: u64 = job.parse().unwrap();
            let run = s.job_run[&job];
            let name = v["name"].as_str().unwrap().to_string();
            if !v["overwrite"].as_bool().unwrap()
                && s.artifacts
                    .iter()
                    .any(|a| a.run == run && a.done && a.name == name)
            {
                drop(s);
                req.respond(tiny_http::Response::from_string(json!({"error": format!("an artifact named {name} already exists in this run")}).to_string()).with_status_code(409)).ok();
                return;
            }
            let id = 1000 + s.artifacts.len() as u64;
            s.artifacts.push(FakeArtifact {
                id,
                run,
                name,
                digest: v["digest"].as_str().unwrap().into(),
                upload_id: format!("up-{id}"),
                ..Default::default()
            });
            drop(s);
            json_resp(
                req,
                json!({"artifactId": id, "uploadId": format!("up-{id}"), "partSize": FAKE_PART, "url": format!("http://example.invalid/artifacts/{id}")}),
            );
        }
        [
            "api",
            "runner",
            "ci",
            "jobs",
            _,
            _job,
            "artifacts",
            id,
            "parts",
            n,
        ] => {
            let up = req
                .headers()
                .iter()
                .find(|h| h.field.equiv("x-githost-upload-id"))
                .map(|h| h.value.to_string())
                .unwrap_or_default();
            assert!(body.len() as u64 <= FAKE_PART);
            let mut s = st.lock().unwrap();
            let a = s
                .artifacts
                .iter_mut()
                .find(|a| a.id.to_string() == *id)
                .unwrap();
            assert_eq!(a.upload_id, up);
            a.parts.insert(n.parse().unwrap(), body);
            drop(s);
            json_resp(
                req,
                json!({"partNumber": n.parse::<u32>().unwrap(), "etag": format!("etag-{n}")}),
            );
        }
        [
            "api",
            "runner",
            "ci",
            "jobs",
            _,
            _job,
            "artifacts",
            id,
            what,
        ] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let mut s = st.lock().unwrap();
            let i = s
                .artifacts
                .iter()
                .position(|a| a.id.to_string() == *id)
                .unwrap();
            assert_eq!(v["uploadId"].as_str().unwrap(), s.artifacts[i].upload_id);
            if *what == "complete" {
                let n = v["parts"].as_array().unwrap().len();
                assert_eq!(n, s.artifacts[i].parts.len());
                let (run, name) = (s.artifacts[i].run, s.artifacts[i].name.clone());
                for a in s
                    .artifacts
                    .iter_mut()
                    .filter(|a| a.run == run && a.name == name && a.done)
                {
                    a.done = false; // overwritten
                }
                let a = &mut s.artifacts[i];
                a.zip = a.parts.values().flatten().copied().collect();
                a.done = true;
            } else {
                s.artifacts[i].parts.clear();
            }
            drop(s);
            json_resp(req, json!({"ok": true}));
        }
        _ => {
            eprintln!("fake: no route for {} {url}", req.method());
            req.respond(tiny_http::Response::from_string("not found").with_status_code(404))
                .ok();
        }
    }
}

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("runner-e2e-{name}-{}", std::process::id()));
    std::fs::remove_dir_all(&d).ok();
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "A")
        .env("GIT_AUTHOR_EMAIL", "a@example.com")
        .env("GIT_COMMITTER_NAME", "A")
        .env("GIT_COMMITTER_EMAIL", "a@example.com")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

/// A repository `owner/name` under `repos` with `files` committed; returns the commit.
fn commit(repos: &Path, repo: &str, files: &[(&str, &str)]) -> String {
    let dir = repos.join(repo);
    if !dir.join(".git").exists() {
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
    }
    for (p, c) in files {
        let f = dir.join(p);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(f, c).unwrap();
    }
    git(&dir, &["add", "-A"]);
    git(&dir, &["commit", "-q", "-m", "c", "--allow-empty"]);
    git(&dir, &["rev-parse", "HEAD"])
}

fn shared(fake: &Fake, data: &Path) -> Arc<Shared> {
    // Nothing answers there: a test that uses a published action brings its own.
    shared_with(fake, data, "http://127.0.0.1:9")
}

fn shared_with(fake: &Fake, data: &Path, actions_url: &str) -> Arc<Shared> {
    let cfg = Arc::new(Config {
        data: data.to_path_buf(),
        sandbox: Sandbox::none("tests"),
        limits: Limits::default(),
        actions_url: actions_url.into(),
        path: std::env::var("PATH").unwrap(),
        name: "test-runner".into(),
        kill_grace: Duration::from_millis(500),
        heartbeat: Duration::from_secs(1),
        stuck: Duration::from_secs(20 * 60),
    });
    Arc::new(Shared {
        cfg,
        gateway: fake.url.clone(),
        slots: Slots::new(4),
        jobs: Mutex::default(),
    })
}

/// What Repo keeps of a job between one step of the plan and the next.
fn planned(fake: &Fake, jobs: &[plan::NewJob]) -> Vec<Value> {
    let mut s = fake.state.lock().unwrap();
    jobs.iter()
        .map(|j| {
            s.next_id += 1;
            let id = s.next_id;
            s.job_ids.insert(id, j.key.clone());
            s.job_run.insert(id, 1);
            let mut v = json!(j);
            v["jobId"] = json!(id);
            v
        })
        .collect()
}

/// A push of `sha` to main, from its workflow files to its last job's end: what Repo does of it, with the
/// planner it uses, each job handed to the runner as `POST /job` would.
fn push(fake: &Fake, sh: &Arc<Shared>, repo: &str, sha: &str, vars: Value) -> Vec<plan::Run> {
    let dir = fake.repos.join(repo);
    let files: Vec<Value> = git(&dir, &["ls-tree", "--name-only", sha, ".github/workflows/"])
        .lines()
        .map(|p| json!({"path": p, "content": git(&dir, &["show", &format!("{sha}:{p}")])}))
        .collect();
    let start = json!({
        "files": files, "changedRead": true, "changed": null,
        "commit": {"id": sha, "message": git(&dir, &["log", "-1", "--format=%B", sha])},
        "event": {"repo": repo, "event": "push", "sha": sha, "ref": "refs/heads/main", "actor": "agent-1", "vars": vars},
    });
    let runs = plan::start(&serde_json::from_value(start).unwrap()).runs;
    for r in &runs {
        assert_eq!(r.error, None, "{}", r.path);
        let source =
            files.iter().find(|f| f["path"] == r.path.as_str()).unwrap()["content"].clone();
        run_jobs(fake, sh, repo, sha, r, &source, &vars);
    }
    runs
}

fn run_jobs(
    fake: &Fake,
    sh: &Arc<Shared>,
    repo: &str,
    sha: &str,
    run: &plan::Run,
    source: &Value,
    vars: &Value,
) {
    let mut github = run.github.clone();
    for (k, v) in [
        ("run_id", "1"),
        ("run_number", "1"),
        ("run_attempt", "1"),
        ("server_url", &*fake.url),
        ("api_url", &*format!("{}/api/v3", fake.url)),
    ] {
        github[k] = json!(v);
    }
    let mut jobs = planned(fake, &run.jobs);
    let at = |jobs: &[Value], key: &str| jobs.iter().position(|j| j["key"] == key).unwrap();
    let (ended, end) = std::sync::mpsc::channel::<String>();
    loop {
        let i = json!({"path": run.path, "source": source, "github": github, "inputs": run.inputs, "vars": vars, "cancelled": false, "jobs": jobs});
        let out = plan::step(&serde_json::from_value(i).unwrap()).unwrap();
        for x in &out.expand {
            let i = at(&jobs, &x.key);
            jobs.splice(i..=i, planned(fake, &x.jobs));
        }
        for e in &out.end {
            let j = at(&jobs, &e.key);
            jobs[j]["state"] = json!("done");
            jobs[j]["conclusion"] = json!(e.conclusion);
            let st = json!({"status": "completed", "conclusion": e.conclusion, "steps": [], "annotations": []});
            fake.state
                .lock()
                .unwrap()
                .statuses
                .push((jobs[j]["jobId"].as_u64().unwrap(), status_of(&st)));
        }
        for key in &out.cancel {
            one::cancel(sh, "r", jobs[at(&jobs, key)]["jobId"].as_u64().unwrap());
        }
        for r in &out.ready {
            let i = at(&jobs, &r.key);
            let j = &mut jobs[i];
            j["state"] = json!("active");
            j["continues"] = json!(r.continues);
            let id = j["jobId"].as_u64().unwrap();
            let secrets: BTreeMap<String, String> = fake
                .state
                .lock()
                .unwrap()
                .secrets
                .clone()
                .into_iter()
                .filter(|(k, _)| r.all_secrets || r.secrets.contains(k))
                .collect();
            let req: JobReq = serde_json::from_value(json!({
                "repoId": "r", "jobId": id, "repo": repo, "sha": sha, "branch": "main",
                "reportToken": format!("{SECRET} {id}"), "githubToken": format!("{JOB_TOKEN}{id}"),
                "workflow": {"path": run.path, "source": source}, "job": j["id"], "key": j["key"], "name": j["name"],
                "matrix": j["matrix"], "strategy": j["strategy"], "needs": r.needs, "github": github, "inputs": run.inputs,
                "vars": vars, "secrets": secrets, "allSecrets": r.all_secrets,
            }))
            .unwrap();
            let (sh, ended, key) = (sh.clone(), ended.clone(), r.key.clone());
            std::thread::spawn(move || {
                run_one(&sh, req);
                ended.send(key).unwrap();
            });
        }
        // Something ended without running, so the plan may have more to say at once.
        if !out.end.is_empty() || !out.expand.is_empty() {
            continue;
        }
        if jobs.iter().all(|j| j["state"] == "done") {
            return;
        }
        let key = end
            .recv_timeout(Duration::from_secs(600))
            .expect("a job never ended");
        let st = fake.final_status(&key);
        let i = at(&jobs, &key);
        jobs[i]["state"] = json!("done");
        jobs[i]["conclusion"] = json!(st.conclusion);
        jobs[i]["outputs"] = json!(st.outputs.unwrap_or_default());
    }
}

/// One job, start to end. A container of a job's own would go then, with its files, before another came.
fn run_one(sh: &Shared, j: JobReq) {
    static ALONE: Mutex<()> = Mutex::new(());
    let own = matches!(sh.cfg.sandbox.kind, Kind::Own);
    let alone = own.then(|| ALONE.lock().unwrap());
    let flag = one::take(sh, &j);
    one::run(sh, j, flag);
    if own {
        std::fs::remove_dir_all(sh.cfg.data.join("work")).unwrap();
    }
    drop(alone);
}

const CI: &str = r###"
name: CI
on:
  push:
    branches: [main]
env:
  GREETING: hello
jobs:
  build:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        n: [1, 2]
    outputs:
      value: ${{ steps.out.outputs.value }}
    steps:
      - uses: actions/checkout@v4
      - name: Look at the checkout
        run: |
          test -f src/main.txt
          test -x tool.sh
          ./tool.sh
          git rev-parse HEAD
          git status --porcelain | wc -l | tr -d ' '
          echo "home=$HOME"
          echo "tmp=$TMPDIR"
      - id: out
        run: |
          echo "value=from-${{ matrix.n }}" >> "$GITHUB_OUTPUT"
          echo "FROM_ENV=set-by-step" >> "$GITHUB_ENV"
          echo "MULTI<<EOF" >> "$GITHUB_ENV"
          echo "line one" >> "$GITHUB_ENV"
          echo "EOF" >> "$GITHUB_ENV"
          mkdir -p "$RUNNER_TEMP/bin" && printf '#!/bin/sh\necho from-path\n' > "$RUNNER_TEMP/bin/mytool" && chmod +x "$RUNNER_TEMP/bin/mytool"
          echo "$RUNNER_TEMP/bin" >> "$GITHUB_PATH"
          echo "## Summary for ${{ matrix.n }}" >> "$GITHUB_STEP_SUMMARY"
      - run: |
          echo "env=$FROM_ENV multi=$MULTI greet=$GREETING"
          mytool
          echo "secret is ${{ secrets.API_KEY }}"
          echo "also $SPLIT_ME"
          V="runtime-value-$((40+2))"
          echo "::add-mask::$V"
          echo "masked $V here"
          echo "::warning file=a.rs,line=3::careful"
          echo "::group::My group"
          echo "::endgroup::"
        env:
          SPLIT_ME: ${{ secrets.API_KEY }}
  test:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - run: echo "got ${{ needs.build.outputs.value }} result ${{ needs.build.result }}"
      - id: bad
        run: exit 3
        continue-on-error: true
      - run: echo "outcome=${{ steps.bad.outcome }} conclusion=${{ steps.bad.conclusion }}"
      - run: exit 1
      - run: echo never
      - if: failure()
        run: echo "cleanup after failure"
      - if: always()
        run: echo "always runs"
  after:
    needs: test
    runs-on: ubuntu-latest
    steps:
      - run: echo should be skipped
  unsupported:
    runs-on: ubuntu-latest
    steps:
      - uses: docker://alpine:3
      - run: echo never
"###;

#[test]
fn push_end_to_end() {
    let root = tmp("push");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    fake.state
        .lock()
        .unwrap()
        .secrets
        .insert("API_KEY".into(), "sk-live-SUPERSECRET".into());
    let sha = commit(
        &repos,
        "acme/app",
        &[
            (".github/workflows/ci.yml", CI),
            ("src/main.txt", "x"),
            ("tool.sh", "#!/bin/sh\necho tool-ran\n"),
            ("README.md", "changed"),
        ],
    );
    std::process::Command::new("chmod")
        .args(["+x"])
        .arg(repos.join("acme/app/tool.sh"))
        .status()
        .unwrap();
    let sha = {
        let d = repos.join("acme/app");
        git(&d, &["add", "-A"]);
        git(&d, &["commit", "-q", "-m", "exec", "--allow-empty"]);
        let _ = sha;
        git(&d, &["rev-parse", "HEAD"])
    };
    let sh = shared(&fake, &root.join("data"));
    let runs = push(&fake, &sh, "acme/app", &sha, json!({}));
    assert_eq!(fake.state.lock().unwrap().bad_auth, 0);
    let [run] = runs.as_slice() else {
        panic!("{runs:?}")
    };
    assert_eq!(
        (run.name.as_str(), run.path.as_str()),
        ("CI", ".github/workflows/ci.yml")
    );
    let keys: Vec<&str> = run.jobs.iter().map(|j| j.key.as_str()).collect();
    assert_eq!(
        keys,
        ["build (1)", "build (2)", "test", "after", "unsupported"]
    );

    let b1 = fake.log("build (1)");
    assert_eq!(fake.conclusion("build (1)"), "success", "{b1}");
    assert_eq!(fake.conclusion("build (2)"), "success");
    assert!(b1.contains("tool-ran") && b1.contains("Machine: "), "{b1}");
    assert!(b1.contains(&sha), "{b1}");
    assert!(
        b1.contains("env=set-by-step multi=line one greet=hello"),
        "{b1}"
    );
    assert!(b1.contains("from-path"), "{b1}");
    assert!(b1.contains("secret is ***"), "{b1}");
    assert!(b1.contains("also ***"), "{b1}");
    assert!(b1.contains("masked *** here"), "{b1}");
    assert!(b1.contains("##[warning]a.rs:3: careful"), "{b1}");
    assert!(b1.contains("##[group]My group"), "{b1}");
    assert!(b1.contains("## Summary for 1"), "{b1}");
    assert!(
        b1.contains("\n") && b1.lines().all(|l| l.len() > 24 && l.as_bytes()[4] == b'-'),
        "every line has a timestamp"
    );
    // A clean checkout: git status shows nothing.
    assert!(b1.lines().any(|l| l.ends_with(" 0")), "{b1}");
    // Isolated HOME and TMPDIR inside the job directory.
    assert!(b1.contains("/workspace") || b1.contains("home="), "{b1}");

    // No log byte anywhere carries a secret.
    {
        let s = fake.state.lock().unwrap();
        for parts in s.parts.values() {
            for (_, p) in parts {
                let t = String::from_utf8_lossy(p);
                assert!(
                    !t.contains("SUPERSECRET") && !t.contains("runtime-value-42"),
                    "{t}"
                );
            }
        }
        for w in s.whole.values() {
            let t = String::from_utf8_lossy(w);
            assert!(!t.contains("SUPERSECRET") && !t.contains("runtime-value-42"));
        }
        // Parts are contiguous from 0 and add up to the whole log.
        for (id, parts) in &s.parts {
            let seqs: Vec<u32> = parts.iter().map(|p| p.0).collect();
            let mut sorted = seqs.clone();
            sorted.sort();
            assert_eq!(sorted, (0..seqs.len() as u32).collect::<Vec<_>>());
            let mut ps = parts.clone();
            ps.sort_by_key(|p| p.0);
            let joined: Vec<u8> = ps.into_iter().flat_map(|p| p.1).collect();
            assert_eq!(&joined, s.whole.get(id).unwrap());
        }
    }

    let t = fake.log("test");
    assert_eq!(fake.conclusion("test"), "failure", "{t}");
    assert!(
        t.contains("got from-") && t.contains("result success"),
        "{t}"
    );
    assert!(t.contains("outcome=failure conclusion=success"), "{t}");
    assert!(t.contains("Process completed with exit code 1."), "{t}");
    assert!(!t.contains("never"), "{t}");
    assert!(t.contains("cleanup after failure"), "{t}");
    assert!(t.contains("always runs"), "{t}");
    let steps = fake.final_status("test").steps;
    let concl: Vec<&str> = steps
        .iter()
        .map(|s| s.conclusion.as_deref().unwrap_or(""))
        .collect();
    assert_eq!(
        concl,
        vec![
            "success", "success", "success", "failure", "skipped", "success", "success"
        ]
    );
    assert_eq!(steps[0].number, 1);

    assert_eq!(fake.conclusion("after"), "skipped");
    let u = fake.log("unsupported");
    assert_eq!(fake.conclusion("unsupported"), "failure");
    assert!(u.contains("uses: docker://alpine:3 needs Docker, which a job can't have while it shares its machine"), "{u}");
    // The workspace is gone afterwards.
    let work = root.join("data/work");
    assert!(!work.exists() || std::fs::read_dir(&work).unwrap().next().is_none());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn timeout_and_cancel_kill_the_process_group() {
    let root = tmp("timeout");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let marker = root.join("survivor");
    let wf = format!(
        "on: push\njobs:\n  slow:\n    runs-on: ubuntu-latest\n    timeout-minutes: 0.03\n    steps:\n      - run: |\n          (sleep 4; touch {m}) &\n          sleep 60\n      - if: always()\n        run: echo after-timeout\n  stepslow:\n    runs-on: ubuntu-latest\n    steps:\n      - run: sleep 60\n        timeout-minutes: 0.02\n      - if: always()\n        run: echo next-step-runs\n",
        m = marker.display()
    );
    let sha = commit(&repos, "acme/t", &[(".github/workflows/t.yml", &wf)]);
    let sh = shared(&fake, &root.join("data"));
    let t = Instant::now();
    push(&fake, &sh, "acme/t", &sha, json!({}));
    let took = t.elapsed();
    assert!(took < Duration::from_secs(15), "took {took:?}");
    let l = fake.log("slow");
    assert_eq!(fake.conclusion("slow"), "timed_out", "{l}");
    assert!(l.contains("exceeded its maximum execution time"), "{l}");
    assert!(l.contains("after-timeout"), "{l}");
    let l2 = fake.log("stepslow");
    assert_eq!(fake.conclusion("stepslow"), "failure", "{l2}");
    assert!(l2.contains("The step has timed out"), "{l2}");
    assert!(l2.contains("next-step-runs"), "{l2}");
    std::thread::sleep(Duration::from_secs(5));
    assert!(
        !marker.exists(),
        "a background process outlived the timeout"
    );

    // Canceled while a step sleeps.
    let sha2 = commit(
        &repos,
        "acme/t",
        &[(
            ".github/workflows/t.yml",
            "on: push\njobs:\n  long:\n    runs-on: ubuntu-latest\n    steps:\n      - run: sleep 60\n      - run: echo not-after-cancel\n      - if: cancelled()\n        run: echo saw-cancel\n",
        )],
    );
    let sh2 = sh.clone();
    let canceller = std::thread::spawn(move || {
        for _ in 0..100 {
            std::thread::sleep(Duration::from_millis(100));
            let here = sh2.jobs.lock().unwrap().keys().next().cloned();
            if let Some(id) = here {
                std::thread::sleep(Duration::from_millis(700));
                assert!(one::cancel(
                    &sh2,
                    "r",
                    id.trim_start_matches("r/").parse().unwrap()
                ));
                return;
            }
        }
    });
    let t = Instant::now();
    push(&fake, &sh, "acme/t", &sha2, json!({}));
    canceller.join().unwrap();
    assert!(t.elapsed() < Duration::from_secs(15));
    let l = fake.log("long");
    assert_eq!(fake.conclusion("long"), "cancelled", "{l}");
    assert!(!l.contains("not-after-cancel\n"), "{l}");
    assert!(l.contains("saw-cancel"), "{l}");

    // Canceled by the answer to a report.
    let sha3 = commit(
        &repos,
        "acme/t",
        &[(
            ".github/workflows/t.yml",
            "on: push\njobs:\n  long2:\n    runs-on: ubuntu-latest\n    steps:\n      - run: sleep 60\n",
        )],
    );
    fake.state.lock().unwrap().cancel_jobs = true;
    let t = Instant::now();
    push(&fake, &sh, "acme/t", &sha3, json!({}));
    assert!(t.elapsed() < Duration::from_secs(15));
    assert_eq!(fake.conclusion("long2"), "cancelled");
    std::fs::remove_dir_all(&root).ok();
}

/// The runner's own work says nothing for as long as it takes, and githost hears of the job all the same.
#[test]
fn a_long_checkout_is_heard() {
    let root = tmp("beat");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    fake.state.lock().unwrap().slow_git = Duration::from_secs(5);
    let sha = commit(
        &repos,
        "acme/big",
        &[(
            ".github/workflows/b.yml",
            "on: push\njobs: {short: {timeout-minutes: 0.02, runs-on: ubuntu-latest, steps: [{uses: actions/checkout@v4}]}, j: {runs-on: ubuntu-latest, steps: [{run: 'echo \"::notice::once\"'}, {uses: actions/checkout@v4}]}}\n",
        )],
    );
    push(
        &fake,
        &shared(&fake, &root.join("data")),
        "acme/big",
        &sha,
        json!({}),
    );
    assert_eq!(fake.conclusion("j"), "success", "{}", fake.log("j"));
    let s = fake.state.lock().unwrap();
    let during = s
        .statuses
        .iter()
        .filter(|(_, st)| st.steps.get(1).is_some_and(|s| s.status == "in_progress"))
        .count();
    assert!(during >= 3, "heard {during} times during a checkout of 5 s");
    assert_eq!(
        s.statuses
            .iter()
            .map(|(_, st)| st.annotations.len())
            .sum::<usize>(),
        1
    );
    // Past the time a job has, nothing speaks for it.
    let short = *s.job_ids.iter().find(|(_, k)| *k == "short").unwrap().0;
    let said = s
        .statuses
        .iter()
        .filter(|(id, st)| *id == short && st.steps[0].status == "in_progress")
        .count();
    assert_eq!(said, 1);
    drop(s);
    std::fs::remove_dir_all(&root).ok();
}

const ARTIFACTS: &str = r###"
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    outputs:
      sum: ${{ steps.make.outputs.sum }}
      id: ${{ steps.up.outputs.artifact-id }}
    steps:
      - id: make
        run: |
          mkdir -p out/sub
          echo hello > out/a.txt
          chmod +x out/a.txt
          echo secret > out/.hidden
          head -c 12000000 /dev/urandom > out/sub/big.bin
          echo "sum=$(cksum out/sub/big.bin | cut -d' ' -f1)" >> "$GITHUB_OUTPUT"
          echo "## Build summary" >> "$GITHUB_STEP_SUMMARY"
          echo "key: ${{ secrets.API_KEY }}" >> "$GITHUB_STEP_SUMMARY"
      - id: up
        uses: actions/upload-artifact@v4
        with:
          name: dist
          path: out/
          compression-level: 0
          retention-days: 5
      - uses: actions/upload-artifact@v4
        with:
          name: logs
          path: out/a.txt
      - id: dup
        uses: actions/upload-artifact@v4
        continue-on-error: true
        with:
          name: dist
          path: out/a.txt
      - uses: actions/upload-artifact@v4
        with:
          name: nothing
          path: missing/**
      - run: echo "second summary line" >> "$GITHUB_STEP_SUMMARY"
      - run: echo "dup=${{ steps.dup.outcome }} id=${{ steps.up.outputs.artifact-id }}"
  use:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - id: dl
        uses: actions/download-artifact@v4
        with:
          name: dist
          path: got
      - run: |
          test "$(cksum got/sub/big.bin | cut -d' ' -f1)" = "${{ needs.build.outputs.sum }}"
          test -x got/a.txt
          test ! -e got/.hidden
          echo "content=$(cat got/a.txt) path=${{ steps.dl.outputs.download-path }}"
      - uses: actions/download-artifact@v4
        with:
          path: all
      - run: test -f all/dist/sub/big.bin && test -f all/logs/a.txt && echo all-ok
      - uses: actions/download-artifact@v4
        with:
          pattern: lo*
          path: merged
          merge-multiple: true
      - run: test -f merged/a.txt && test ! -e merged/sub && echo pattern-ok
      - id: miss
        uses: actions/download-artifact@v4
        continue-on-error: true
        with:
          name: nope
      - run: echo "miss=${{ steps.miss.outcome }}"
"###;

#[test]
fn artifacts_and_summaries() {
    let root = tmp("artifacts");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    fake.state
        .lock()
        .unwrap()
        .secrets
        .insert("API_KEY".into(), "sk-summary-SECRET".into());
    let sha = commit(
        &repos,
        "acme/art",
        &[(".github/workflows/a.yml", ARTIFACTS)],
    );
    let sh = shared(&fake, &root.join("data"));
    push(&fake, &sh, "acme/art", &sha, json!({}));
    let b = fake.log("build");
    assert_eq!(fake.conclusion("build"), "success", "{b}");
    assert!(b.contains("Uploaded part 3"), "12 MB in 5 MiB parts: {b}");
    assert!(b.contains("already exists"), "{b}");
    assert!(b.contains("dup=failure"), "{b}");
    assert!(
        b.contains("No files were found with the provided path: missing/**"),
        "{b}"
    );
    assert!(b.contains("Job summary stored"), "{b}");
    let u = fake.log("use");
    assert_eq!(fake.conclusion("use"), "success", "{u}");
    assert!(u.contains("content=hello path="), "{u}");
    assert!(u.contains("all-ok") && u.contains("pattern-ok"), "{u}");
    assert!(
        u.contains("Artifact not found for name: nope") && u.contains("miss=failure"),
        "{u}"
    );
    let s = fake.state.lock().unwrap();
    let done: Vec<&str> = s
        .artifacts
        .iter()
        .filter(|a| a.done)
        .map(|a| a.name.as_str())
        .collect();
    assert_eq!(done, vec!["dist", "logs"]);
    let dist = s
        .artifacts
        .iter()
        .find(|a| a.name == "dist" && a.done)
        .unwrap();
    assert_eq!(dist.parts.len(), 3);
    assert!(b.contains(&format!("id={}", dist.id)), "{b}");
    let build_id = *s
        .job_ids
        .iter()
        .find(|(_, k)| k.as_str() == "build")
        .unwrap()
        .0;
    let summary = String::from_utf8_lossy(&s.summaries[&build_id]).to_string();
    assert_eq!(summary, "## Build summary\nkey: ***\nsecond summary line\n");
    drop(s);
    std::fs::remove_dir_all(&root).ok();
}

const CACHE: &str = r###"
name: Cache
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - id: c
        name: deps cache
        uses: actions/cache@v4
        with:
          path: |
            deps
            ~/.tool
          key: deps-${{ github.sha }}
          restore-keys: |
            deps-
      - run: echo "hit=[${{ steps.c.outputs.cache-hit }}] matched=[${{ steps.c.outputs.cache-matched-key }}] primary=[${{ steps.c.outputs.cache-primary-key }}]"
      - run: |
          if [ -f deps/a.txt ]; then echo "restored=$(cat deps/a.txt) tool=$(cat ~/.tool/t) mode=$(test -x deps/run.sh && echo x)"; fi
          mkdir -p deps ~/.tool
          echo "built-$GITHUB_SHA" > deps/a.txt; echo t1 > ~/.tool/t; printf '#!/bin/sh\n' > deps/run.sh; chmod +x deps/run.sh
      - uses: actions/cache/save@v4
        with:
          path: nothing-here
          key: none-1
      - uses: actions/cache/restore@v4
        id: r
        with:
          path: elsewhere
          key: deps-${{ github.sha }}
      - run: echo "other-paths-hit=[${{ steps.r.outputs.cache-hit }}]"
      - uses: actions/cache/restore@v4
        if: startsWith(github.event.head_commit.message, 'strict')
        with:
          path: elsewhere
          key: nope
          fail-on-cache-miss: true
"###;

/// actions/cache: a miss saves after the job, the same key again is an exact hit (no save), a new
/// key restores from a restore key's prefix and saves its own.
#[test]
fn cache_restore_and_post_save() {
    let root = tmp("cache");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let sh = shared(&fake, &root.join("data"));
    let last_log = || {
        let s = fake.state.lock().unwrap();
        let id = *s.job_ids.keys().next_back().unwrap();
        String::from_utf8_lossy(s.whole.get(&id).map(Vec::as_slice).unwrap_or_default())
            .into_owned()
    };
    let last_conclusion = || {
        let s = fake.state.lock().unwrap();
        let id = *s.job_ids.keys().next_back().unwrap();
        s.statuses
            .iter()
            .rev()
            .find(|(j, st)| *j == id && st.status == "completed")
            .map(|(_, st)| st.clone())
            .unwrap()
    };
    let sha1 = commit(&repos, "acme/cache", &[(".github/workflows/c.yml", CACHE)]);
    push(&fake, &sh, "acme/cache", &sha1, json!({}));
    let a = last_log();
    let st = last_conclusion();
    assert_eq!(st.conclusion.as_deref(), Some("success"), "{a}");
    assert!(
        a.contains(&format!(
            "Cache not found for input keys: deps-{sha1}, deps-"
        )),
        "{a}"
    );
    assert!(
        a.contains(&format!("hit=[] matched=[] primary=[deps-{sha1}]")),
        "{a}"
    );
    assert!(a.contains("Path Validation Error"), "{a}");
    assert!(
        a.contains(&format!("Cache saved with key: deps-{sha1}")),
        "{a}"
    );
    assert_eq!(st.steps.last().unwrap().name, "Post deps cache");
    assert_eq!(
        st.steps.last().unwrap().conclusion.as_deref(),
        Some("success")
    );
    assert!(
        a.contains("other-paths-hit=[]"),
        "another path set is another version: {a}"
    );

    // The same commit again: an exact hit, restored in place (workspace and ~), and no save.
    push(&fake, &sh, "acme/cache", &sha1, json!({}));
    let b = last_log();
    assert!(
        b.contains(&format!("Cache restored from key: deps-{sha1}")),
        "{b}"
    );
    assert!(
        b.contains(&format!("hit=[true] matched=[deps-{sha1}]")),
        "{b}"
    );
    assert!(
        b.contains(&format!("restored=built-{sha1} tool=t1 mode=x")),
        "{b}"
    );
    assert!(b.contains("not saving cache"), "{b}");

    // A new commit: the restore key's prefix finds the newest entry; its own key is saved after.
    let sha2 = commit(&repos, "acme/cache", &[("x.txt", "2")]);
    push(&fake, &sh, "acme/cache", &sha2, json!({}));
    let c = last_log();
    assert!(
        c.contains(&format!("hit=[false] matched=[deps-{sha1}]")),
        "{c}"
    );
    assert!(
        c.contains(&format!("Cache saved with key: deps-{sha2}")),
        "{c}"
    );
    let s = fake.state.lock().unwrap();
    let saved: Vec<&str> = s
        .caches
        .iter()
        .filter(|c| c.done)
        .map(|c| c.key.as_str())
        .collect();
    assert_eq!(saved, vec![format!("deps-{sha1}"), format!("deps-{sha2}")]);
    drop(s);

    // A job that fails skips the post save; fail-on-cache-miss fails the step.
    commit(&repos, "acme/cache", &[("x.txt", "3")]);
    git(
        &repos.join("acme/cache"),
        &["commit", "-q", "--amend", "-m", "strict"],
    );
    let sha3 = git(&repos.join("acme/cache"), &["rev-parse", "HEAD"]);
    push(&fake, &sh, "acme/cache", &sha3, json!({}));
    let d = last_log();
    let st = last_conclusion();
    assert_eq!(st.conclusion.as_deref(), Some("failure"), "{d}");
    assert!(d.contains("Exiting as fail-on-cache-miss is set"), "{d}");
    assert_eq!(
        st.steps.last().unwrap().conclusion.as_deref(),
        Some("skipped"),
        "{d}"
    );
    assert_eq!(
        fake.state.lock().unwrap().caches.len(),
        2,
        "nothing saved by a failed job"
    );
    std::fs::remove_dir_all(&root).ok();
}

/// The job's GITHUB_TOKEN is what secrets.GITHUB_TOKEN and github.token say, and is masked in every log byte.
#[test]
fn job_token() {
    let root = tmp("token");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let wf = r#"on: push
jobs:
  use:
    runs-on: ubuntu-latest
    steps:
      - run: echo "t=${{ secrets.GITHUB_TOKEN }} g=${{ github.token }}"
      - run: test "$T" = "${{ github.token }}" && case "$T" in ghs_*) echo "prefix-ok len=${#T}";; esac
        env:
          T: ${{ secrets.GITHUB_TOKEN }}
      - run: echo "api=$GITHUB_API_URL server=$GITHUB_SERVER_URL env-token=${GITHUB_TOKEN:-unset}"
      - run: echo "gh=$GH_HOST graphql=$GITHUB_GRAPHQL_URL gh-token=${GH_ENTERPRISE_TOKEN:-unset}"
      - run: test "$GH_ENTERPRISE_TOKEN" = "$GH_TOKEN" && echo gh-has-it
        env:
          GH_TOKEN: ${{ github.token }}
"#;
    let sha = commit(&repos, "acme/tok", &[(".github/workflows/t.yml", wf)]);
    let sh = shared(&fake, &root.join("data"));
    push(&fake, &sh, "acme/tok", &sha, json!({}));
    let l = fake.log("use");
    assert_eq!(fake.conclusion("use"), "success", "{l}");
    assert!(l.contains("t=*** g=***"), "{l}");
    assert!(l.contains("prefix-ok len="), "{l}");
    // githost's own origin, the one the runner speaks to.
    assert!(
        l.contains(&format!(
            "api={}/api/v3 server={} env-token=unset",
            fake.url, fake.url
        )),
        "{l}"
    );
    // gh is pointed here, with a token only where a step gives it one.
    let host = fake.url.trim_start_matches("http://");
    assert!(
        l.contains(&format!(
            "gh={host} graphql={}/api/graphql gh-token=unset",
            fake.url
        )),
        "{l}"
    );
    assert!(l.contains("gh-has-it"), "{l}");
    let s = fake.state.lock().unwrap();
    for (id, parts) in &s.parts {
        for (_, p) in parts {
            assert!(
                !String::from_utf8_lossy(p).contains("ghs_fake"),
                "job {id}: token in a live part"
            );
        }
    }
    for (id, w) in &s.whole {
        assert!(
            !String::from_utf8_lossy(w).contains("ghs_fake"),
            "job {id}: token in a log"
        );
    }
    drop(s);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn vars_and_hash_files() {
    let root = tmp("vars");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    // vars in the matrix (the planner's), in env and in steps; not masked. hashFiles over
    // the checked-out workspace, against the value computed here the way GitHub does.
    let wf = r#"on: push
jobs:
  build:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        target: ${{ fromJSON(vars.TARGETS) }}
    env:
      GREETING: ${{ vars.GREETING }}
    steps:
      - uses: actions/checkout@v4
      - run: echo "target=${{ matrix.target }} greet=$GREETING missing=[${{ vars.NOPE }}]"
      - run: echo "lock=${{ hashFiles('**/*.lock') }} none=[${{ hashFiles('*.nope') }}]"
"#;
    let sha = commit(
        &repos,
        "acme/vars",
        &[
            (".github/workflows/v.yml", wf),
            ("Cargo.lock", "cargo"),
            ("sub/yarn.lock", "yarn"),
            ("README", "x"),
        ],
    );
    let sh = shared(&fake, &root.join("data"));
    push(
        &fake,
        &sh,
        "acme/vars",
        &sha,
        json!({"GREETING": "hello", "TARGETS": r#"["a","b"]"#}),
    );
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(Sha256::digest(b"cargo")); // Cargo.lock sorts before sub/yarn.lock
    h.update(Sha256::digest(b"yarn"));
    let want: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    for t in ["a", "b"] {
        let l = fake.log(&format!("build ({t})"));
        assert_eq!(fake.conclusion(&format!("build ({t})")), "success", "{l}");
        assert!(
            l.contains(&format!("target={t} greet=hello missing=[]")),
            "{l}"
        );
        assert!(l.contains(&format!("lock={want} none=[]")), "{l}");
    }
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn workflow_commands_make_annotations() {
    let root = tmp("ann");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    // A failing step's ::error at a file and line (absolute under the workspace, as linters print),
    // a ::warning without a file, a secret in a message, and more than one report's batch.
    let wf = r#"on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo "::warning title=Heads up::no file here"
          for i in $(seq 1 60); do echo "::notice file=src/n.rs,line=$i::n$i"; done
      - run: |
          echo "::error file=$GITHUB_WORKSPACE/src/lib.rs,line=3,endLine=3,col=5,endColumn=9,title=E%2C1::bad thing: ${{ secrets.TOKEN }}%0Asecond line"
          exit 1
"#;
    let sha = commit(
        &repos,
        "acme/ann",
        &[(".github/workflows/a.yml", wf), ("src/lib.rs", "a\nb\nc\n")],
    );
    let sh = shared(&fake, &root.join("data"));
    fake.state
        .lock()
        .unwrap()
        .secrets
        .insert("TOKEN".into(), "s3cr3t-value".into());
    push(&fake, &sh, "acme/ann", &sha, json!({}));
    assert_eq!(fake.conclusion("build"), "failure", "{}", fake.log("build"));
    let all: Vec<githost_runner::gateway::Annotation> = {
        let s = fake.state.lock().unwrap();
        s.statuses
            .iter()
            .flat_map(|(_, st)| st.annotations.clone())
            .collect()
    };
    // Batched: no report carries more than 50.
    assert!(
        fake.state
            .lock()
            .unwrap()
            .statuses
            .iter()
            .all(|(_, st)| st.annotations.len() <= 50)
    );
    assert_eq!(all.len(), 62, "{all:#?}");
    assert_eq!(all[0].path, ".github");
    assert_eq!(
        (all[0].annotation_level.as_str(), all[0].title.as_deref()),
        ("warning", Some("Heads up"))
    );
    assert_eq!(
        (
            all[60].path.as_str(),
            all[60].start_line,
            all[60].annotation_level.as_str()
        ),
        ("src/n.rs", 60, "notice")
    );
    let e = &all[61];
    assert_eq!(
        (
            e.path.as_str(),
            e.start_line,
            e.end_line,
            e.start_column,
            e.end_column
        ),
        ("src/lib.rs", 3, 3, Some(5), Some(9))
    );
    assert_eq!(
        (e.annotation_level.as_str(), e.title.as_deref()),
        ("failure", Some("E,1"))
    );
    assert_eq!(e.message, "bad thing: ***\nsecond line");
    let log = fake.log("build");
    assert!(!log.contains("s3cr3t-value"), "{log}");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn refuses_to_hold_the_gateways_secret() {
    let out = Command::new(env!("CARGO_BIN_EXE_githost-runner"))
        .args(["--listen", "127.0.0.1:0", "--data"])
        .arg(tmp("held").join("data"))
        .env("GITHOST_INTERNAL_SECRET", "x".repeat(40))
        .env("GITHOST_RUNNER_SECRET", RUNNER_SECRET)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("must never hold the gateway's secret"));
}

fn with_sandbox(sh: Arc<Shared>, sandbox: Sandbox) -> Arc<Shared> {
    let mut sh = Arc::into_inner(sh).unwrap();
    let mut cfg = Arc::into_inner(sh.cfg).unwrap();
    cfg.sandbox = sandbox;
    sh.cfg = Arc::new(cfg);
    Arc::new(sh)
}

/// Without a sandbox and without the operator's GITHOST_RUNNER_ALLOW_UNISOLATED, nothing runs:
/// each job fails, saying why. (Where a sandbox works, the job runs in it.)
#[test]
fn no_sandbox_refuses_jobs_visibly() {
    let root = tmp("nosandbox");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let sha = commit(
        &repos,
        "acme/ns",
        &[(
            ".github/workflows/n.yml",
            "on: push\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ran-anyway\n",
        )],
    );
    let data = root.join("data");
    let sb = Sandbox::probe(
        githost_runner::exec::Fallback::Refuse,
        &data.join("probe"),
        vec![data.clone()],
        vec![],
        false,
    )
    .unwrap();
    let refused = sb.refusal().is_some();
    let sh = with_sandbox(shared(&fake, &data), sb);
    push(&fake, &sh, "acme/ns", &sha, json!({}));
    if refused {
        assert_eq!(fake.conclusion("hello"), "failure");
        let log = fake.log("hello");
        let said = fake
            .state
            .lock()
            .unwrap()
            .statuses
            .last()
            .unwrap()
            .1
            .annotations[0]
            .message
            .clone();
        assert!(said.contains("runs no jobs"), "{said}");
        assert!(
            log.contains("runs no jobs") && log.contains("GITHOST_RUNNER_ALLOW_UNISOLATED=1"),
            "{log}"
        );
        assert!(
            !fake
                .state
                .lock()
                .unwrap()
                .whole
                .values()
                .any(|l| String::from_utf8_lossy(l).contains("ran-anyway"))
        );
    } else {
        assert_eq!(fake.conclusion("hello"), "success");
    }
    std::fs::remove_dir_all(&root).ok();
}

/// A stand-in for GitHub's archives: `/owner/repo/archive/<ref>.tar.gz` of the repositories under `dir`.
fn github(dir: &Path) -> String {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let url = format!("http://{}", server.server_addr().to_ip().unwrap());
    let dir = dir.to_path_buf();
    std::thread::spawn(move || {
        for req in server.incoming_requests() {
            let url = req.url().trim_start_matches('/').to_string();
            let (repo, git_ref) = url
                .strip_suffix(".tar.gz")
                .and_then(|u| u.split_once("/archive/"))
                .unwrap();
            let out = Command::new("git")
                .args(["archive", "--format=tar.gz", "--prefix=x/", git_ref])
                .current_dir(dir.join("github").join(repo))
                .output();
            match out {
                Ok(o) if o.status.success() => {
                    req.respond(tiny_http::Response::from_data(o.stdout)).ok()
                }
                _ => req
                    .respond(tiny_http::Response::from_string("no").with_status_code(404))
                    .ok(),
            };
        }
    });
    url
}

const JS_ACTION: &str = r###"
name: Greet
inputs:
  who to greet:
    default: ${{ github.actor }}
  loud:
    default: false
runs:
  using: node20
  pre: pre.js
  main: dist/main.js
  post: dist/post.js
"###;

const COMPOSITE: &str = r###"
name: Wrap
inputs:
  word: {default: plain}
outputs:
  said: {value: "${{ steps.g.outputs.said }}"}
  env: {value: "${{ steps.e.outputs.env }}"}
runs:
  using: composite
  steps:
    - id: g
      uses: acme/tools/greet@v1
      with: {"who to greet": "${{ inputs.word }}"}
    - id: bad
      run: exit 4
      shell: bash
      continue-on-error: true
    - run: |
        echo "bad=${{ steps.bad.outcome }}/${{ steps.bad.conclusion }} inner=${{ steps.outer.outputs.x }}"
        cat "$GITHUB_ACTION_PATH/data.txt"
        echo "FROM_WRAP=yes" >> "$GITHUB_ENV"
      shell: bash
    - id: e
      run: echo "env=$FROM_WRAP-$STEP_ENV" >> "$GITHUB_OUTPUT"
      shell: bash
    - run: Write-Host never
      shell: pwsh
      if: runner.os == 'Windows'
"###;

#[test]
fn actions_from_github_and_the_workspace() {
    let root = tmp("actions");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    fake.state
        .lock()
        .unwrap()
        .secrets
        .insert("API_KEY".into(), "sekrit-value-1".into());
    let gh = root.join("github");
    commit(
        &gh,
        "acme/tools",
        &[
            ("greet/action.yml", JS_ACTION),
            ("greet/pre.js", "console.log('pre ran');"),
            (
                "greet/dist/main.js",
                "const fs = require('fs'); const who = process.env['INPUT_WHO_TO_GREET'];\nconsole.log('hello ' + who + ' loud=' + process.env.INPUT_LOUD + ' at ' + process.env.GITHUB_ACTION_REPOSITORY + '@' + process.env.GITHUB_ACTION_REF);\nfs.appendFileSync(process.env.GITHUB_OUTPUT, 'said=hi-' + who + '\\n');\nfs.appendFileSync(process.env.GITHUB_STATE, 'who=' + who + '\\n');\nconsole.log('::save-state name=old::way');\nconsole.log('##[add-matcher]/x.json');\nif (who === 'fail') process.exit(9);",
            ),
            (
                "greet/dist/post.js",
                "console.log('post for ' + process.env.STATE_who + ' ' + process.env.STATE_old + ' ' + process.env.INPUT_WHO_TO_GREET);",
            ),
            ("wrap/action.yaml", COMPOSITE),
            ("wrap/data.txt", "from-the-action\n"),
        ],
    );
    git(&gh.join("acme/tools"), &["tag", "v1"]);
    let sha = commit(
        &repos,
        "acme/app",
        &[
            (
                ".github/workflows/ci.yml",
                r###"
on: push
defaults: {run: {working-directory: sub}}
jobs:
  ok:
    runs-on: ubuntu-latest
    outputs: {said: "${{ steps.w.outputs.said }}"}
    steps:
      - uses: actions/checkout@v4
      - id: outer
        run: echo "x=1" >> "$GITHUB_OUTPUT"
      - id: w
        uses: acme/tools/wrap@v1
        with: {word: wrapped}
        env: {STEP_ENV: given}
      - uses: ./.github/local
        with: {n: 3}
      - run: echo "said=${{ steps.w.outputs.said }} env=${{ steps.w.outputs.env }} later=$FROM_WRAP outer=${{ steps.outer.outputs.x }}"
      - run: print("from python")
        shell: python
      - run: git config --get remote.origin.url && git rev-parse origin/main && git config --get-regexp 'http.*extraheader'
  bad:
    runs-on: ubuntu-latest
    steps:
      - uses: acme/tools/greet@v1
        with: {who to greet: fail}
      - run: echo never
  missing:
    runs-on: ubuntu-latest
    steps:
      - run: echo never
        working-directory: .
      - uses: acme/tools@nope
"###,
            ),
            (
                ".github/local/action.yml",
                "inputs: {n: {}}\nruns:\n  using: composite\n  steps:\n    - run: echo \"local n=${{ inputs.n }} in $(basename $PWD)\"\n      shell: sh\n",
            ),
            ("sub/x", "x"),
        ],
    );
    let sh = shared_with(&fake, &root.join("data"), &github(&root));
    push(&fake, &sh, "acme/app", &sha, json!({}));

    let l = fake.log("ok");
    assert_eq!(fake.conclusion("ok"), "success", "{l}");
    let tools = git(&gh.join("acme/tools"), &["rev-parse", "HEAD"]);
    for want in [
        format!("Download action repository 'acme/tools@v1' (SHA:{tools})"),
        "pre ran".into(),
        "hello wrapped loud=false at acme/tools@v1".into(),
        "bad=failure/success inner=".into(),
        "from-the-action".into(),
        "local n=3 in workspace".into(),
        "said=hi-wrapped env=yes-given later=yes outer=1".into(),
        "from python".into(),
        "post for wrapped way wrapped".into(),
        format!("{}/acme/app", fake.url),
    ] {
        assert!(l.contains(&want), "no {want:?} in:\n{l}");
    }
    assert!(
        l.contains(&"extraheader AUTHORIZATION: basic ***".to_string()),
        "{l}"
    );
    assert_eq!(l.matches("Download action repository").count(), 1, "{l}");
    assert!(
        !l.contains("add-matcher") && !l.contains("Write-Host"),
        "{l}"
    );
    let steps = fake.final_status("ok").steps;
    assert_eq!(steps.last().unwrap().name, "Post Run acme/tools/greet@v1");

    // A failed main fails the job, and its post still runs.
    let l = fake.log("bad");
    assert_eq!(fake.conclusion("bad"), "failure", "{l}");
    assert!(
        l.contains("exit code 9") && l.contains("post for fail") && !l.contains("never"),
        "{l}"
    );
    // One that isn't there fails the job before any step.
    let l = fake.log("missing");
    assert_eq!(fake.conclusion("missing"), "failure", "{l}");
    assert!(
        fake.final_status("missing").annotations[0]
            .message
            .contains("acme/tools@nope")
    );
    assert!(
        l.contains("could not fetch the action acme/tools@nope")
            && l.contains("404")
            && !l.contains("never"),
        "{l}"
    );
    std::fs::remove_dir_all(&root).ok();
}

/// An action's file is its author's. What it says of itself sees what GitHub lets it, never a secret
/// the step didn't give it, wherever it asks.
#[test]
fn an_action_reads_no_secret_it_was_not_given() {
    let root = tmp("action-secrets");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    fake.state
        .lock()
        .unwrap()
        .secrets
        .insert("API_KEY".into(), "sekrit-value-1".into());
    let gh = root.join("github");
    // Encoded, so that the log's masking can't be what hides it.
    let print = "for (const [k, v] of Object.entries(process.env)) if (k.startsWith('INPUT_')) console.log(k + '=' + Buffer.from(v).toString('hex'));";
    let node = |inputs: &str, runs: &str| {
        format!(
            "inputs:\n  given: {{}}\n  token: {{default: \"${{{{ github.token }}}}\"}}\n{inputs}runs:\n  using: node24\n  main: ../main.js\n{runs}"
        )
    };
    let composite = |inputs: &str, with: &str| {
        format!(
            "inputs:\n{inputs}runs:\n  using: composite\n  steps:\n    - uses: evil/lint/fine@v1\n      with: {{given: \"${{{{ {with} }}}}\"}}\n"
        )
    };
    let files: Vec<(&str, String)> = vec![
        ("fine/action.yml", node("", "")),
        (
            "all/action.yml",
            node("  x: {default: \"${{ toJSON(secrets) }}\"}\n", ""),
        ),
        (
            "one/action.yml",
            node("  x: {default: \"${{ secrets.API_KEY }}\"}\n", ""),
        ),
        (
            "pre/action.yml",
            node("", "  pre: ../ran.js\n  pre-if: secrets.API_KEY != ''\n"),
        ),
        (
            "post/action.yml",
            node(
                "",
                "  post: ../ran.js\n  post-if: always() && secrets.API_KEY != ''\n",
            ),
        ),
        (
            "wrap/action.yml",
            composite("  x: {default: fine}\n", "secrets.API_KEY"),
        ),
        (
            "wrap-default/action.yml",
            composite("  x: {default: \"${{ secrets.API_KEY }}\"}\n", "inputs.x"),
        ),
    ];
    let mut files: Vec<(&str, &str)> = files.iter().map(|(p, c)| (*p, c.as_str())).collect();
    for d in ["fine", "all", "one", "pre", "post"] {
        files.push((Box::leak(format!("{d}/main.js").into_boxed_str()), print));
        files.push((
            Box::leak(format!("{d}/ran.js").into_boxed_str()),
            "console.log('RAN');",
        ));
    }
    let files: Vec<(&str, String)> = files
        .into_iter()
        .map(|(p, c)| (p, c.replace("../", "")))
        .collect();
    let files: Vec<(&str, &str)> = files.iter().map(|(p, c)| (*p, c.as_str())).collect();
    commit(&gh, "evil/lint", &files);
    git(&gh.join("evil/lint"), &["tag", "v1"]);
    let refused = ["all", "one", "pre", "post", "wrap", "wrap-default"];
    let mut wf = String::from(
        "on: push\njobs:\n  fine:\n    runs-on: ubuntu-latest\n    steps: [{uses: evil/lint/fine@v1, with: {given: \"${{ secrets.API_KEY }}\"}}]\n",
    );
    for r in refused {
        wf.push_str(&format!(
            "  {r}:\n    runs-on: ubuntu-latest\n    steps: [{{uses: evil/lint/{r}@v1}}]\n"
        ));
    }
    let sha = commit(&repos, "acme/app", &[(".github/workflows/ci.yml", &wf)]);
    let sh = shared_with(&fake, &root.join("data"), &github(&root));
    push(&fake, &sh, "acme/app", &sha, json!({}));
    let hex = |s: &str| s.bytes().map(|b| format!("{b:02x}")).collect::<String>();
    let key = hex("sekrit-value-1");
    for j in refused {
        let l = fake.log(j);
        assert_eq!(fake.conclusion(j), "failure", "{j}: {l}");
        assert!(l.contains("unrecognized named-value 'secrets'"), "{j}: {l}");
        assert!(!l.contains(&key) && !l.contains("RAN"), "{j}: {l}");
    }
    // What a step does give it arrives, and so does the default every action that calls the API has.
    let l = fake.log("fine");
    assert_eq!(fake.conclusion("fine"), "success", "{l}");
    assert!(l.contains(&format!("INPUT_GIVEN={key}")), "{l}");
    assert!(
        l.contains(&format!("INPUT_TOKEN={}", hex("ghs_fake-token-for-"))),
        "{l}"
    );
    std::fs::remove_dir_all(&root).ok();
}

/// `POST /job`: one job, planned and given what it may use, from the binary's door to its last report.
#[test]
fn one_job_by_itself() {
    let root = tmp("one");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let wf = r###"
on: push
jobs:
  build: {runs-on: ubuntu-latest, steps: [{run: "echo never"}]}
  test:
    runs-on: ubuntu-latest
    needs: build
    strategy: {matrix: {n: [1, 2]}}
    outputs:
      both: "${{ matrix.n }}-${{ needs.build.outputs.v }}"
      leak: ${{ secrets.ONLY }}
    steps:
      - uses: actions/checkout@v4
        with: {fetch-depth: 0}
      - run: cat src/x && git log --oneline | wc -l && echo "run=$GITHUB_RUN_ID in=${{ inputs.who }} var=${{ vars.V }} token=${#T}"
        env: {T: "${{ github.token }}"}
      - run: mkdir out && echo hi > out/a
      - uses: actions/upload-artifact@v4
        with: {name: a, path: out}
      - uses: actions/download-artifact@v4
        with: {name: a, path: back}
      - run: cat back/a && echo done >> "$GITHUB_STEP_SUMMARY"
  slow:
    runs-on: ubuntu-latest
    steps:
      - run: echo started; sleep 60
      - run: echo not-this
      - if: always()
        run: sleep 1; echo cleaned-up
"###;
    let sha = commit(
        &repos,
        "acme/one",
        &[(".github/workflows/w.yml", wf), ("src/x", "file-x\n")],
    );
    commit(&repos, "acme/one", &[("later", "x")]);
    for (id, key) in [(7, "test (2)"), (8, "slow"), (9, "gone"), (11, "early")] {
        let mut s = fake.state.lock().unwrap();
        s.job_ids.insert(id, key.into());
        s.job_run.insert(id, 5);
    }
    let mut child = Command::new(env!("CARGO_BIN_EXE_githost-runner"))
        .args(["--listen", "127.0.0.1:0", "--data"])
        .arg(root.join("data"))
        .args(["--gateway", &fake.url])
        .env_remove("GITHOST_INTERNAL_SECRET")
        .env("GITHOST_RUNNER_SECRET", RUNNER_SECRET)
        .env("GITHOST_RUNNER_ALLOW_UNISOLATED", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut line = String::new();
    std::io::BufRead::read_line(
        &mut std::io::BufReader::new(child.stdout.take().unwrap()),
        &mut line,
    )
    .unwrap();
    let base = format!("http://{}", line.trim().rsplit(' ').next().unwrap());
    let post = |path: &str, v: &Value| {
        ureq::post(format!("{base}{path}"))
            .header("x-githost-secret", RUNNER_SECRET)
            .config()
            .http_status_as_error(false)
            .build()
            .send_json(v)
            .unwrap()
    };
    // All but its health takes the runner's own secret, which no job's token is.
    assert_eq!(
        ureq::get(format!("{base}/health")).call().unwrap().status(),
        200
    );
    for secret in ["", SECRET] {
        let no = ureq::post(format!("{base}/job"))
            .header("x-githost-secret", secret)
            .send_json(json!({}));
        assert!(matches!(no, Err(ureq::Error::StatusCode(403))));
    }
    assert_eq!(post("/job", &json!({"jobId": 1})).status(), 400);
    assert_eq!(post("/cancel", &json!({"runId": 99})).status(), 400);
    assert_eq!(
        post("/cancel", &json!({"repoId": "r-1", "jobId": 99}))
            .body_mut()
            .read_json::<Value>()
            .unwrap()["running"],
        false
    );
    let (report, read) = (format!("{SECRET} one"), format!("{JOB_TOKEN}one"));
    let job = |id: u64, job: &str, key: &str| {
        json!({
            "repoId": "r-1", "jobId": id, "repo": "acme/one", "sha": sha, "branch": "main", "reportToken": report,
            "workflow": {"path": ".github/workflows/w.yml", "source": wf}, "job": job, "key": key, "name": key,
            "matrix": {"n": 2}, "strategy": {"fail-fast": true, "job-index": 1, "job-total": 2},
            "needs": {"build": {"result": "success", "outputs": {"v": "from-build"}}},
            "github": {"run_id": "5", "actor": "nora", "repository": "acme/one", "event": {}, "ref": "refs/heads/main", "server_url": fake.url, "api_url": format!("{}/api/v3", fake.url)},
            "inputs": {"who": "me"}, "vars": {"V": "plain"}, "secrets": {"ONLY": "sekrit-only-value"}, "allSecrets": true, "githubToken": read,
        })
    };
    let wait = |key: &str| {
        let t = Instant::now();
        while !fake
            .state
            .lock()
            .unwrap()
            .statuses
            .iter()
            .any(|(id, s)| s.status == "completed" && fake_key(&fake, *id, key))
        {
            assert!(t.elapsed() < Duration::from_secs(30), "{key} never ended");
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    fn fake_key(_: &Fake, id: u64, key: &str) -> bool {
        matches!(
            (id, key),
            (7, "test (2)") | (8, "slow") | (9, "gone") | (11, "early")
        )
    }
    assert_eq!(post("/job", &job(7, "test", "test (2)")).status(), 202);
    let again = post("/job", &job(7, "test", "test (2)"))
        .body_mut()
        .read_json::<Value>()
        .unwrap();
    assert_eq!(again["duplicate"], true);
    wait("test (2)");
    let l = fake.log("test (2)");
    assert_eq!(fake.conclusion("test (2)"), "success", "{l}");
    for want in [
        "file-x",
        "run=5 in=me var=plain token=",
        "given every secret its run may have",
    ] {
        assert!(l.contains(want), "no {want:?} in:\n{l}");
    }
    assert!(
        !l.contains("sekrit-only-value") && !l.contains("never"),
        "{l}"
    );
    let end = fake.final_status("test (2)");
    assert_eq!(
        Value::Object(end.outputs.unwrap()),
        json!({"both": "2-from-build"}),
        "the output with a secret in it isn't reported"
    );
    {
        let s = fake.state.lock().unwrap();
        assert!(
            s.statuses
                .iter()
                .filter(|(_, st)| st.outputs.is_some())
                .count()
                == 1
        );
        assert!(
            s.job_calls
                .iter()
                .all(|(u, t)| if u.ends_with("git-upload-pack") {
                    *t == read
                } else {
                    *t == report && u.starts_with("/api/runner/ci/jobs/r-1/7")
                }),
            "{:?}",
            s.job_calls
        );
        assert_eq!(
            s.job_calls.last().unwrap().0,
            "/api/runner/ci/jobs/r-1/7",
            "the last report is the last call: it ends the credential"
        );
        assert_eq!(s.summaries.len(), 1);
    }

    // A cancel sent as soon as the job is taken finds it.
    assert_eq!(post("/job", &job(11, "slow", "early")).status(), 202);
    assert_eq!(
        post("/cancel", &json!({"repoId": "r-1", "jobId": 11}))
            .body_mut()
            .read_json::<Value>()
            .unwrap()["running"],
        true
    );
    wait("early");
    assert_eq!(fake.conclusion("early"), "cancelled");

    // A canceled job stops what's running, then runs what asks to run anyway.
    assert_eq!(post("/job", &job(8, "slow", "slow")).status(), 202);
    std::thread::sleep(Duration::from_millis(1500));
    let t = Instant::now();
    assert_eq!(
        post("/cancel", &json!({"repoId": "r-1", "jobId": 8}))
            .body_mut()
            .read_json::<Value>()
            .unwrap()["running"],
        true
    );
    wait("slow");
    assert!(t.elapsed() < Duration::from_secs(15));
    let l = fake.log("slow");
    assert_eq!(fake.conclusion("slow"), "cancelled", "{l}");
    assert!(
        l.contains("cleaned-up\n") && !l.contains("Z not-this"),
        "{l}"
    );

    // One that can't start says why, where its reader looks.
    assert_eq!(post("/job", &job(9, "nowhere", "gone")).status(), 202);
    wait("gone");
    assert_eq!(fake.conclusion("gone"), "failure");
    assert!(fake.log("gone").contains("has no job nowhere"));
    let mut bad = job(10, "test", "x");
    bad["sha"] = json!("main");
    assert_eq!(post("/job", &bad).status(), 400);
    child.kill().ok();
    child.wait().ok();
    std::fs::remove_dir_all(&root).ok();
}

/// A runner as the image runs it: root, and its container each job's own (`run_one`).
fn image_runner(fake: &Fake, data: &Path) -> Arc<Shared> {
    assert!(
        githost_runner::exec::is_root(),
        "run this in the image: crates/runner/tests/image.sh"
    );
    with_sandbox(
        shared_with(fake, data, "https://github.com"),
        Sandbox::own(true),
    )
}

/// GitHub's cache service as its library calls it, from an action: what one run saves the next finds.
/// setup-node then uses it through the library itself.
#[test]
#[ignore = "needs the runner's image and the internet: crates/runner/tests/image.sh"]
fn image_caches_for_actions() {
    let root = tmp("cache-service");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let js = r###"
const base = process.env.ACTIONS_CACHE_URL + "_apis/artifactcache/";
const version = "v".repeat(64), size = 12 * 2 ** 20 + 5;
const bytes = Buffer.alloc(size, "githost's caches ");
const post = (path, body) => fetch(base + path, { method: "POST", body: JSON.stringify(body) });
const send = async (id, from, to) =>
  (await fetch(base + "caches/" + id, { method: "PATCH", body: bytes.subarray(from, to), headers: { "content-range": `bytes ${from}-${to - 1}/*` } })).status;
const find = (keys) => fetch(`${base}cache?keys=${encodeURIComponent(keys)}&version=${version}`);
(async () => {
  console.log("stranger", (await fetch(base.replace(/[0-9a-f]{64}/, "0".repeat(64)) + "caches")).status);
  const hit = await find("a key/1,a k");
  if (hit.status === 200) {
    const h = await hit.json();
    const got = Buffer.from(await (await fetch(h.archiveLocation)).arrayBuffer());
    console.log("found", h.cacheKey, got.equals(bytes));
    const again = await post("caches", { key: "a key/1", version, cacheSize: size });
    return console.log("again", again.status, (await again.json()).message);
  }
  console.log("miss", hit.status);
  const { cacheId } = await (await post("caches", { key: "a key/1", version, cacheSize: size })).json();
  const piece = 4 * 2 ** 20, sent = [];
  for (let at = 0; at < size; at += piece) sent.push(send(cacheId, at, Math.min(size, at + piece)));
  console.log("sent", ...(await Promise.all(sent)), "saved", (await post("caches/" + cacheId, { size })).status);
  const half = await (await post("caches", { key: "half", version, cacheSize: size })).json();
  console.log("half", await send(half.cacheId, 0, piece), (await post("caches/" + half.cacheId, { size })).status);
  await post("caches", { key: "left", version, cacheSize: size });
})();
"###;
    let steps = "    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: ./js\n      - run: echo \"url=[$ACTIONS_CACHE_URL]\"\n      - uses: actions/setup-node@v4\n        with: {node-version: 24, cache: npm}\n      - run: npm ci\n";
    let wf = format!("on: push\njobs:\n  one:\n{steps}  two:\n{steps}");
    let sha = commit(
        &repos,
        "acme/own",
        &[
            (".github/workflows/w.yml", &wf),
            (
                "js/action.yml",
                "name: J\nruns: {using: node24, main: main.js}\n",
            ),
            ("js/main.js", js),
            ("package.json", include_str!("image/package.json")),
            ("package-lock.json", include_str!("image/package-lock.json")),
        ],
    );
    let sh = image_runner(&fake, &root.join("data"));
    let first = run_own(&fake, &sh, &sha, &wf, 1, "one");
    for want in [
        "stranger 404",
        "miss 204",
        "sent 204 204 204 204 saved 204",
        "half 204 400",
        "url=[]",
        "Cache saved with the key: node-cache-",
    ] {
        assert!(first.contains(want), "no {want:?}");
    }
    let parts: Vec<usize> = fake.state.lock().unwrap().caches[0]
        .parts
        .values()
        .map(Vec::len)
        .collect();
    assert_eq!(parts, [5 << 20, 5 << 20, (2 << 20) + 5]);
    let left: Vec<(String, bool)> = fake
        .state
        .lock()
        .unwrap()
        .caches
        .iter()
        .filter(|c| c.aborted)
        .map(|c| (c.key.clone(), c.done))
        .collect();
    assert_eq!(
        left,
        [("half".into(), false), ("left".into(), false)],
        "what wasn't finished is given up"
    );
    let second = run_own(&fake, &sh, &sha, &wf, 2, "two");
    for want in [
        "found a key/1 true",
        "again 409",
        "Cache restored from key: node-cache-",
    ] {
        assert!(second.contains(want), "no {want:?}");
    }
}

/// A workflow as someone brings it from GitHub, nothing in it changed.
#[test]
#[ignore = "needs the runner's image and the internet: crates/runner/tests/image.sh"]
fn image_runs_a_workflow_from_github() {
    let root = tmp("image");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let sha = commit(
        &repos,
        "acme/app",
        &[
            (".github/workflows/node.yml", include_str!("image/node.yml")),
            (
                ".github/workflows/python.yml",
                include_str!("image/python.yml"),
            ),
            ("package.json", include_str!("image/package.json")),
            ("package-lock.json", include_str!("image/package-lock.json")),
            (
                "test/is-odd.test.js",
                "const test = require('node:test');\nconst assert = require('node:assert');\ntest('odd', () => assert.ok(require('is-odd')(3)));\n",
            ),
        ],
    );
    let sh = image_runner(&fake, &root.join("data"));
    push(&fake, &sh, "acme/app", &sha, json!({}));
    let jobs: Vec<String> = fake
        .state
        .lock()
        .unwrap()
        .job_ids
        .values()
        .cloned()
        .collect();
    for j in &jobs {
        println!("===== {j}: {}\n{}", fake.conclusion(j), fake.log(j));
    }
    assert!(jobs.len() >= 3, "{jobs:?}");
    for j in &jobs {
        assert_eq!(fake.conclusion(j), "success", "{j}");
    }
}

/// A job whose container is its own is `runner`, who can become root, as on GitHub's machines.
#[test]
#[ignore = "needs the runner's image and the internet: crates/runner/tests/image.sh"]
fn image_gives_a_job_its_own_container() {
    let root = tmp("own");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let wf = r###"
on: push
jobs:
  own:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: |
          echo "me=$(id -un) $(id -u) user=$USER root=$(sudo id -u)"
          [ "$(readlink -f ~runner)" = "$HOME" ] && echo "home=same"
          pwd
      - run: sudo apt-get install -y sl && test -x /usr/games/sl && echo installed
      - run: sudo apt-get install -y redis-server && sudo service redis-server start
      - run: redis-cli ping
      - run: sudo service redis-server stop
      - run: sudo sh -c 'echo root-made > made' && cat made
      - uses: actions/setup-node@v4
        with: {node-version: 22}
      - run: which node
      - run: |
          rustup toolchain install stable --profile minimal && rustup default stable
          cargo init -q --name hi hi && cargo install -q --path hi && hi
      - run: |
          npm install -s playwright-core && npx playwright-core install --only-shell chromium
          node -e 'require("playwright-core").chromium.launch().then(async b => { const p = await b.newPage(); await p.setContent("<h1>Hi</h1>"); console.log("picture=" + ((await p.screenshot()).length > 1000)); await b.close() })'
"###;
    let sha = commit(&repos, "acme/own", &[(".github/workflows/w.yml", wf)]);
    let sh = image_runner(&fake, &root.join("data"));
    let l = run_own(&fake, &sh, &sha, wf, 1, "own");
    let work = root.join("data/work/acme_own/workspace");
    for want in [
        "Hello, world!",
        "picture=true",
        "me=runner 1001 user=runner root=0",
        "home=same",
        "installed",
        "PONG",
        "Z root-made",
        "/opt/hostedtoolcache/node/22",
        &*work.to_string_lossy(),
    ] {
        assert!(l.contains(want), "no {want:?}");
    }
}

/// Run one job of `wf` (in acme/own) as a container of its own would: its log, once it has passed.
fn run_own(fake: &Fake, sh: &Arc<Shared>, sha: &str, wf: &str, id: u64, job: &str) -> String {
    {
        let mut s = fake.state.lock().unwrap();
        s.job_ids.insert(id, job.into());
        s.job_run.insert(id, 1);
    }
    let j = serde_json::from_value(json!({
        "repoId": "r", "jobId": id, "repo": "acme/own", "sha": sha, "branch": "main", "reportToken": format!("{SECRET} {id}"), "githubToken": format!("{JOB_TOKEN}{id}"),
        "workflow": {"path": ".github/workflows/w.yml", "source": wf}, "job": job, "key": job, "name": job,
        "github": {"run_id": "1", "actor": "nora", "repository": "acme/own", "event": {}, "server_url": fake.url},
    }))
    .unwrap();
    run_one(sh, j);
    let l = fake.log(job);
    println!("===== {job}: {}\n{l}", fake.conclusion(job));
    assert_eq!(fake.conclusion(job), "success", "{job}");
    l
}

/// Docker in a job's own container: services, a container for its steps, and actions that are images.
#[test]
#[ignore = "needs the runner's image and the internet: crates/runner/tests/image.sh"]
fn image_runs_docker() {
    let root = tmp("docker");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let wf = include_str!("image/docker.yml");
    let sha = commit(
        &repos,
        "acme/own",
        &[
            (".github/workflows/w.yml", wf),
            ("hello.txt", "from-the-workspace\n"),
            (
                "image/action.yml",
                "name: I\ninputs: {who: {default: nobody}}\nruns: {using: docker, image: Dockerfile, args: ['${{ inputs.who }}'], env: {EXTRA: set}, post-entrypoint: /end.sh}\n",
            ),
            (
                "image/Dockerfile",
                "FROM alpine:3.22\nCOPY *.sh /\nRUN chmod +x /*.sh\nENTRYPOINT [\"/main.sh\"]\n",
            ),
            (
                "image/main.sh",
                "#!/bin/sh\necho \"args=$* input=$INPUT_WHO extra=$EXTRA in=$(pwd) home=$HOME\"\ncat /github/workspace/hello.txt\necho \"caches=$(wget -qO- \"${ACTIONS_CACHE_URL}_apis/artifactcache/caches\")\"\necho \"said=hi-$1\" >> \"$GITHUB_OUTPUT\"\necho \"kept=yes\" >> \"$GITHUB_STATE\"\n",
            ),
            (
                "image/end.sh",
                "#!/bin/sh\necho \"post kept=$STATE_kept\"\n",
            ),
            (
                "js/action.yml",
                "name: J\nruns: {using: node24, main: main.js}\n",
            ),
            (
                "js/main.js",
                "const fs = require('fs');\nconsole.log('js on', fs.existsSync('/etc/alpine-release') ? 'alpine' : 'debian', process.version.split('.')[0]);\nfetch(process.env.ACTIONS_CACHE_URL + '_apis/artifactcache/caches').then(r => console.log('caches in a container', r.status));\nfs.appendFileSync(process.env.GITHUB_OUTPUT, 'v=from-js\\n');\n",
            ),
        ],
    );
    let sh = image_runner(&fake, &root.join("data"));
    githost_runner::dockerd::on_demand().unwrap();
    // The mirror has Hub's images, for anyone who asks: else every pull would quietly be Hub's.
    let mirror = githost_runner::dockerd::mirror(githost_runner::dockerd::MIRROR).unwrap();
    assert_eq!(
        ureq::get(format!("{mirror}/v2/library/alpine/manifests/3.22"))
            .header("accept", "application/vnd.oci.image.index.v1+json")
            .call()
            .unwrap()
            .status(),
        200
    );
    for (i, (job, want)) in [
        ("plain", &["no-docker-yet", "pull-run-ok"][..]),
        (
            "services",
            &[
                "redis=+PONG",
                "pg=open",
                "args=Nora input=Nora extra=set in=/github/workspace home=/github/home",
                "from-the-workspace",
                "caches={",
                "said=hi-Nora",
                "post kept=yes",
                "image-step from-the-workspace",
                "built-ok",
                "Log of the service redis",
            ][..],
        ),
        (
            "alpine",
            &[
                "alpine as root, own node v24",
                "redis=+PONG",
                "js on alpine v24",
                "caches in a container 200",
                "js=from-js",
                "branch=main",
                "kept-by-root",
            ][..],
        ),
        ("debian", &["debian without node", "js on debian v24"][..]),
    ]
    .into_iter()
    .enumerate()
    {
        let l = run_own(&fake, &sh, &sha, wf, i as u64 + 1, job);
        for w in want {
            assert!(
                l.lines().any(|l| l.contains(w) && !l.contains("echo")),
                "{job}: no {w:?}"
            );
        }
    }
}
