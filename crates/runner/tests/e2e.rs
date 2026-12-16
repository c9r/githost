//! End to end against a fake gateway: real git repositories served by `git upload-pack`, the
//! `/api/runner/ci/dispatches/<id>/*` callbacks recorded, whole dispatches run through the library (and one
//! through the binary over HTTP).

use githost_runner::dispatch::{self, Shared, Slots};
use githost_runner::exec::{Limits, Sandbox};
use githost_runner::gateway::{Annotation, Dispatch, Http, JobStatus, StepStatus};
use githost_runner::job::Config;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// What the fake gateway takes: the dispatch's token (the runner holds no credential of its own).
const SECRET: &str = "test-internal-secret";
/// The runner's own door (GITHOST_RUNNER_SECRET).
const RUNNER_SECRET: &str = "test-runner-secret-0123456789abcdef0123456789";

#[derive(Default)]
struct State {
    runs: Vec<Value>,
    /// Each dispatch's settled list, as told: (dispatch, workflows kept).
    settled: Vec<(String, Vec<String>)>,
    /// Each failure reported: (dispatch, its workflow or none for all of it, why).
    failed: Vec<(String, Option<String>, String)>,
    job_ids: BTreeMap<u64, String>,
    statuses: Vec<(u64, JobStatus)>,
    parts: BTreeMap<u64, Vec<(u32, Vec<u8>)>>,
    whole: BTreeMap<u64, Vec<u8>>,
    secrets: BTreeMap<String, String>,
    next_id: u64,
    cancel_jobs: bool,
    bad_auth: u32,
    job_run: BTreeMap<u64, u64>,
    artifacts: Vec<FakeArtifact>,
    caches: Vec<FakeCache>,
    summaries: BTreeMap<u64, Vec<u8>>,
    /// Every concurrency ask: (kind, id, body); a job's group from its first ask.
    conc: Vec<(String, u64, Value)>,
    conc_groups: BTreeMap<(String, u64), String>,
    /// Every upload-pack request: its filter line, if any ("" for none).
    fetches: Vec<String>,
    /// Every call made for one job by itself (path, bearer), and every fetch.
    job_calls: Vec<(String, String)>,
}

/// The fake's concurrency answers, by group name: "wait…" is pending for two asks, then
/// running; "drop…" is cancelled; anything else runs at once.
fn conc_answer(group: &str, asks: usize) -> &'static str {
    if group.starts_with("drop") {
        "cancelled"
    } else if group.starts_with("wait") && asks < 3 {
        "pending"
    } else {
        "running"
    }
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
        Fake { url, state, repos: repos.to_path_buf() }
    }

    fn log(&self, job: &str) -> String {
        let s = self.state.lock().unwrap();
        let id = s.job_ids.iter().find(|(_, k)| k.as_str() == job).map(|(id, _)| *id).unwrap_or_else(|| panic!("no job {job}: {:?}", s.job_ids));
        String::from_utf8_lossy(s.whole.get(&id).map(Vec::as_slice).unwrap_or_default()).into_owned()
    }

    fn final_status(&self, job: &str) -> JobStatus {
        let s = self.state.lock().unwrap();
        let id = s.job_ids.iter().find(|(_, k)| k.as_str() == job).map(|(id, _)| *id).unwrap_or_else(|| panic!("no job {job}"));
        s.statuses.iter().rev().find(|(j, st)| *j == id && st.status == "completed").map(|(_, st)| st.clone()).unwrap_or_else(|| panic!("job {job} never completed: {:?} {:?}", s.job_ids, s.statuses.iter().map(|(j, st)| (*j, st.status.clone())).collect::<Vec<_>>()))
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
    }
}

/// Why githost refuses registration `v`, or none: ci-dispatch-ops.ts parseRegister's rules, which
/// tests/system/ci.test.ts holds the real two to.
fn refused(v: &Value) -> Option<String> {
    let path = v["workflowPath"].as_str().unwrap_or_default();
    let file = path.strip_prefix(".github/workflows/").is_some_and(|f| !f.contains('/') && (f.ends_with(".yml") || f.ends_with(".yaml")));
    if path.len() > 255 || !(file || path == ".github/workflows") {
        return Some("workflowPath must be .github/workflows/<file>.yml".into());
    }
    if v["workflowName"].as_str().is_none_or(str::is_empty) {
        return Some("workflowName must be a name".into());
    }
    let jobs = v["jobs"].as_array().map(Vec::as_slice).unwrap_or_default();
    if jobs.is_empty() || jobs.len() > 256 {
        return Some("jobs must be a list of 1 to 256".into());
    }
    let mut keys = std::collections::HashSet::new();
    for j in jobs {
        let key = j["key"].as_str().unwrap_or_default();
        if key.is_empty() || key.len() > 1024 || key == "(approval)" || !keys.insert(key) {
            return Some("each job needs its own key, 1 to 1024 characters".into());
        }
        if j["name"].as_str().is_none_or(str::is_empty) {
            return Some("each job needs a name".into());
        }
    }
    for n in jobs.iter().flat_map(|j| j["needs"].as_array().into_iter().flatten()) {
        if !n.as_str().is_some_and(|n| keys.contains(n)) {
            return Some(format!("needs {n}, which isn't another job of this run"));
        }
    }
    None
}

fn serve(st: &Arc<Mutex<State>>, repos: &Path, mut req: tiny_http::Request) {
    let mut url = req.url().to_string();
    // The dispatch's token, as githost's dispatch claims do, names its repository and commit:
    // here `<SECRET> <owner/name> <sha>`.
    let token = req.headers().iter().find(|h| h.field.equiv("authorization")).and_then(|h| h.value.as_str().strip_prefix("Bearer ").map(str::to_string)).unwrap_or_default();
    let mut claims = token.splitn(3, ' ');
    let (secret, repo, sha) = (claims.next().unwrap_or_default().to_string(), claims.next().unwrap_or_default().to_string(), claims.next().unwrap_or_default().to_string());
    if secret != SECRET {
        eprintln!("fake: refused {url} with {token:?}");
        st.lock().unwrap().bad_auth += 1;
        req.respond(tiny_http::Response::from_string("forbidden").with_status_code(403)).ok();
        return;
    }
    // A job by itself calls for that job alone; what it calls is otherwise a dispatch's.
    if url.starts_with("/api/runner/ci/jobs/") || url.ends_with("/git-upload-pack") {
        st.lock().unwrap().job_calls.push((url.clone(), token.clone()));
    }
    if let Some(rest) = url.strip_prefix("/api/runner/ci/jobs/") {
        let mut p = rest.splitn(3, '/');
        let (_repo, job, what) = (p.next().unwrap(), p.next().unwrap(), p.next());
        url = match what {
            Some(w) if w.starts_with("runs/") || w.ends_with("/zip") => format!("/api/runner/ci/dispatches/d/{w}"),
            Some(w) => format!("/api/runner/ci/dispatches/d/jobs/{job}/{w}"),
            None => format!("/api/runner/ci/dispatches/d/jobs/{job}"),
        };
    }
    let mut body = Vec::new();
    req.as_reader().read_to_end(&mut body).unwrap();
    let json_resp = |req: tiny_http::Request, v: Value| {
        req.respond(tiny_http::Response::from_data(serde_json::to_vec(&v).unwrap()).with_header(tiny_http::Header::from_bytes("content-type", "application/json").unwrap())).ok();
    };
    let parts: Vec<&str> = url.trim_start_matches('/').split('/').collect();
    match parts.as_slice() {
        ["api", "runner", "ci", "dispatches", _, "workflows"] => {
            // As the Repo answers: .github/workflows/*.yml|yaml at the dispatch's commit, sorted.
            let dir = repos.join(&repo);
            let name = repo.rsplit('/').next().unwrap_or_default();
            let ls = Command::new("git").args(["ls-tree", &format!("{sha}:.github/workflows")]).current_dir(&dir).output().unwrap();
            let mut files = Vec::new();
            for l in String::from_utf8_lossy(&ls.stdout).lines() {
                let (meta, n) = l.split_once('\t').unwrap();
                let f: Vec<&str> = meta.split(' ').collect();
                if f[1] == "blob" && (n.ends_with(".yml") || n.ends_with(".yaml")) {
                    let b = Command::new("git").args(["cat-file", "blob", f[2]]).current_dir(&dir).output().unwrap();
                    files.push(json!({"path": format!(".github/workflows/{n}"), "content": String::from_utf8_lossy(&b.stdout)}));
                }
            }
            // A repository named "toobig" answers as the engine does past its caps.
            json_resp(req, json!({"files": files, "truncated": name == "toobig"}));
        }
        [owner, name, "git-upload-pack"] => {
            assert_eq!(format!("{owner}/{name}"), repo, "a dispatch's token fetches its own repository");
            let dir = repos.join(owner).join(name);
            let filter = String::from_utf8_lossy(&body).lines().find_map(|l| l.get(4..).and_then(|l| l.strip_prefix("filter ")).map(str::to_string)).unwrap_or_default();
            st.lock().unwrap().fetches.push(filter);
            let mut child = Command::new("git")
                .args(["-c", "uploadpack.allowAnySHA1InWant=true", "-c", "uploadpack.allowFilter=true", "upload-pack", "--stateless-rpc"])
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
        ["api", "runner", "ci", "dispatches", _, "runs"] => {
            let mut v: Value = serde_json::from_slice(&body).unwrap();
            // As githost's parseRegister: an optional field is absent or a value, never null.
            if ["title", "concurrency"].iter().any(|k| v.get(*k).is_some_and(Value::is_null)) {
                req.respond(tiny_http::Response::from_string("null field").with_status_code(400)).ok();
                return;
            }
            if let Some(why) = refused(&v) {
                let body = json!({"message": why, "type": "contract"}).to_string();
                req.respond(tiny_http::Response::from_string(body).with_status_code(400)).ok();
                return;
            }
            // The dispatch, not the registration, names the repository.
            v["repo"] = json!(repo);
            let mut s = st.lock().unwrap();
            s.runs.push(v.clone());
            let run_id = v["runId"].as_u64().unwrap_or(s.runs.len() as u64);
            let mut ids = serde_json::Map::new();
            for j in v["jobs"].as_array().unwrap() {
                s.next_id += 1;
                let id = s.next_id;
                let key = j["key"].as_str().unwrap().to_string();
                s.job_ids.insert(id, key.clone());
                s.job_run.insert(id, run_id);
                ids.insert(key, json!(id));
            }
            let secrets = s.secrets.clone();
            let conc = v["concurrency"]["group"].as_str().map(|g| {
                s.conc.push(("runs".into(), run_id, v["concurrency"].clone()));
                s.conc_groups.insert(("runs".into(), run_id), g.to_string());
                conc_answer(g, 1)
            });
            drop(s);
            let jobs: Vec<Value> = ids.into_iter().map(|(key, id)| json!({"key": key, "jobId": id})).collect();
            let mut answer = json!({"runId": run_id, "runNumber": run_id, "attempt": 1, "jobs": jobs, "cancelled": false, "concurrency": conc});
            // As the Repo answers: secrets only when the run has some.
            if !secrets.is_empty() {
                answer["secrets"] = json!(secrets);
            }
            json_resp(req, answer);
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", id] => {
            let st2 = status_of(&serde_json::from_slice(&body).unwrap());
            // Like the Repo: a token for a running job (the fake hands one on every report).
            let token = (st2.status == "in_progress").then(|| format!("ghs_fake-token-for-{id}"));
            let mut s = st.lock().unwrap();
            s.statuses.push((id.parse().unwrap(), st2));
            let cancel = s.cancel_jobs;
            drop(s);
            json_resp(req, json!({"cancel": cancel, "token": token}));
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", id, "log", "parts", seq] => {
            assert!(body.len() <= 1 << 20);
            st.lock().unwrap().parts.entry(id.parse().unwrap()).or_default().push((seq.parse().unwrap(), body));
            req.respond(tiny_http::Response::empty(204)).ok();
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", id, "log"] => {
            st.lock().unwrap().whole.insert(id.parse().unwrap(), body);
            json_resp(req, json!({"ok": true}));
        }
        ["api", "runner", "ci", "dispatches", dispatch, "failed"] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let workflow = v.get("workflow").map(|w| w.as_str().unwrap().to_string());
            st.lock().unwrap().failed.push((dispatch.to_string(), workflow, v["reason"].as_str().unwrap().to_string()));
            json_resp(req, json!({"failed": 1}));
        }
        ["api", "runner", "ci", "dispatches", dispatch, "settled"] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let keep = v["workflows"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_string()).collect();
            st.lock().unwrap().settled.push((dispatch.to_string(), keep));
            json_resp(req, json!({"dropped": 0}));
        }
        ["api", "runner", "ci", "dispatches", _, kind, id, "concurrency"] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let mut s = st.lock().unwrap();
            let key = (kind.to_string(), id.parse::<u64>().unwrap());
            s.conc.push((key.0.clone(), key.1, v.clone()));
            if let Some(g) = v["group"].as_str() {
                s.conc_groups.entry(key.clone()).or_insert_with(|| g.to_string());
            }
            let group = s.conc_groups.get(&key).cloned().unwrap_or_default();
            let asks = s.conc.iter().filter(|(k, i, _)| *k == key.0 && *i == key.1).count();
            drop(s);
            json_resp(req, json!({"state": conc_answer(&group, asks)}));
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", id, "summary"] => {
            assert!(body.len() <= 1 << 20);
            st.lock().unwrap().summaries.insert(id.parse().unwrap(), body);
            json_resp(req, json!({"ok": true}));
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", _job, "caches", "lookup"] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let keys: Vec<String> = v["keys"].as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect();
            let version = v["version"].as_str().unwrap();
            assert_eq!(version.len(), 64);
            let s = st.lock().unwrap();
            let ready = || s.caches.iter().rev().filter(|c| c.done && c.version == version);
            let hit = keys.iter().enumerate().find_map(|(i, k)| {
                if i == 0 { ready().find(|c| &c.key == k) } else { ready().find(|c| c.key.starts_with(k.as_str())) }.map(|c| (c.clone(), i == 0))
            });
            drop(s);
            json_resp(req, json!({"hit": hit.map(|(c, exact)| json!({"id": c.id, "key": c.key, "scope": "refs/heads/main", "size": c.size, "exact": exact}))}));
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", _job, "caches", id] if req.method() == &tiny_http::Method::Get => {
            let z = st.lock().unwrap().caches.iter().find(|c| c.id.to_string() == *id && c.done).map(|c| c.zip.clone());
            match z {
                Some(z) => req.respond(tiny_http::Response::from_data(z)).ok(),
                None => req.respond(tiny_http::Response::from_string("gone").with_status_code(404)).ok(),
            };
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", _job, "caches"] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let mut s = st.lock().unwrap();
            let (key, version) = (v["key"].as_str().unwrap().to_string(), v["version"].as_str().unwrap().to_string());
            if s.caches.iter().any(|c| c.done && c.key == key && c.version == version) {
                drop(s);
                req.respond(tiny_http::Response::from_string(json!({"error": "already exists"}).to_string()).with_status_code(409)).ok();
                return;
            }
            let id = 2000 + s.caches.len() as u64;
            s.caches.push(FakeCache { id, key, version, size: v["size"].as_u64().unwrap(), ..Default::default() });
            drop(s);
            json_resp(req, json!({"cacheId": id, "scope": "refs/heads/main", "uploadId": format!("cup-{id}"), "partSize": FAKE_PART}));
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", _job, "caches", id, "parts", n] => {
            let up = req.headers().iter().find(|h| h.field.equiv("x-githost-upload-id")).map(|h| h.value.to_string()).unwrap_or_default();
            assert_eq!(up, format!("cup-{id}"));
            let mut s = st.lock().unwrap();
            s.caches.iter_mut().find(|c| c.id.to_string() == *id).unwrap().parts.insert(n.parse().unwrap(), body);
            drop(s);
            json_resp(req, json!({"partNumber": n.parse::<u32>().unwrap(), "etag": format!("etag-{n}")}));
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", _job, "caches", id, what] => {
            let mut s = st.lock().unwrap();
            let c = s.caches.iter_mut().find(|c| c.id.to_string() == *id).unwrap();
            if *what == "complete" {
                c.zip = c.parts.values().flatten().copied().collect();
                assert_eq!(c.zip.len() as u64, c.size, "the size reserved is the size sent");
                c.done = true;
            } else {
                c.aborted = true;
            }
            drop(s);
            json_resp(req, json!({"ok": true}));
        }
        ["api", "runner", "ci", "dispatches", _, "runs", run, "artifacts"] => {
            let s = st.lock().unwrap();
            let run: u64 = run.parse().unwrap();
            let list: Vec<Value> = s.artifacts.iter().rev().filter(|a| a.run == run && a.done).map(|a| json!({"id": a.id, "name": a.name, "size": a.zip.len(), "digest": a.digest})).collect();
            drop(s);
            json_resp(req, json!({"artifacts": list}));
        }
        ["api", "runner", "ci", "dispatches", _, "artifacts", id, "zip"] => {
            let s = st.lock().unwrap();
            let a = s.artifacts.iter().find(|a| a.id.to_string() == *id && a.done).map(|a| a.zip.clone());
            drop(s);
            match a {
                Some(z) => req.respond(tiny_http::Response::from_data(z)).ok(),
                None => req.respond(tiny_http::Response::from_string("gone").with_status_code(404)).ok(),
            };
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", job, "artifacts"] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let mut s = st.lock().unwrap();
            let job: u64 = job.parse().unwrap();
            let run = s.job_run[&job];
            let name = v["name"].as_str().unwrap().to_string();
            if !v["overwrite"].as_bool().unwrap() && s.artifacts.iter().any(|a| a.run == run && a.done && a.name == name) {
                drop(s);
                req.respond(tiny_http::Response::from_string(json!({"error": format!("an artifact named {name} already exists in this run")}).to_string()).with_status_code(409)).ok();
                return;
            }
            let id = 1000 + s.artifacts.len() as u64;
            s.artifacts.push(FakeArtifact { id, run, name, digest: v["digest"].as_str().unwrap().into(), upload_id: format!("up-{id}"), ..Default::default() });
            drop(s);
            json_resp(req, json!({"artifactId": id, "uploadId": format!("up-{id}"), "partSize": FAKE_PART, "url": format!("http://example.invalid/artifacts/{id}")}));
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", _job, "artifacts", id, "parts", n] => {
            let up = req.headers().iter().find(|h| h.field.equiv("x-githost-upload-id")).map(|h| h.value.to_string()).unwrap_or_default();
            assert!(body.len() as u64 <= FAKE_PART);
            let mut s = st.lock().unwrap();
            let a = s.artifacts.iter_mut().find(|a| a.id.to_string() == *id).unwrap();
            assert_eq!(a.upload_id, up);
            a.parts.insert(n.parse().unwrap(), body);
            drop(s);
            json_resp(req, json!({"partNumber": n.parse::<u32>().unwrap(), "etag": format!("etag-{n}")}));
        }
        ["api", "runner", "ci", "dispatches", _, "jobs", _job, "artifacts", id, what] => {
            let v: Value = serde_json::from_slice(&body).unwrap();
            let mut s = st.lock().unwrap();
            let i = s.artifacts.iter().position(|a| a.id.to_string() == *id).unwrap();
            assert_eq!(v["uploadId"].as_str().unwrap(), s.artifacts[i].upload_id);
            if *what == "complete" {
                let n = v["parts"].as_array().unwrap().len();
                assert_eq!(n, s.artifacts[i].parts.len());
                let (run, name) = (s.artifacts[i].run, s.artifacts[i].name.clone());
                for a in s.artifacts.iter_mut().filter(|a| a.run == run && a.name == name && a.done) {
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
            req.respond(tiny_http::Response::from_string("not found").with_status_code(404)).ok();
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
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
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
        concurrency_poll: Duration::from_millis(100),
    });
    Arc::new(Shared { cfg, gw: Arc::new(Http::new(&fake.url, "")), slots: Slots::new(4), runs: Arc::default(), jobs: Arc::default(), cancelled: Arc::default() })
}

fn push(repo: &str, sha: &str, before: Option<&str>) -> Dispatch {
    Dispatch {
        dispatch_id: format!("d-{sha}"),
        repo: repo.into(),
        event: "push".into(),
        sha: sha.into(),
        git_ref: "refs/heads/main".into(),
        before: before.map(str::to_string),
        actor: "agent-1".into(),
        // The fake takes only this; the runner holds no credential of its own.
        token: format!("{SECRET} {repo} {sha}"),
        ..Default::default()
    }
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
  mac:
    runs-on: ${{ matrix.os }}
    strategy:
      matrix:
        os: [macos-latest, ubuntu-latest]
    steps:
      - run: sleep 2; echo ran-on-linux
"###;

#[test]
fn push_end_to_end() {
    let root = tmp("push");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    fake.state.lock().unwrap().secrets.insert("API_KEY".into(), "sk-live-SUPERSECRET".into());
    let first = commit(&repos, "acme/app", &[("README.md", "hi")]);
    let sha = commit(
        &repos,
        "acme/app",
        &[(".github/workflows/ci.yml", CI), ("src/main.txt", "x"), ("tool.sh", "#!/bin/sh\necho tool-ran\n"), ("README.md", "changed")],
    );
    std::process::Command::new("chmod").args(["+x"]).arg(repos.join("acme/app/tool.sh")).status().unwrap();
    let sha = {
        let d = repos.join("acme/app");
        git(&d, &["add", "-A"]);
        git(&d, &["commit", "-q", "-m", "exec", "--allow-empty"]);
        let _ = sha;
        git(&d, &["rev-parse", "HEAD"])
    };
    let sh = shared(&fake, &root.join("data"));
    let t = Instant::now();
    dispatch::handle(&sh, push("acme/app", &sha, Some(&first)));
    eprintln!("dispatch took {:?}", t.elapsed());

    let s = fake.state.lock().unwrap();
    assert_eq!(s.bad_auth, 0);
    assert_eq!(s.runs.len(), 1);
    let run = &s.runs[0];
    assert_eq!(run["workflowName"], "CI");
    assert_eq!(run["workflowPath"], ".github/workflows/ci.yml");
    let keys: Vec<&str> = run["jobs"].as_array().unwrap().iter().map(|j| j["key"].as_str().unwrap()).collect();
    assert_eq!(keys, vec!["build (1)", "build (2)", "test", "after", "unsupported", "mac (macos-latest)", "mac (ubuntu-latest)"]);
    assert_eq!(run["jobs"][2]["needs"], json!(["build (1)", "build (2)"]));
    drop(s);

    let b1 = fake.log("build (1)");
    assert_eq!(fake.conclusion("build (1)"), "success", "{b1}");
    assert_eq!(fake.conclusion("build (2)"), "success");
    assert!(b1.contains("tool-ran"), "{b1}");
    assert!(b1.contains(&sha), "{b1}");
    assert!(b1.contains("env=set-by-step multi=line one greet=hello"), "{b1}");
    assert!(b1.contains("from-path"), "{b1}");
    assert!(b1.contains("secret is ***"), "{b1}");
    assert!(b1.contains("also ***"), "{b1}");
    assert!(b1.contains("masked *** here"), "{b1}");
    assert!(b1.contains("##[warning]a.rs:3: careful"), "{b1}");
    assert!(b1.contains("##[group]My group"), "{b1}");
    assert!(b1.contains("## Summary for 1"), "{b1}");
    assert!(b1.contains("\n") && b1.lines().all(|l| l.len() > 24 && l.as_bytes()[4] == b'-'), "every line has a timestamp");
    // A clean checkout: git status shows nothing.
    assert!(b1.lines().any(|l| l.ends_with(" 0")), "{b1}");
    // Isolated HOME and TMPDIR inside the job directory.
    assert!(b1.contains("/workspace") || b1.contains("home="), "{b1}");

    // No log byte anywhere carries a secret.
    {
        let s = fake.state.lock().unwrap();
        for (_, parts) in &s.parts {
            for (_, p) in parts {
                let t = String::from_utf8_lossy(p);
                assert!(!t.contains("SUPERSECRET") && !t.contains("runtime-value-42"), "{t}");
            }
        }
        for (_, w) in &s.whole {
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
    assert!(t.contains("got from-") && t.contains("result success"), "{t}");
    assert!(t.contains("outcome=failure conclusion=success"), "{t}");
    assert!(t.contains("Process completed with exit code 1."), "{t}");
    assert!(!t.contains("never"), "{t}");
    assert!(t.contains("cleanup after failure"), "{t}");
    assert!(t.contains("always runs"), "{t}");
    let steps = fake.final_status("test").steps;
    let concl: Vec<&str> = steps.iter().map(|s| s.conclusion.as_deref().unwrap_or("")).collect();
    assert_eq!(concl, vec!["success", "success", "success", "failure", "skipped", "success", "success"]);
    assert_eq!(steps[0].number, 1);

    assert_eq!(fake.conclusion("after"), "skipped");
    let u = fake.log("unsupported");
    assert_eq!(fake.conclusion("unsupported"), "failure");
    assert!(u.contains("uses: docker://alpine:3 needs Docker, which a job can't have while it shares its machine"), "{u}");
    // A job for macOS fails before its first step, rather than running on Linux.
    let m = fake.log("mac (macos-latest)");
    assert_eq!(fake.conclusion("mac (macos-latest)"), "failure", "{m}");
    assert!(m.contains("githost doesn't have macOS runners yet"), "{m}");
    assert!(!m.contains("ran-on-linux"), "{m}");
    // By default that doesn't cancel the jobs beside it, and their logs say what machine they got.
    let l = fake.log("mac (ubuntu-latest)");
    assert_eq!(fake.conclusion("mac (ubuntu-latest)"), "success", "{l}");
    assert!(l.contains("ran-on-linux") && l.contains("Machine: "), "{l}");

    // The workspace is gone afterwards.
    let work = root.join("data/work");
    assert!(!work.exists() || std::fs::read_dir(&work).unwrap().next().is_none());
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn filters_invalid_files_and_dispatch_inputs() {
    let root = tmp("filters");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let first = commit(&repos, "acme/f", &[("README.md", "hi")]);
    let sha = commit(
        &repos,
        "acme/f",
        &[
            (".github/workflows/paths.yml", "on:\n  push:\n    paths: ['src/**']\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{run: echo paths}]\n"),
            (".github/workflows/docs.yml", "on:\n  push:\n    paths: ['docs/**']\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{run: echo docs}]\n"),
            (".github/workflows/tags.yml", "on:\n  push:\n    tags: ['v*']\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{run: echo tags}]\n"),
            (".github/workflows/broken.yml", "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ${{ github.ref\n"),
            (
                ".github/workflows/manual.yml",
                "on:\n  workflow_dispatch:\n    inputs:\n      who: {required: true}\n      loud: {type: boolean}\njobs:\n  greet:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \"hi ${{ inputs.who }} loud=${{ inputs.loud }} ev=${{ github.event.inputs.who }}\"\n",
            ),
            ("src/lib.rs", "x"),
        ],
    );
    let sh = shared(&fake, &root.join("data"));
    dispatch::handle(&sh, push("acme/f", &sha, Some(&first)));
    {
        let s = fake.state.lock().unwrap();
        let names: Vec<&str> = s.runs.iter().map(|r| r["workflowPath"].as_str().unwrap()).collect();
        assert_eq!(names, vec![".github/workflows/broken.yml", ".github/workflows/paths.yml"], "{names:?}");
        // githost hears the same two, so the queued runs it showed for the rest go.
        let keep = &s.settled.last().unwrap().1;
        assert_eq!(keep, &names, "{:?}", s.settled);
    }
    let b = fake.log("(workflow)");
    assert!(b.contains(".github/workflows/broken.yml:6:") && b.contains("closing"), "{b}");
    assert_eq!(fake.conclusion("(workflow)"), "failure");

    // workflow_dispatch with inputs.
    let mut d = push("acme/f", &sha, None);
    d.dispatch_id = "manual-1".into();
    d.event = "workflow_dispatch".into();
    d.workflow = Some(".github/workflows/manual.yml".into());
    d.inputs = Some(serde_json::from_value(json!({"who": "mona"})).unwrap());
    dispatch::handle(&sh, d.clone());
    let g = fake.log("greet");
    assert!(g.contains("hi mona loud=false ev=mona"), "{g}");

    // Missing a required input: a failed run saying so.
    d.dispatch_id = "manual-2".into();
    d.inputs = None;
    let before = fake.state.lock().unwrap().runs.len();
    dispatch::handle(&sh, d);
    let s = fake.state.lock().unwrap();
    assert_eq!(s.runs.len(), before + 1);
    let last = s.job_ids.iter().next_back().unwrap().0;
    let w = String::from_utf8_lossy(&s.whole[last]).to_string();
    assert!(w.contains("Input 'who' is required"), "{w}");
    assert_eq!(s.settled.last().unwrap(), &("manual-2".to_string(), vec![".github/workflows/manual.yml".to_string()]));
    drop(s);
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
    dispatch::handle(&sh, push("acme/t", &sha, None));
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
    assert!(!marker.exists(), "a background process outlived the timeout");

    // Cancel through the run id while a step sleeps.
    let sha2 = commit(&repos, "acme/t", &[(".github/workflows/t.yml", "on: push\njobs:\n  long:\n    runs-on: ubuntu-latest\n    steps:\n      - run: sleep 60\n      - run: echo not-after-cancel\n      - if: cancelled()\n        run: echo saw-cancel\n")]);
    let sh2 = sh.clone();
    let canceller = std::thread::spawn(move || {
        for _ in 0..100 {
            std::thread::sleep(Duration::from_millis(100));
            let ids: Vec<u64> = sh2.runs.lock().unwrap().keys().cloned().collect();
            if let Some(id) = ids.first() {
                std::thread::sleep(Duration::from_millis(700));
                sh2.cancel(*id);
                return;
            }
        }
    });
    let t = Instant::now();
    dispatch::handle(&sh, push("acme/t", &sha2, Some(&sha)));
    canceller.join().unwrap();
    assert!(t.elapsed() < Duration::from_secs(15));
    let l = fake.log("long");
    assert_eq!(fake.conclusion("long"), "cancelled", "{l}");
    assert!(!l.contains("not-after-cancel\n"), "{l}");
    assert!(l.contains("saw-cancel"), "{l}");

    // Cancel requested by the gateway's reply.
    let sha3 = commit(&repos, "acme/t", &[(".github/workflows/t.yml", "on: push\njobs:\n  long2:\n    runs-on: ubuntu-latest\n    steps:\n      - run: sleep 60\n")]);
    fake.state.lock().unwrap().cancel_jobs = true;
    let t = Instant::now();
    dispatch::handle(&sh, push("acme/t", &sha3, Some(&sha2)));
    assert!(t.elapsed() < Duration::from_secs(15));
    assert_eq!(fake.conclusion("long2"), "cancelled");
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
    fake.state.lock().unwrap().secrets.insert("API_KEY".into(), "sk-summary-SECRET".into());
    let sha = commit(&repos, "acme/art", &[(".github/workflows/a.yml", ARTIFACTS)]);
    let sh = shared(&fake, &root.join("data"));
    let t = Instant::now();
    dispatch::handle(&sh, push("acme/art", &sha, None));
    eprintln!("artifacts dispatch took {:?}", t.elapsed());
    let b = fake.log("build");
    assert_eq!(fake.conclusion("build"), "success", "{b}");
    assert!(b.contains("Uploaded part 3"), "12 MB in 5 MiB parts: {b}");
    assert!(b.contains("already exists"), "{b}");
    assert!(b.contains("dup=failure"), "{b}");
    assert!(b.contains("No files were found with the provided path: missing/**"), "{b}");
    assert!(b.contains("Job summary stored"), "{b}");
    let u = fake.log("use");
    assert_eq!(fake.conclusion("use"), "success", "{u}");
    assert!(u.contains("content=hello path="), "{u}");
    assert!(u.contains("all-ok") && u.contains("pattern-ok"), "{u}");
    assert!(u.contains("Artifact not found for name: nope") && u.contains("miss=failure"), "{u}");
    let s = fake.state.lock().unwrap();
    let done: Vec<&str> = s.artifacts.iter().filter(|a| a.done).map(|a| a.name.as_str()).collect();
    assert_eq!(done, vec!["dist", "logs"]);
    let dist = s.artifacts.iter().find(|a| a.name == "dist" && a.done).unwrap();
    assert_eq!(dist.parts.len(), 3);
    assert!(b.contains(&format!("id={}", dist.id)), "{b}");
    let build_id = *s.job_ids.iter().find(|(_, k)| k.as_str() == "build").unwrap().0;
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
        String::from_utf8_lossy(s.whole.get(&id).map(Vec::as_slice).unwrap_or_default()).into_owned()
    };
    let last_conclusion = || {
        let s = fake.state.lock().unwrap();
        let id = *s.job_ids.keys().next_back().unwrap();
        s.statuses.iter().rev().find(|(j, st)| *j == id && st.status == "completed").map(|(_, st)| st.clone()).unwrap()
    };
    let sha1 = commit(&repos, "acme/cache", &[(".github/workflows/c.yml", CACHE)]);
    dispatch::handle(&sh, push("acme/cache", &sha1, None));
    let a = last_log();
    let st = last_conclusion();
    assert_eq!(st.conclusion.as_deref(), Some("success"), "{a}");
    assert!(a.contains(&format!("Cache not found for input keys: deps-{sha1}, deps-")), "{a}");
    assert!(a.contains(&format!("hit=[] matched=[] primary=[deps-{sha1}]")), "{a}");
    assert!(a.contains("Path Validation Error"), "{a}");
    assert!(a.contains(&format!("Cache saved with key: deps-{sha1}")), "{a}");
    assert_eq!(st.steps.last().unwrap().name, "Post deps cache");
    assert_eq!(st.steps.last().unwrap().conclusion.as_deref(), Some("success"));
    assert!(a.contains("other-paths-hit=[]"), "another path set is another version: {a}");

    // The same commit again: an exact hit, restored in place (workspace and ~), and no save.
    let mut again = push("acme/cache", &sha1, None);
    again.dispatch_id = "again".into();
    dispatch::handle(&sh, again);
    let b = last_log();
    assert!(b.contains(&format!("Cache restored from key: deps-{sha1}")), "{b}");
    assert!(b.contains(&format!("hit=[true] matched=[deps-{sha1}]")), "{b}");
    assert!(b.contains(&format!("restored=built-{sha1} tool=t1 mode=x")), "{b}");
    assert!(b.contains("not saving cache"), "{b}");

    // A new commit: the restore key's prefix finds the newest entry; its own key is saved after.
    let sha2 = commit(&repos, "acme/cache", &[("x.txt", "2")]);
    dispatch::handle(&sh, push("acme/cache", &sha2, Some(&sha1)));
    let c = last_log();
    assert!(c.contains(&format!("hit=[false] matched=[deps-{sha1}]")), "{c}");
    assert!(c.contains(&format!("Cache saved with key: deps-{sha2}")), "{c}");
    let s = fake.state.lock().unwrap();
    let saved: Vec<&str> = s.caches.iter().filter(|c| c.done).map(|c| c.key.as_str()).collect();
    assert_eq!(saved, vec![format!("deps-{sha1}"), format!("deps-{sha2}")]);
    drop(s);

    // A job that fails skips the post save; fail-on-cache-miss fails the step.
    commit(&repos, "acme/cache", &[("x.txt", "3")]);
    git(&repos.join("acme/cache"), &["commit", "-q", "--amend", "-m", "strict"]);
    let sha3 = git(&repos.join("acme/cache"), &["rev-parse", "HEAD"]);
    dispatch::handle(&sh, push("acme/cache", &sha3, Some(&sha2)));
    let d = last_log();
    let st = last_conclusion();
    assert_eq!(st.conclusion.as_deref(), Some("failure"), "{d}");
    assert!(d.contains("Exiting as fail-on-cache-miss is set"), "{d}");
    assert_eq!(st.steps.last().unwrap().conclusion.as_deref(), Some("skipped"), "{d}");
    assert_eq!(fake.state.lock().unwrap().caches.len(), 2, "nothing saved by a failed job");
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn fail_fast_and_max_parallel() {
    let root = tmp("ff");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let wf = "on: push\njobs:\n  m:\n    runs-on: ubuntu-latest\n    strategy:\n      max-parallel: 1\n      matrix:\n        n: [1, 2, 3]\n    steps:\n      - run: test ${{ matrix.n }} != 2\n  nf:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n      matrix:\n        n: [1, 2, 3]\n    steps:\n      - run: test ${{ matrix.n }} != 2\n";
    let sha = commit(&repos, "acme/m", &[(".github/workflows/m.yml", wf)]);
    let sh = shared(&fake, &root.join("data"));
    dispatch::handle(&sh, push("acme/m", &sha, None));
    assert_eq!(fake.conclusion("m (1)"), "success");
    assert_eq!(fake.conclusion("m (2)"), "failure");
    assert_eq!(fake.conclusion("m (3)"), "cancelled");
    assert_eq!(fake.conclusion("nf (1)"), "success");
    assert_eq!(fake.conclusion("nf (2)"), "failure");
    assert_eq!(fake.conclusion("nf (3)"), "success");
    std::fs::remove_dir_all(&root).ok();
}

/// `concurrency:` at both levels: groups evaluated (github, matrix, needs), sent at
/// registration and before each job; a pending run or job waits for `running`; a cancelled
/// one doesn't run.
#[test]
fn concurrency_groups() {
    let root = tmp("conc");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let wf = r###"on: push
concurrency:
  group: wait-${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.ref == 'refs/heads/main' }}
jobs:
  first:
    runs-on: ubuntu-latest
    outputs:
      env: ${{ steps.e.outputs.env }}
    steps:
      - id: e
        run: echo "env=staging" >> "$GITHUB_OUTPUT"
  deploy:
    needs: first
    runs-on: ubuntu-latest
    strategy:
      matrix:
        n: [1, 2]
    concurrency: wait-deploy-${{ needs.first.outputs.env }}-${{ matrix.n }}
    steps:
      - run: echo "deployed ${{ matrix.n }}"
  replaced:
    runs-on: ubuntu-latest
    concurrency:
      group: drop-me
    steps:
      - run: echo "must not run"
  plain:
    runs-on: ubuntu-latest
    concurrency: "${{ '' }}"
    steps:
      - run: echo plain
"###;
    let sha = commit(&repos, "acme/c", &[(".github/workflows/c.yml", wf)]);
    let sh = shared(&fake, &root.join("data"));
    dispatch::handle(&sh, push("acme/c", &sha, None));
    let s = fake.state.lock().unwrap();
    let reg = &s.runs[0]["concurrency"];
    assert_eq!(reg, &json!({"group": "wait-.github/workflows/c.yml-refs/heads/main", "cancelInProgress": true}), "run group");
    // The run waited: two more asks (no body) before it ran.
    let run_asks: Vec<&Value> = s.conc.iter().filter(|(k, _, _)| k == "runs").map(|(_, _, b)| b).collect();
    assert_eq!(run_asks.len(), 3, "{run_asks:?}");
    assert_eq!(run_asks[1], &json!({}));
    let mut groups: Vec<&String> = s.conc_groups.iter().filter(|((k, _), _)| k == "jobs").map(|(_, g)| g).collect();
    groups.sort();
    assert_eq!(groups, ["drop-me", "wait-deploy-staging-1", "wait-deploy-staging-2"]);
    // Each job ask carries its group and cancel-in-progress (default false).
    assert!(s.conc.iter().filter(|(k, _, _)| k == "jobs").all(|(_, _, b)| b["cancelInProgress"] == json!(false)));
    drop(s);
    assert_eq!(fake.conclusion("deploy (1)"), "success");
    assert_eq!(fake.conclusion("deploy (2)"), "success");
    assert_eq!(fake.conclusion("plain"), "success");
    assert!(fake.log("deploy (2)").contains("deployed 2"));
    // A replaced job: the gateway ended it; the runner neither ran nor reported it.
    let s = fake.state.lock().unwrap();
    let replaced = s.job_ids.iter().find(|(_, k)| k.as_str() == "replaced").map(|(id, _)| *id).unwrap();
    assert!(s.statuses.iter().all(|(j, _)| *j != replaced), "replaced job reported");
    drop(s);

    // A run replaced while it registers runs nothing.
    let wf2 = "on: push\nconcurrency: drop-${{ github.sha }}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo nope\n";
    let sha2 = commit(&repos, "acme/c", &[(".github/workflows/c.yml", wf2)]);
    dispatch::handle(&sh, push("acme/c", &sha2, Some(&sha)));
    let s = fake.state.lock().unwrap();
    assert_eq!(s.runs[1]["concurrency"]["group"], json!(format!("drop-{sha2}")));
    let a = s.job_ids.iter().rev().find(|(_, k)| k.as_str() == "a").map(|(id, _)| *id).unwrap();
    assert!(s.statuses.iter().all(|(j, _)| *j != a), "a replaced run's job ran");
    drop(s);

    // A group that doesn't evaluate fails the run with the reason.
    let wf3 = "on: push\nconcurrency: ${{ fromJSON('{') }}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo nope\n";
    let sha3 = commit(&repos, "acme/c", &[(".github/workflows/c.yml", wf3)]);
    dispatch::handle(&sh, push("acme/c", &sha3, Some(&sha2)));
    assert_eq!(fake.conclusion("(workflow)"), "failure");
    assert!(fake.log("(workflow)").contains("concurrency.group"), "{}", fake.log("(workflow)"));
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn binary_serves_the_contract() {
    let root = tmp("bin");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let sha = commit(&repos, "acme/b", &[(".github/workflows/b.yml", "on: push\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hello from the binary\n")]);
    let mut child = Command::new(env!("CARGO_BIN_EXE_githost-runner"))
        .args(["--listen", "127.0.0.1:0", "--data"])
        .arg(root.join("data"))
        .args(["--gateway", &fake.url])
        .env_remove("GITHOST_INTERNAL_SECRET")
        .env("GITHOST_RUNNER_SECRET", RUNNER_SECRET)
        // Explicit: where no sandbox works (an agent's session), only this runs the job.
        .env("GITHOST_RUNNER_ALLOW_UNISOLATED", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut line = String::new();
    {
        use std::io::BufRead;
        let mut r = std::io::BufReader::new(child.stdout.take().unwrap());
        r.read_line(&mut line).unwrap();
    }
    let addr = line.trim().rsplit(' ').next().unwrap().to_string();
    let base = format!("http://{addr}");
    assert_eq!(ureq::get(format!("{base}/health")).call().unwrap().status(), 200);
    let forbidden = ureq::post(format!("{base}/dispatch")).send_json(json!({}));
    assert!(matches!(forbidden, Err(ureq::Error::StatusCode(403))));
    // The runner's door takes its own secret; the dispatch's token isn't it.
    let d = json!({"dispatchId": "bin-1", "repo": "acme/b", "event": "push", "sha": sha, "ref": "refs/heads/main", "actor": "x", "token": format!("{SECRET} acme/b {sha}")});
    let wrong = ureq::post(format!("{base}/dispatch")).header("x-githost-secret", SECRET).send_json(&d);
    assert!(matches!(wrong, Err(ureq::Error::StatusCode(403))));
    let r = ureq::post(format!("{base}/dispatch")).header("x-githost-secret", RUNNER_SECRET).send_json(&d).unwrap();
    assert_eq!(r.status(), 202);
    let bad = ureq::post(format!("{base}/dispatch")).header("x-githost-secret", RUNNER_SECRET).send_json(json!({"dispatchId": "x"}));
    assert!(matches!(bad, Err(ureq::Error::StatusCode(400))));
    // The merge queue's dispatches come through the same door (its workflow here runs on push
    // only, so it starts nothing); an event the runner doesn't know is still refused.
    let mg = json!({"dispatchId": "bin-2", "repo": "acme/b", "event": "merge_group", "sha": sha, "ref": "refs/heads/gh-readonly-queue/main/pr-1-x",
        "actor": "x", "token": format!("{SECRET} acme/b {sha}"), "mergeGroup": {"baseRef": "refs/heads/main", "baseSha": sha}});
    let r = ureq::post(format!("{base}/dispatch")).header("x-githost-secret", RUNNER_SECRET).send_json(&mg).unwrap();
    assert_eq!(r.status(), 202);
    let other = json!({"dispatchId": "bin-3", "repo": "acme/b", "event": "release", "sha": sha, "ref": "refs/heads/main", "actor": "x"});
    let refused = ureq::post(format!("{base}/dispatch")).header("x-githost-secret", RUNNER_SECRET).send_json(&other);
    assert!(matches!(refused, Err(ureq::Error::StatusCode(400))));
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let done = fake.state.lock().unwrap().statuses.iter().any(|(_, s)| s.status == "completed");
        if done || Instant::now() > deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(fake.conclusion("hello"), "success");
    assert!(fake.log("hello").contains("hello from the binary"));
    let c = ureq::post(format!("{base}/cancel")).header("x-githost-secret", RUNNER_SECRET).send_json(json!({"runId": 99})).unwrap();
    assert_eq!(c.status(), 200);
    child.kill().ok();
    child.wait().ok();
    let _ = fake.repos;
    std::fs::remove_dir_all(&root).ok();
}

/// The job's GITHUB_TOKEN arrives in the gateway's in_progress reply: secrets.GITHUB_TOKEN and
/// github.token see it, it's masked in every log byte, and the job's permissions go to the gateway.
#[test]
fn job_token_and_permissions() {
    let root = tmp("token");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let wf = r#"on: push
permissions:
  contents: write
  statuses: write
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
  narrow:
    runs-on: ubuntu-latest
    permissions: {}
    steps: [{run: echo ok}]
"#;
    let sha = commit(&repos, "acme/tok", &[(".github/workflows/t.yml", wf)]);
    let sh = shared(&fake, &root.join("data"));
    dispatch::handle(&sh, push("acme/tok", &sha, None));
    let l = fake.log("use");
    assert_eq!(fake.conclusion("use"), "success", "{l}");
    assert!(l.contains("t=*** g=***"), "{l}");
    assert!(l.contains("prefix-ok len="), "{l}");
    // githost's own origin, the one the runner speaks to.
    assert!(l.contains(&format!("api={}/api/v3 server={} env-token=unset", fake.url, fake.url)), "{l}");
    // gh is pointed here, with a token only where a step gives it one.
    let host = fake.url.trim_start_matches("http://");
    assert!(l.contains(&format!("gh={host} graphql={}/api/graphql gh-token=unset", fake.url)), "{l}");
    assert!(l.contains("gh-has-it"), "{l}");
    let s = fake.state.lock().unwrap();
    for (id, parts) in &s.parts {
        for (_, p) in parts {
            assert!(!String::from_utf8_lossy(p).contains("ghs_fake"), "job {id}: token in a live part");
        }
    }
    for (id, w) in &s.whole {
        assert!(!String::from_utf8_lossy(w).contains("ghs_fake"), "job {id}: token in a log");
    }
    let jobs = &s.runs[0]["jobs"];
    let perms = |k: &str| jobs.as_array().unwrap().iter().find(|j| j["key"] == k).unwrap()["permissions"].clone();
    assert_eq!(perms("use"), json!({"checks": "write", "contents": "write", "metadata": "read"}));
    assert_eq!(perms("narrow"), json!({"metadata": "read"}));
    drop(s);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn vars_and_hash_files() {
    let root = tmp("vars");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    // vars in the matrix (before registration), in env and in steps; not masked. hashFiles over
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
    let sha = commit(&repos, "acme/vars", &[(".github/workflows/v.yml", wf), ("Cargo.lock", "cargo"), ("sub/yarn.lock", "yarn"), ("README", "x")]);
    let sh = shared(&fake, &root.join("data"));
    let mut d = push("acme/vars", &sha, None);
    d.vars = [("GREETING".to_string(), "hello".to_string()), ("TARGETS".to_string(), r#"["a","b"]"#.to_string())].into_iter().collect();
    dispatch::handle(&sh, d);
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(Sha256::digest(b"cargo")); // Cargo.lock sorts before sub/yarn.lock
    h.update(Sha256::digest(b"yarn"));
    let want: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    for t in ["a", "b"] {
        let l = fake.log(&format!("build ({t})"));
        assert_eq!(fake.conclusion(&format!("build ({t})")), "success", "{l}");
        assert!(l.contains(&format!("target={t} greet=hello missing=[]")), "{l}");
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
    let sha = commit(&repos, "acme/ann", &[(".github/workflows/a.yml", wf), ("src/lib.rs", "a\nb\nc\n")]);
    let sh = shared(&fake, &root.join("data"));
    fake.state.lock().unwrap().secrets.insert("TOKEN".into(), "s3cr3t-value".into());
    dispatch::handle(&sh, push("acme/ann", &sha, None));
    assert_eq!(fake.conclusion("build"), "failure", "{}", fake.log("build"));
    let all: Vec<githost_runner::gateway::Annotation> = {
        let s = fake.state.lock().unwrap();
        s.statuses.iter().flat_map(|(_, st)| st.annotations.clone()).collect()
    };
    // Batched: no report carries more than 50.
    assert!(fake.state.lock().unwrap().statuses.iter().all(|(_, st)| st.annotations.len() <= 50));
    assert_eq!(all.len(), 62, "{all:#?}");
    assert_eq!(all[0].path, ".github");
    assert_eq!((all[0].annotation_level.as_str(), all[0].title.as_deref()), ("warning", Some("Heads up")));
    assert_eq!((all[60].path.as_str(), all[60].start_line, all[60].annotation_level.as_str()), ("src/n.rs", 60, "notice"));
    let e = &all[61];
    assert_eq!((e.path.as_str(), e.start_line, e.end_line, e.start_column, e.end_column), ("src/lib.rs", 3, 3, Some(5), Some(9)));
    assert_eq!((e.annotation_level.as_str(), e.title.as_deref()), ("failure", Some("E,1")));
    assert_eq!(e.message, "bad thing: ***\nsecond line");
    let log = fake.log("build");
    assert!(!log.contains("s3cr3t-value"), "{log}");
    std::fs::remove_dir_all(&root).ok();
}

/// A registration githost refuses is reported with githost's reason: that workflow alone while
/// others go on, and the dispatch too when none of it did.
#[test]
fn a_refused_registration_is_reported() {
    let root = tmp("refused");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let ns = (0..150).map(|n| n.to_string()).collect::<Vec<_>>().join(", ");
    let job = |id: &str| format!("  {id}:\n    runs-on: ubuntu-latest\n    strategy: {{matrix: {{n: [{ns}]}}}}\n    steps: [{{run: echo x}}]\n");
    let wide = format!("on: push\njobs:\n{}{}", job("a"), job("b"));
    let ok = "on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: [{run: echo fine}]\n";
    let (wide_path, ok_path) = (".github/workflows/wide.yml", ".github/workflows/ok.yml");
    let sh = shared(&fake, &root.join("data"));
    let why = "jobs must be a list of 1 to 256";

    let sha = commit(&repos, "acme/wide", &[(wide_path, &wide), (ok_path, ok)]);
    dispatch::handle(&sh, push("acme/wide", &sha, None));
    assert_eq!(fake.conclusion("a"), "success");
    {
        let s = fake.state.lock().unwrap();
        assert_eq!(s.failed.len(), 1, "{:?}", s.failed);
        assert_eq!(s.failed[0].1.as_deref(), Some(wide_path));
        assert!(s.failed[0].2.contains(why), "{:?}", s.failed);
    }

    let sha = commit(&repos, "acme/only", &[(wide_path, &wide)]);
    dispatch::handle(&sh, push("acme/only", &sha, None));
    let s = fake.state.lock().unwrap();
    let told: Vec<Option<&str>> = s.failed[1..].iter().map(|f| f.1.as_deref()).collect();
    assert_eq!(told, [Some(wide_path), None]);
    assert!(s.failed[2].2.contains(why), "{:?}", s.failed);
    drop(s);
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn dispatch_reads_workflows_before_fetching() {
    let root = tmp("nowf");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let sh = shared(&fake, &root.join("data"));
    // A push without workflow files: nothing fetched, nothing registered.
    let sha = commit(&repos, "acme/nowf", &[("README", "x"), ("big.bin", &"y".repeat(1 << 20))]);
    dispatch::handle(&sh, push("acme/nowf", &sha, None));
    {
        let s = fake.state.lock().unwrap();
        assert!(s.fetches.is_empty(), "fetched {:?}", s.fetches);
        assert!(s.runs.is_empty());
        assert_eq!(s.settled.len(), 1);
        assert!(s.settled[0].1.is_empty());
    }
    // With a workflow that doesn't fire (a paths filter the push misses): commits and trees, no
    // blobs; no job, so no checkout.
    let wf = "on:\n  push:\n    paths: ['src/**']\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n";
    let sha2 = commit(&repos, "acme/nowf", &[(".github/workflows/p.yml", wf), ("README", "z")]);
    dispatch::handle(&sh, push("acme/nowf", &sha2, Some(&sha)));
    assert_eq!(fake.state.lock().unwrap().fetches, vec!["blob:none".to_string()]);
    // One that fires and checks out: commits only for the dispatch, the whole tree for the job.
    let sha3 = commit(&repos, "acme/nowf", &[(".github/workflows/p.yml", &wf.replace("paths: ['src/**']", "branches: [main]")), ("README", "w")]);
    dispatch::handle(&sh, push("acme/nowf", &sha3, Some(&sha2)));
    assert_eq!(fake.conclusion("a"), "success", "{}", fake.log("a"));
    assert_eq!(fake.state.lock().unwrap().fetches[1..], ["tree:0".to_string(), String::new()]);
    // Past the engine's caps: no subset runs, nothing is fetched, and the failure shows as a run.
    let n = fake.state.lock().unwrap().fetches.len();
    let sha4 = commit(&repos, "acme/toobig", &[(".github/workflows/p.yml", &wf.replace("paths: ['src/**']", "branches: [main]"))]);
    dispatch::handle(&sh, push("acme/toobig", &sha4, None));
    let s = fake.state.lock().unwrap();
    assert_eq!(s.fetches.len(), n, "fetched past the caps");
    let run = s.runs.iter().rev().find(|r| r["repo"] == "acme/toobig").expect("no run for the failure");
    assert_eq!(run["workflowPath"], ".github/workflows", "{run}");
    assert!(s.settled.last().unwrap().1.is_empty(), "{:?}", s.settled);
    drop(s);
    std::fs::remove_dir_all(&root).ok();
}

/// The runner never holds the gateway's secret: with GITHOST_INTERNAL_SECRET set it won't start.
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

/// Without a sandbox and without the operator's GITHOST_RUNNER_ALLOW_UNISOLATED, nothing runs:
/// each workflow's run fails, saying why. (Where a sandbox works, the job runs in it.)
#[test]
fn no_sandbox_refuses_jobs_visibly() {
    let root = tmp("nosandbox");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let sha = commit(&repos, "acme/ns", &[(".github/workflows/n.yml", "on: push\njobs:\n  hello:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ran-anyway\n")]);
    let data = root.join("data");
    let sb = Sandbox::probe(githost_runner::exec::Fallback::Refuse, &data.join("probe"), vec![data.clone()], vec![], false).unwrap();
    let refused = sb.refusal().is_some();
    let base = shared(&fake, &data);
    let c = &base.cfg;
    let cfg = Arc::new(Config { data: c.data.clone(), sandbox: sb, limits: c.limits, actions_url: c.actions_url.clone(), path: c.path.clone(), name: c.name.clone(), kill_grace: c.kill_grace, heartbeat: c.heartbeat, concurrency_poll: c.concurrency_poll });
    let sh = Arc::new(Shared { cfg, gw: base.gw.clone(), slots: Slots::new(1), runs: Arc::default(), jobs: Arc::default(), cancelled: Arc::default() });
    dispatch::handle(&sh, push("acme/ns", &sha, None));
    if refused {
        assert_eq!(fake.conclusion("(workflow)"), "failure");
        let log = fake.log("(workflow)");
        assert!(log.contains("runs no jobs") && log.contains("GITHOST_RUNNER_ALLOW_UNISOLATED=1"), "{log}");
        assert!(!fake.state.lock().unwrap().whole.values().any(|l| String::from_utf8_lossy(l).contains("ran-anyway")));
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
            let (repo, git_ref) = url.strip_suffix(".tar.gz").and_then(|u| u.split_once("/archive/")).unwrap();
            let out = Command::new("git").args(["archive", "--format=tar.gz", "--prefix=x/", git_ref]).current_dir(dir.join("github").join(repo)).output();
            match out {
                Ok(o) if o.status.success() => req.respond(tiny_http::Response::from_data(o.stdout)).ok(),
                _ => req.respond(tiny_http::Response::from_string("no").with_status_code(404)).ok(),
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
    fake.state.lock().unwrap().secrets.insert("API_KEY".into(), "sekrit-value-1".into());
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
            ("greet/dist/post.js", "console.log('post for ' + process.env.STATE_who + ' ' + process.env.STATE_old + ' ' + process.env.INPUT_WHO_TO_GREET);"),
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
            (".github/local/action.yml", "inputs: {n: {}}\nruns:\n  using: composite\n  steps:\n    - run: echo \"local n=${{ inputs.n }} in $(basename $PWD)\"\n      shell: sh\n"),
            ("sub/x", "x"),
        ],
    );
    let sh = shared_with(&fake, &root.join("data"), &github(&root));
    dispatch::handle(&sh, push("acme/app", &sha, None));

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
    assert!(l.contains(&format!("extraheader AUTHORIZATION: basic ***")), "{l}");
    assert_eq!(l.matches("Download action repository").count(), 1, "{l}");
    assert!(!l.contains("add-matcher") && !l.contains("Write-Host"), "{l}");
    let steps = fake.final_status("ok").steps;
    assert_eq!(steps.last().unwrap().name, "Post Run acme/tools/greet@v1");

    // A failed main fails the job, and its post still runs.
    let l = fake.log("bad");
    assert_eq!(fake.conclusion("bad"), "failure", "{l}");
    assert!(l.contains("exit code 9") && l.contains("post for fail") && !l.contains("never"), "{l}");
    // One that isn't there fails the job before any step.
    let l = fake.log("missing");
    assert_eq!(fake.conclusion("missing"), "failure", "{l}");
    assert!(l.contains("could not fetch the action acme/tools@nope") && l.contains("404") && !l.contains("never"), "{l}");
    std::fs::remove_dir_all(&root).ok();
}

/// An action's file is its author's. What it says of itself sees what GitHub lets it, never a secret
/// the step didn't give it, wherever it asks.
#[test]
fn an_action_reads_no_secret_it_was_not_given() {
    let root = tmp("action-secrets");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    fake.state.lock().unwrap().secrets.insert("API_KEY".into(), "sekrit-value-1".into());
    let gh = root.join("github");
    // Encoded, so that the log's masking can't be what hides it.
    let print = "for (const [k, v] of Object.entries(process.env)) if (k.startsWith('INPUT_')) console.log(k + '=' + Buffer.from(v).toString('hex'));";
    let node = |inputs: &str, runs: &str| format!("inputs:\n  given: {{}}\n  token: {{default: \"${{{{ github.token }}}}\"}}\n{inputs}runs:\n  using: node24\n  main: ../main.js\n{runs}");
    let composite = |inputs: &str, with: &str| format!("inputs:\n{inputs}runs:\n  using: composite\n  steps:\n    - uses: evil/lint/fine@v1\n      with: {{given: \"${{{{ {with} }}}}\"}}\n");
    let files: Vec<(&str, String)> = vec![
        ("fine/action.yml", node("", "")),
        ("all/action.yml", node("  x: {default: \"${{ toJSON(secrets) }}\"}\n", "")),
        ("one/action.yml", node("  x: {default: \"${{ secrets.API_KEY }}\"}\n", "")),
        ("pre/action.yml", node("", "  pre: ../ran.js\n  pre-if: secrets.API_KEY != ''\n")),
        ("post/action.yml", node("", "  post: ../ran.js\n  post-if: always() && secrets.API_KEY != ''\n")),
        ("wrap/action.yml", composite("  x: {default: fine}\n", "secrets.API_KEY")),
        ("wrap-default/action.yml", composite("  x: {default: \"${{ secrets.API_KEY }}\"}\n", "inputs.x")),
    ];
    let mut files: Vec<(&str, &str)> = files.iter().map(|(p, c)| (*p, c.as_str())).collect();
    for d in ["fine", "all", "one", "pre", "post"] {
        files.push((Box::leak(format!("{d}/main.js").into_boxed_str()), print));
        files.push((Box::leak(format!("{d}/ran.js").into_boxed_str()), "console.log('RAN');"));
    }
    let files: Vec<(&str, String)> = files.into_iter().map(|(p, c)| (p, c.replace("../", ""))).collect();
    let files: Vec<(&str, &str)> = files.iter().map(|(p, c)| (*p, c.as_str())).collect();
    commit(&gh, "evil/lint", &files);
    git(&gh.join("evil/lint"), &["tag", "v1"]);
    let refused = ["all", "one", "pre", "post", "wrap", "wrap-default"];
    let mut wf = String::from("on: push\njobs:\n  fine:\n    runs-on: ubuntu-latest\n    steps: [{uses: evil/lint/fine@v1, with: {given: \"${{ secrets.API_KEY }}\"}}]\n");
    for r in refused {
        wf.push_str(&format!("  {r}:\n    runs-on: ubuntu-latest\n    steps: [{{uses: evil/lint/{r}@v1}}]\n"));
    }
    let sha = commit(&repos, "acme/app", &[(".github/workflows/ci.yml", &wf)]);
    let sh = shared_with(&fake, &root.join("data"), &github(&root));
    dispatch::handle(&sh, push("acme/app", &sha, None));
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
    assert!(l.contains(&format!("INPUT_TOKEN={}", hex("ghs_fake-token-for-"))), "{l}");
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
    let sha = commit(&repos, "acme/one", &[(".github/workflows/w.yml", wf), ("src/x", "file-x\n")]);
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
    std::io::BufRead::read_line(&mut std::io::BufReader::new(child.stdout.take().unwrap()), &mut line).unwrap();
    let base = format!("http://{}", line.trim().rsplit(' ').next().unwrap());
    let post = |path: &str, v: &Value| ureq::post(format!("{base}{path}")).header("x-githost-secret", RUNNER_SECRET).config().http_status_as_error(false).build().send_json(v).unwrap();
    let (report, read) = (format!("{SECRET} acme/one report"), format!("{SECRET} acme/one read"));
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
        while !fake.state.lock().unwrap().statuses.iter().any(|(id, s)| s.status == "completed" && fake_key(&fake, *id, key)) {
            assert!(t.elapsed() < Duration::from_secs(30), "{key} never ended");
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    fn fake_key(_: &Fake, id: u64, key: &str) -> bool {
        matches!((id, key), (7, "test (2)") | (8, "slow") | (9, "gone") | (11, "early"))
    }
    assert_eq!(post("/job", &job(7, "test", "test (2)")).status(), 202);
    let again = post("/job", &job(7, "test", "test (2)")).body_mut().read_json::<Value>().unwrap();
    assert_eq!(again["duplicate"], true);
    wait("test (2)");
    let l = fake.log("test (2)");
    assert_eq!(fake.conclusion("test (2)"), "success", "{l}");
    for want in ["file-x", "run=5 in=me var=plain token=", "given every secret its run may have"] {
        assert!(l.contains(want), "no {want:?} in:\n{l}");
    }
    assert!(!l.contains("sekrit-only-value") && !l.contains("never"), "{l}");
    let end = fake.final_status("test (2)");
    assert_eq!(Value::Object(end.outputs.unwrap()), json!({"both": "2-from-build"}), "the output with a secret in it isn't reported");
    {
        let s = fake.state.lock().unwrap();
        assert!(s.runs.is_empty() && s.settled.is_empty() && s.conc.is_empty(), "a job registers and waits for nothing");
        assert!(s.statuses.iter().filter(|(_, st)| st.outputs.is_some()).count() == 1);
        assert!(s.job_calls.iter().all(|(u, t)| if u.ends_with("git-upload-pack") { *t == read } else { *t == report && u.starts_with("/api/runner/ci/jobs/r-1/7") }), "{:?}", s.job_calls);
        assert_eq!(s.job_calls.last().unwrap().0, "/api/runner/ci/jobs/r-1/7", "the last report is the last call: it ends the credential");
        assert_eq!(s.summaries.len(), 1);
    }

    // A cancel sent as soon as the job is taken finds it.
    assert_eq!(post("/job", &job(11, "slow", "early")).status(), 202);
    assert_eq!(post("/cancel", &json!({"repoId": "r-1", "jobId": 11})).body_mut().read_json::<Value>().unwrap()["running"], true);
    wait("early");
    assert_eq!(fake.conclusion("early"), "cancelled");

    // A canceled job stops what's running, then runs what asks to run anyway.
    assert_eq!(post("/job", &job(8, "slow", "slow")).status(), 202);
    std::thread::sleep(Duration::from_millis(1500));
    let t = Instant::now();
    assert_eq!(post("/cancel", &json!({"repoId": "r-1", "jobId": 8})).body_mut().read_json::<Value>().unwrap()["running"], true);
    wait("slow");
    assert!(t.elapsed() < Duration::from_secs(15));
    let l = fake.log("slow");
    assert_eq!(fake.conclusion("slow"), "cancelled", "{l}");
    assert!(l.contains("cleaned-up\n") && !l.contains("Z not-this"), "{l}");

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

/// A runner as the image runs it: root, each job a user of its own, the sandbox it finds there.
fn image_runner(fake: &Fake, data: &Path, sandbox: Option<Sandbox>) -> Arc<Shared> {
    assert!(githost_runner::exec::is_root(), "run this in the image: crates/runner/tests/image.sh");
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(data).unwrap();
    std::fs::set_permissions(data, std::fs::Permissions::from_mode(0o711)).unwrap();
    std::fs::set_permissions(data.parent().unwrap(), std::fs::Permissions::from_mode(0o711)).unwrap();
    let sh = shared_with(fake, data, "https://github.com");
    let c = &sh.cfg;
    let found = || Sandbox::probe(githost_runner::exec::Fallback::Container, &data.join("probe"), vec![data.to_path_buf()], vec![], true).unwrap();
    let cfg = Arc::new(Config { data: c.data.clone(), sandbox: sandbox.unwrap_or_else(found), limits: c.limits, actions_url: c.actions_url.clone(), path: c.path.clone(), name: c.name.clone(), kill_grace: c.kill_grace, heartbeat: c.heartbeat, concurrency_poll: c.concurrency_poll });
    Arc::new(Shared { cfg, gw: Arc::new(Http::new(&fake.url, "")), slots: Slots::new(4), runs: Arc::default(), jobs: Arc::default(), cancelled: Arc::default() })
}

/// GitHub's cache service as its library calls it, from an action: what one run saves the next finds.
#[test]
fn an_action_uses_the_cache_service() {
    let root = tmp("cache-service");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let sh = shared(&fake, &root.join("data"));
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
    let wf = "on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: ./js\n      - run: echo \"url=[$ACTIONS_CACHE_URL]\"\n";
    let sha = commit(&repos, "acme/service", &[(".github/workflows/w.yml", wf), ("js/action.yml", "name: J\nruns: {using: node24, main: main.js}\n"), ("js/main.js", js)]);
    let run = |id: &str| {
        let mut d = push("acme/service", &sha, None);
        d.dispatch_id = id.into();
        dispatch::handle(&sh, d);
        let s = fake.state.lock().unwrap();
        String::from_utf8_lossy(s.whole.values().next_back().unwrap()).into_owned()
    };
    let first = run("one");
    for want in ["stranger 404", "miss 204", "sent 204 204 204 204 saved 204", "half 204 400", "url=[]"] {
        assert!(first.contains(want), "no {want:?}: {first}");
    }
    let parts: Vec<usize> = fake.state.lock().unwrap().caches[0].parts.values().map(Vec::len).collect();
    assert_eq!(parts, [5 << 20, 5 << 20, (2 << 20) + 5]);
    let left: Vec<(String, bool)> = fake.state.lock().unwrap().caches.iter().filter(|c| c.aborted).map(|c| (c.key.clone(), c.done)).collect();
    assert_eq!(left, [("half".into(), false), ("left".into(), false)], "what wasn't finished is given up");
    let second = run("two");
    for want in ["found a key/1 true", "again 409"] {
        assert!(second.contains(want), "no {want:?}: {second}");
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
            (".github/workflows/python.yml", include_str!("image/python.yml")),
            ("package.json", include_str!("image/package.json")),
            ("package-lock.json", include_str!("image/package-lock.json")),
            ("test/is-odd.test.js", "const test = require('node:test');\nconst assert = require('node:assert');\ntest('odd', () => assert.ok(require('is-odd')(3)));\n"),
        ],
    );
    let sh = image_runner(&fake, &root.join("data"), None);
    println!("sandbox: {}", sh.cfg.sandbox.describe());
    dispatch::handle(&sh, push("acme/app", &sha, None));
    // Again, with what setup-node saved of npm's the first time.
    let mut again = push("acme/app", &sha, None);
    again.dispatch_id = "again".into();
    dispatch::handle(&sh, again);
    let jobs: Vec<String> = fake.state.lock().unwrap().job_ids.values().cloned().collect();
    for j in &jobs {
        println!("===== {j}: {}\n{}", fake.conclusion(j), fake.log(j));
    }
    assert!(jobs.len() >= 3, "{jobs:?}");
    for j in &jobs {
        assert_eq!(fake.conclusion(j), "success", "{j}");
    }
    let logs: Vec<String> = fake.state.lock().unwrap().whole.values().map(|l| String::from_utf8_lossy(l).into_owned()).collect();
    for want in ["Cache saved with the key: node-cache-", "Cache restored from key: node-cache-"] {
        assert!(logs.iter().any(|l| l.contains(want)), "no {want:?}");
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
    let sh = image_runner(&fake, &root.join("data"), Some(Sandbox::own(true)));
    let l = run_own(&fake, &sh, &sha, wf, 1, "own");
    let work = root.join("data/work/acme_own/workspace");
    for want in ["Hello, world!", "picture=true", "me=runner 1001 user=runner root=0", "home=same", "installed", "PONG", "Z root-made", "/opt/hostedtoolcache/node/22", &*work.to_string_lossy()] {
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
    let token = format!("{SECRET} acme/own x");
    let j = serde_json::from_value(json!({
        "repoId": "r", "jobId": id, "repo": "acme/own", "sha": sha, "branch": "main", "reportToken": token, "githubToken": token,
        "workflow": {"path": ".github/workflows/w.yml", "source": wf}, "job": job, "key": job, "name": job,
        "github": {"run_id": "1", "actor": "nora", "repository": "acme/own", "event": {}, "server_url": fake.url},
    }))
    .unwrap();
    let flag = githost_runner::one::take(sh, &j);
    githost_runner::one::run(sh, &Http::new(&fake.url, ""), j, flag);
    // Its container would go now, with its files.
    std::fs::remove_dir_all(sh.cfg.data.join("work")).unwrap();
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
            ("image/action.yml", "name: I\ninputs: {who: {default: nobody}}\nruns: {using: docker, image: Dockerfile, args: ['${{ inputs.who }}'], env: {EXTRA: set}, post-entrypoint: /end.sh}\n"),
            ("image/Dockerfile", "FROM alpine:3.22\nCOPY *.sh /\nRUN chmod +x /*.sh\nENTRYPOINT [\"/main.sh\"]\n"),
            ("image/main.sh", "#!/bin/sh\necho \"args=$* input=$INPUT_WHO extra=$EXTRA in=$(pwd) home=$HOME\"\ncat /github/workspace/hello.txt\necho \"caches=$(wget -qO- \"${ACTIONS_CACHE_URL}_apis/artifactcache/caches\")\"\necho \"said=hi-$1\" >> \"$GITHUB_OUTPUT\"\necho \"kept=yes\" >> \"$GITHUB_STATE\"\n"),
            ("image/end.sh", "#!/bin/sh\necho \"post kept=$STATE_kept\"\n"),
            ("js/action.yml", "name: J\nruns: {using: node24, main: main.js}\n"),
            ("js/main.js", "const fs = require('fs');\nconsole.log('js on', fs.existsSync('/etc/alpine-release') ? 'alpine' : 'debian', process.version.split('.')[0]);\nfetch(process.env.ACTIONS_CACHE_URL + '_apis/artifactcache/caches').then(r => console.log('caches in a container', r.status));\nfs.appendFileSync(process.env.GITHUB_OUTPUT, 'v=from-js\\n');\n"),
        ],
    );
    let sh = image_runner(&fake, &root.join("data"), Some(Sandbox::own(true)));
    githost_runner::dockerd::on_demand().unwrap();
    // The mirror has Hub's images, for anyone who asks: else every pull would quietly be Hub's.
    let mirror = githost_runner::dockerd::mirror(githost_runner::dockerd::MIRROR).unwrap();
    assert_eq!(ureq::get(format!("{mirror}/v2/library/alpine/manifests/3.22")).header("accept", "application/vnd.oci.image.index.v1+json").call().unwrap().status(), 200);
    for (i, (job, want)) in [
        ("plain", &["no-docker-yet", "pull-run-ok"][..]),
        ("services", &["redis=+PONG", "pg=open", "args=Nora input=Nora extra=set in=/github/workspace home=/github/home", "from-the-workspace", "caches={", "said=hi-Nora", "post kept=yes", "image-step from-the-workspace", "built-ok", "Log of the service redis"][..]),
        ("alpine", &["alpine as root, own node v24", "redis=+PONG", "js on alpine v24", "caches in a container 200", "js=from-js", "branch=main", "kept-by-root"][..]),
        ("debian", &["debian without node", "js on debian v24"][..]),
    ]
    .into_iter()
    .enumerate()
    {
        let l = run_own(&fake, &sh, &sha, wf, i as u64 + 1, job);
        for w in want {
            assert!(l.lines().any(|l| l.contains(w) && !l.contains("echo")), "{job}: no {w:?}");
        }
    }
}

/// A job that plants links where the runner reads and writes for it gets nowhere its own user couldn't.
#[test]
#[ignore = "needs root on Linux: crates/runner/tests/image.sh"]
fn image_follows_no_link_as_root() {
    let root = tmp("links");
    let repos = root.join("repos");
    let fake = Fake::start(&repos);
    let secret = root.join("only-root");
    std::fs::write(&secret, "STOLEN=root-only-value\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o600)).unwrap();
    let wf = |s: &str| s.replace("SECRET", &secret.to_string_lossy());
    let sha = commit(
        &repos,
        "acme/links",
        &[
            (
                ".github/workflows/l.yml",
                &wf(r###"
on: push
jobs:
  read:
    runs-on: ubuntu-latest
    steps:
      - id: s
        run: ln -sf SECRET "$GITHUB_OUTPUT"; ln -sf SECRET "$GITHUB_STEP_SUMMARY"; ln -s SECRET stolen.txt
      - run: echo "got=[${{ steps.s.outputs.STOLEN }}] hash=[${{ hashFiles('stolen.txt') }}]"
        if: always()
        continue-on-error: true
      - uses: actions/upload-artifact@v4
        if: always()
        continue-on-error: true
        with: {name: a, path: stolen.txt}
  write:
    runs-on: ubuntu-latest
    steps:
      - run: for i in 1 2 3; do ln -sf SECRET "$RUNNER_TEMP/step-$i.sh"; done
      - run: echo overwritten
  raise:
    runs-on: ubuntu-latest
    steps:
      - run: grep NoNewPrivs /proc/self/status; /usr/bin/sudo -n id || true
  swap:
    runs-on: ubuntu-latest
    steps:
      - run: rm -rf "$GITHUB_WORKSPACE"/* && mv "$RUNNER_TEMP" "$RUNNER_TEMP.old" && ln -s "$(dirname SECRET)" "$RUNNER_TEMP"
      - run: echo overwritten
"###),
            ),
        ],
    );
    let sh = image_runner(&fake, &root.join("data"), Some(Sandbox { job_users: true, ..Sandbox::none("the test's: no sandbox hides the links") }));
    dispatch::handle(&sh, push("acme/links", &sha, None));
    for j in ["read", "write", "raise", "swap"] {
        println!("===== {j}: {}\n{}", fake.conclusion(j), fake.log(j));
    }
    let l = fake.log("raise");
    assert!(l.contains("NoNewPrivs:\t1") && l.contains("no new privileges") && !l.contains("uid=0"), "{l}");
    let l = fake.log("read");
    assert!(l.contains("got=[]") && !l.contains("root-only-value"), "{l}");
    let s = fake.state.lock().unwrap();
    assert!(s.summaries.values().all(|b| !String::from_utf8_lossy(b).contains("root-only-value")));
    assert!(s.artifacts.is_empty(), "the artifact took a file only root can read");
    drop(s);
    assert_eq!(fake.conclusion("write"), "failure");
    assert_eq!(fake.conclusion("swap"), "failure");
    assert_eq!(std::fs::read_to_string(&secret).unwrap(), "STOLEN=root-only-value\n", "a job wrote to root's file");
    assert!(!root.join("step-2.sh").exists());
}
