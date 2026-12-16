//! The runner ↔ gateway contract (program repo, projects/ci/PLAN.md): request and callback
//! bodies, and the HTTP client for githost's `/api/runner/ci/dispatches/<id>/...`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::time::Duration;

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Pr {
    pub number: u64,
    pub base_ref: String,
    pub base_sha: String,
    pub head_ref: String,
    /// opened, synchronize, reopened, ... (contract amendment; absent ⇒ synchronize).
    #[serde(default)]
    pub action: Option<String>,
    /// The head is in another repository (a fork): its run gets no secrets and a read-only token.
    #[serde(default)]
    pub fork: bool,
    /// For a fork: the pull request's author and the head repository's full name.
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub head_repo: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Rerun {
    pub run_id: u64,
    #[serde(default)]
    pub jobs: Option<Vec<String>>,
}

/// `POST /dispatch`.
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Dispatch {
    pub dispatch_id: String,
    pub repo: String,
    pub event: String,
    pub sha: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    #[serde(default)]
    pub before: Option<String>,
    #[serde(default)]
    pub actor: String,
    #[serde(default)]
    pub pr: Option<Pr>,
    #[serde(default)]
    pub inputs: Option<Map<String, Value>>,
    #[serde(default)]
    pub workflow: Option<String>,
    #[serde(default)]
    pub rerun: Option<Rerun>,
    /// The repository's configuration variables as of the dispatch: the `vars` context (not masked).
    #[serde(default)]
    pub vars: BTreeMap<String, String>,
    /// A `merge_group` dispatch: the queue's base branch and commit (the head is `sha` at `ref`,
    /// the `gh-readonly-queue/...` ref).
    #[serde(default)]
    pub merge_group: Option<MergeGroup>,
    /// The event's own part of `github.event`, for one githost judged itself (schedule, issues,
    /// issue_comment): the workflows it gave are the ones it starts, so their `on:` isn't read again.
    #[serde(default)]
    pub payload: Option<Map<String, Value>>,
    /// A pull_request dispatch's `github.event`, GitHub's body for it. Unlike `payload`, its
    /// workflows are still judged here against `pr.action`; absent (an older githost), the runner
    /// makes its short body.
    #[serde(default)]
    pub pull_payload: Option<Map<String, Value>>,
    /// This dispatch's token: the runner's only credential for githost's /api/runner/ci routes,
    /// good for this dispatch of this repository alone (repo's mintDispatchClaims).
    #[serde(default, skip_serializing)]
    pub token: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MergeGroup {
    /// The full ref the group merges into: `refs/heads/main`.
    pub base_ref: String,
    pub base_sha: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JobEntry {
    pub key: String,
    pub name: String,
    pub needs: Vec<String>,
    /// The job's token permissions (githost's names → read | write).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub permissions: Option<BTreeMap<String, String>>,
}

/// `POST …/dispatches/<id>/runs`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterReq {
    pub dispatch_id: String,
    pub repo: String,
    pub workflow_path: String,
    pub workflow_name: String,
    pub sha: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub event: String,
    pub actor: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<u64>,
    pub jobs: Vec<JobEntry>,
    /// The workflow's `concurrency:`, evaluated.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub concurrency: Option<ConcurrencyReq>,
    /// The head commit's subject (its message's first line): a push run's display_title, as on GitHub.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub title: Option<String>,
}

/// A concurrency group to hold (a run at registration, a job before it starts).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConcurrencyReq {
    pub group: String,
    pub cancel_in_progress: bool,
}

/// Where a run or job stands in its concurrency group: `running` (go), `pending` (ask again
/// later), `cancelled` (a newer one replaced it, or the run was cancelled; the gateway has
/// already ended it).
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct ConcurrencyState {
    pub state: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRes {
    pub run_id: u64,
    #[serde(default)]
    pub run_number: u64,
    #[serde(default = "one")]
    pub attempt: u64,
    pub job_ids: BTreeMap<String, u64>,
    #[serde(default)]
    pub secrets: BTreeMap<String, String>,
    #[serde(default)]
    pub cancelled: bool,
    /// With `concurrency` in the request: running, pending or cancelled.
    #[serde(default)]
    pub concurrency: Option<String>,
    /// Where clients reach the host (github.server_url; the API is under /api/v3).
    #[serde(default)]
    pub server_url: Option<String>,
}

fn one() -> u64 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StepStatus {
    pub number: u32,
    pub name: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
}

/// `POST …/dispatches/<id>/jobs/<jobId>`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JobStatus {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    pub steps: Vec<StepStatus>,
    /// `::error`/`::warning`/`::notice` since the last report (masked), GitHub's annotation shape.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub annotations: Vec<Annotation>,
    /// Annotations past the runner's cap since the last report: counted, not sent.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub annotations_dropped: u32,
    /// With the last report of a job run by itself: its outputs, for the repository to plan on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outputs: Option<Map<String, Value>>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// Why a dispatch runs nothing when its commit's workflow files exceed the engine's caps.
pub const WORKFLOWS_TOO_BIG: &str = "The workflow files exceed what githost reads per commit (at most 100 files in .github/workflows, 512 KiB each, 4 MiB in all), so none of them ran. Remove or shrink some and push again.";

/// A check-run annotation (GitHub's checks API field names).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Annotation {
    pub path: String,
    pub start_line: u32,
    pub end_line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_column: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_column: Option<u32>,
    pub annotation_level: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub message: String,
}

/// The reply to a job's status: cancel, and (once, while it runs) the job's GITHUB_TOKEN.
#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct JobReply {
    #[serde(default)]
    pub cancel: bool,
    #[serde(default)]
    pub token: Option<String>,
}

/// `POST …/dispatches/<id>/jobs/<jobId>/artifacts`: start an artifact upload.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactCreate {
    pub name: String,
    pub size: u64,
    pub digest: String,
    pub retention_days: Option<u32>,
    pub overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactCreated {
    pub artifact_id: u64,
    pub upload_id: String,
    /// Bytes per part (every part but the last is exactly this long).
    pub part_size: u64,
    #[serde(default)]
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UploadedPart {
    pub part_number: u32,
    pub etag: String,
}

/// An artifact of a run, as the runner lists them for download.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactInfo {
    pub id: u64,
    pub name: String,
    pub size: u64,
    #[serde(default)]
    pub digest: String,
}

#[derive(Debug, Deserialize)]
struct ArtifactList {
    artifacts: Vec<ArtifactInfo>,
}

/// The cache entry a lookup found (`POST …/dispatches/<id>/jobs/<jobId>/caches/lookup`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CacheHit {
    pub id: u64,
    pub key: String,
    pub scope: String,
    pub size: u64,
    /// The primary key matched exactly (not a restore key's prefix).
    pub exact: bool,
}

#[derive(Debug, Deserialize)]
struct CacheLookup {
    hit: Option<CacheHit>,
}

/// A reserved cache entry (`POST …/dispatches/<id>/jobs/<jobId>/caches`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheReserved {
    pub cache_id: u64,
    pub scope: String,
    pub upload_id: String,
    pub part_size: u64,
}

/// What the runner needs from the gateway. HTTP in production; tests may substitute.
pub trait Gateway: Send + Sync {
    fn artifact_create(&self, repo: &str, job_id: u64, a: &ArtifactCreate) -> Res<ArtifactCreated>;
    fn artifact_part(&self, repo: &str, job_id: u64, artifact_id: u64, upload_id: &str, part: u32, bytes: &[u8]) -> Res<UploadedPart>;
    fn artifact_complete(&self, repo: &str, job_id: u64, artifact_id: u64, upload_id: &str, parts: &[UploadedPart]) -> Res<()>;
    fn artifact_abort(&self, repo: &str, job_id: u64, artifact_id: u64, upload_id: &str) -> Res<()>;
    /// The run's artifacts (every attempt's), newest first.
    fn artifacts(&self, repo: &str, run_id: u64) -> Res<Vec<ArtifactInfo>>;
    /// Stream artifact `id`'s zip into `dest`.
    fn artifact_download(&self, repo: &str, id: u64, dest: &std::path::Path) -> Res<u64>;
    /// actions/cache: the entry `keys` (primary, then restore-key prefixes) find for this job.
    fn cache_lookup(&self, repo: &str, job_id: u64, keys: &[String], version: &str) -> Res<Option<CacheHit>>;
    /// Stream cache entry `id`'s archive into `dest`.
    fn cache_download(&self, repo: &str, job_id: u64, id: u64, dest: &std::path::Path) -> Res<u64>;
    /// Cache entry `id`'s archive, as it comes.
    fn cache_read(&self, repo: &str, job_id: u64, id: u64) -> Res<Box<dyn std::io::Read + Send>>;
    /// Reserve an entry of `size` bytes in this job's own scope (refused: the gateway's reason).
    fn cache_reserve(&self, repo: &str, job_id: u64, key: &str, version: &str, size: u64) -> Res<CacheReserved>;
    fn cache_part(&self, repo: &str, job_id: u64, id: u64, upload_id: &str, part: u32, bytes: &[u8]) -> Res<UploadedPart>;
    fn cache_complete(&self, repo: &str, job_id: u64, id: u64, upload_id: &str, parts: &[UploadedPart]) -> Res<()>;
    fn cache_abort(&self, repo: &str, job_id: u64, id: u64, upload_id: &str) -> Res<()>;
    /// Store job `job_id`'s step summary (markdown, already masked, ≤ 1 MiB).
    fn summary(&self, repo: &str, job_id: u64, markdown: &[u8]) -> Res<()>;
    /// Hold (with `req`) or ask again about (without) a concurrency group for run or job `id`;
    /// `kind` is "runs" or "jobs". Returns running, pending or cancelled.
    fn concurrency(&self, repo: &str, kind: &str, id: u64, req: Option<&ConcurrencyReq>) -> Res<String>;
    /// A commit's workflow files, `(path, content)` sorted, read by the gateway's engine: the
    /// dispatch asks before it fetches anything. Err when they exceed the engine's caps.
    fn workflows(&self, repo: &str, sha: &str) -> Res<Vec<(String, Vec<u8>)>>;
    /// Base URL of `repo`'s smart HTTP (githost's git front), which the dispatch's token reads.
    fn git_base(&self, repo: &str) -> String;
    /// The credential this client sends: the dispatch's token.
    fn secret(&self) -> &str;
    /// The same gateway for dispatch `dispatch_id`, with its `token` as the credential.
    fn scoped(&self, token: &str, dispatch_id: &str) -> std::sync::Arc<dyn Gateway>;
    fn register(&self, req: &RegisterReq) -> Res<RegisterRes>;
    /// The gateway's reply: whether to cancel, and the job's token when it hands one out.
    fn job_status(&self, repo: &str, job_id: u64, s: &JobStatus) -> Res<JobReply>;
    fn log_part(&self, repo: &str, job_id: u64, seq: u32, bytes: &[u8]) -> Res<bool>;
    fn log_whole(&self, repo: &str, job_id: u64, bytes: &[u8]) -> Res<()>;
    /// The dispatch's workflows judged: `keep` are the paths it registers runs for (started, or
    /// shown invalid or failed). githost dropped the queued runs it showed for the rest.
    fn settled(&self, _keep: &[String]) -> Res<()> {
        Ok(())
    }
    /// This runner can't go on with `workflow` (its path), or, with none, with the dispatch:
    /// githost ends what's left of it failed, showing `reason`.
    fn failed(&self, workflow: Option<&str>, reason: &str) -> Res<()>;
}

/// githost's side, over HTTP: `/api/runner/ci/dispatches/<id>/…` on the platform's origin, each
/// call with the dispatch's token as its bearer (api's runner-ops.ts; repo checks the token names
/// this dispatch of this repository). Where githost's wire differs from the runner's own types
/// (registration's job ids, a report's times in milliseconds), this is where they're translated.
#[derive(Clone)]
pub struct Http {
    pub base: String,
    /// Where people and jobs reach githost (`GITHUB_SERVER_URL`): `base`, unless told otherwise.
    pub public: String,
    pub secret: String,
    /// What this client may call for (a dispatch, empty until [`Gateway::scoped`]).
    pub of: Of,
    agent: ureq::Agent,
}

/// What a client's credential is for, and so where its calls go.
#[derive(Debug, Clone, PartialEq)]
pub enum Of {
    /// `/api/runner/ci/dispatches/<id>/…`: all of a dispatch's runs and jobs.
    Dispatch(String),
    /// `/api/runner/ci/jobs/<repoId>/<jobId>/…`: one job.
    Job { repo_id: String, job_id: u64 },
}

/// A registration as githost answers it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registered {
    run_id: u64,
    #[serde(default)]
    run_number: u64,
    #[serde(default = "one")]
    attempt: u64,
    jobs: Vec<RegisteredJob>,
    #[serde(default)]
    cancelled: bool,
    #[serde(default)]
    concurrency: Option<String>,
    /// The run's secrets, opened for this runner alone; left out when it has none.
    #[serde(default)]
    secrets: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisteredJob {
    key: String,
    job_id: u64,
}

/// Milliseconds for githost's report, from the runner's timestamps (left out when unreadable).
fn millis(t: &Option<String>) -> Value {
    t.as_deref().and_then(crate::log::iso_millis).map(Value::from).unwrap_or(Value::Null)
}

/// A job's status as githost's report reads it: times in milliseconds, and annotations in its
/// checks API's own form (the job is its check run).
fn report_of(s: &JobStatus) -> Value {
    let annotations: Vec<Value> = s
        .annotations
        .iter()
        .map(|a| {
            serde_json::json!({
                "path": a.path,
                "startLine": a.start_line,
                "endLine": a.end_line,
                "startColumn": a.start_column,
                "endColumn": a.end_column,
                "level": a.annotation_level,
                "title": a.title,
                "message": a.message,
            })
        })
        .collect();
    let steps: Vec<Value> = s
        .steps
        .iter()
        .map(|st| {
            serde_json::json!({
                "number": st.number,
                "name": st.name,
                "status": st.status,
                "conclusion": st.conclusion,
                "startedAt": millis(&st.started_at),
                "completedAt": millis(&st.completed_at),
            })
        })
        .collect();
    let mut r = serde_json::json!({
        "status": s.status,
        "conclusion": s.conclusion,
        "startedAt": millis(&s.started_at),
        "completedAt": millis(&s.completed_at),
        "steps": steps,
        "annotations": annotations,
    });
    if let Some(o) = &s.outputs {
        r["outputs"] = serde_json::json!(o);
    }
    r
}

impl Http {
    pub fn new(base: &str, secret: &str) -> Http {
        let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(120))).build().into();
        let base = base.trim_end_matches('/').to_string();
        Http { public: base.clone(), base, secret: secret.to_string(), of: Of::Dispatch(String::new()), agent }
    }

    /// The same client, its jobs told that githost is at `url`: a Container calls githost at a name
    /// that means nothing outside it.
    pub fn public(self, url: &str) -> Http {
        Http { public: url.trim_end_matches('/').to_string(), ..self }
    }

    /// The same client for one job alone, with its own credential.
    pub fn for_job(&self, token: &str, repo_id: &str, job_id: u64) -> Http {
        Http { secret: token.to_string(), of: Of::Job { repo_id: repo_id.to_string(), job_id }, ..self.clone() }
    }

    /// Where `rest` is, a path under a dispatch. One job's own calls lose the `jobs/<id>` that its
    /// address already says.
    fn ci(&self, rest: &str) -> String {
        match &self.of {
            Of::Dispatch(id) => format!("{}/api/runner/ci/dispatches/{id}/{rest}", self.base),
            Of::Job { repo_id, job_id } => {
                let own = rest.strip_prefix(&format!("jobs/{job_id}")).map_or(rest, |r| r.trim_start_matches('/'));
                let at = format!("{}/api/runner/ci/jobs/{repo_id}/{job_id}", self.base);
                if own.is_empty() { at } else { format!("{at}/{own}") }
            }
        }
    }

    fn bearer(&self) -> String {
        format!("Bearer {}", self.secret)
    }

    /// A few tries with backoff for transient failures (connection errors, 5xx, 429).
    fn retry<T>(&self, what: &str, mut f: impl FnMut() -> Result<T, ureq::Error>) -> Res<T> {
        let mut delay = Duration::from_millis(500);
        for attempt in 0..4 {
            match f() {
                Ok(v) => return Ok(v),
                Err(ureq::Error::StatusCode(s)) if s < 500 && s != 429 => return Err(format!("{what}: githost answered {s}").into()),
                Err(e) if attempt == 3 => return Err(format!("{what}: {e}").into()),
                Err(_) => {
                    std::thread::sleep(delay);
                    delay *= 2;
                }
            }
        }
        unreachable!()
    }

}

impl Gateway for Http {
    fn git_base(&self, repo: &str) -> String {
        format!("{}/{repo}", self.base)
    }

    fn secret(&self) -> &str {
        &self.secret
    }

    fn scoped(&self, token: &str, dispatch_id: &str) -> std::sync::Arc<dyn Gateway> {
        std::sync::Arc::new(Http { secret: token.to_string(), of: Of::Dispatch(dispatch_id.to_string()), ..self.clone() })
    }

    fn register(&self, req: &RegisterReq) -> Res<RegisterRes> {
        let url = self.ci("runs");
        let mut body = serde_json::json!({
            "workflowPath": req.workflow_path,
            "workflowName": req.workflow_name,
            "jobs": req.jobs,
        });
        // Optional fields are left out when there's none: githost refuses a null title (a
        // workflow_dispatch run has no head commit subject).
        if let Some(t) = &req.title {
            body["title"] = serde_json::json!(t);
        }
        if let Some(c) = &req.concurrency {
            body["concurrency"] = serde_json::to_value(c).unwrap_or_default();
        }
        // A refusal's reason is in its body, and is what the run's reader needs.
        let mut refusal = None;
        let r: Registered = self
            .retry("registering the run", || {
                let mut resp = self.agent.post(&url).config().http_status_as_error(false).build().header("authorization", &self.bearer()).send_json(&body)?;
                if resp.status().is_success() {
                    return resp.body_mut().read_json::<Registered>();
                }
                let status = resp.status().as_u16();
                refusal = resp.body_mut().read_json::<serde_json::Value>().ok().and_then(|v| {
                    let said = v.get("message").or_else(|| v.get("error"))?;
                    said.as_str().map(str::to_string)
                });
                Err(ureq::Error::StatusCode(status))
            })
            .map_err(|e| match &refusal {
                Some(why) => format!("{e}: {why}"),
                None => e.to_string(),
            })?;
        Ok(RegisterRes {
            run_id: r.run_id,
            run_number: r.run_number,
            attempt: r.attempt,
            job_ids: r.jobs.into_iter().map(|j| (j.key, j.job_id)).collect(),
            secrets: r.secrets,
            cancelled: r.cancelled,
            concurrency: r.concurrency,
            server_url: Some(self.public.clone()),
        })
    }

    fn job_status(&self, _repo: &str, job_id: u64, s: &JobStatus) -> Res<JobReply> {
        let url = self.ci(&format!("jobs/{job_id}"));
        let body = report_of(s);
        self.retry("reporting job status", || {
            self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body)?.body_mut().read_json::<JobReply>()
        })
    }

    fn log_part(&self, _repo: &str, job_id: u64, seq: u32, bytes: &[u8]) -> Res<bool> {
        let url = self.ci(&format!("jobs/{job_id}/log/parts/{seq}"));
        // 204; whether to stop comes with the job's next report.
        self.retry("posting a log part", || {
            self.agent
                .post(&url)
                .header("authorization", &self.bearer())
                .header("content-type", "text/plain; charset=utf-8")
                .send(bytes)
                .map(|_| ())
        })?;
        Ok(false)
    }

    fn log_whole(&self, _repo: &str, job_id: u64, bytes: &[u8]) -> Res<()> {
        let url = self.ci(&format!("jobs/{job_id}/log"));
        self.retry("storing the job log", || {
            self.agent.post(&url).header("authorization", &self.bearer()).header("content-type", "text/plain; charset=utf-8").send(bytes).map(|_| ())
        })
    }

    fn artifact_create(&self, _repo: &str, job_id: u64, a: &ArtifactCreate) -> Res<ArtifactCreated> {
        let url = self.ci(&format!("jobs/{job_id}/artifacts"));
        // 4xx answers carry a reason the job log should show.
        let mut resp = self
            .agent
            .post(&url)
            .config()
            .http_status_as_error(false)
            .build()
            .header("authorization", &self.bearer())
            .send_json(a)
            .map_err(|e| format!("starting the artifact upload: {e}"))?;
        if resp.status().is_success() {
            return Ok(resp.body_mut().read_json::<ArtifactCreated>()?);
        }
        let msg = resp.body_mut().read_json::<serde_json::Value>().ok().and_then(|v| v["error"].as_str().map(str::to_string));
        Err(format!("githost refused the artifact ({}): {}", resp.status().as_u16(), msg.unwrap_or_default()).into())
    }

    fn artifact_part(&self, _repo: &str, job_id: u64, artifact_id: u64, upload_id: &str, part: u32, bytes: &[u8]) -> Res<UploadedPart> {
        let url = self.ci(&format!("jobs/{job_id}/artifacts/{artifact_id}/parts/{part}"));
        self.retry("uploading an artifact part", || {
            self.agent
                .put(&url)
                .header("authorization", &self.bearer())
                .header("x-githost-upload-id", upload_id)
                .header("content-type", "application/octet-stream")
                .send(bytes)?
                .body_mut()
                .read_json::<UploadedPart>()
        })
    }

    fn artifact_complete(&self, _repo: &str, job_id: u64, artifact_id: u64, upload_id: &str, parts: &[UploadedPart]) -> Res<()> {
        let url = self.ci(&format!("jobs/{job_id}/artifacts/{artifact_id}/complete"));
        let body = serde_json::json!({"uploadId": upload_id, "parts": parts});
        self.retry("completing the artifact", || self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body).map(|_| ()))
    }

    fn artifact_abort(&self, _repo: &str, job_id: u64, artifact_id: u64, upload_id: &str) -> Res<()> {
        let url = self.ci(&format!("jobs/{job_id}/artifacts/{artifact_id}/abort"));
        let body = serde_json::json!({"uploadId": upload_id});
        self.retry("abandoning the artifact", || self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body).map(|_| ()))
    }

    fn artifacts(&self, _repo: &str, run_id: u64) -> Res<Vec<ArtifactInfo>> {
        let url = self.ci(&format!("runs/{run_id}/artifacts"));
        let l: ArtifactList = self.retry("listing the run's artifacts", || {
            self.agent.get(&url).header("authorization", &self.bearer()).call()?.body_mut().read_json::<ArtifactList>()
        })?;
        Ok(l.artifacts)
    }

    fn artifact_download(&self, _repo: &str, id: u64, dest: &std::path::Path) -> Res<u64> {
        let url = self.ci(&format!("artifacts/{id}/zip"));
        self.retry("downloading the artifact", || {
            let resp = self.agent.get(&url).header("authorization", &self.bearer()).call()?;
            let mut f = std::fs::File::create(dest).map_err(|e| ureq::Error::Io(e))?;
            let n = std::io::copy(&mut resp.into_body().into_reader(), &mut f).map_err(ureq::Error::Io)?;
            Ok(n)
        })
    }

    fn concurrency(&self, _repo: &str, kind: &str, id: u64, req: Option<&ConcurrencyReq>) -> Res<String> {
        let url = self.ci(&format!("{kind}/{id}/concurrency"));
        let body = req.map(|r| serde_json::to_value(r).unwrap_or_default()).unwrap_or_else(|| serde_json::json!({}));
        let s: ConcurrencyState = self.retry("asking about the concurrency group", || {
            self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body)?.body_mut().read_json::<ConcurrencyState>()
        })?;
        Ok(s.state)
    }

    fn failed(&self, workflow: Option<&str>, reason: &str) -> Res<()> {
        let url = self.ci("failed");
        let mut body = serde_json::json!({ "reason": reason });
        if let Some(w) = workflow {
            body["workflow"] = serde_json::json!(w);
        }
        self.retry("reporting the failure", || {
            self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body)?;
            Ok(())
        })
    }

    fn settled(&self, keep: &[String]) -> Res<()> {
        let url = self.ci("settled");
        let body = serde_json::json!({ "workflows": keep });
        self.retry("settling the dispatch's workflows", || {
            self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body)?;
            Ok(())
        })
    }

    fn workflows(&self, _repo: &str, _sha: &str) -> Res<Vec<(String, Vec<u8>)>> {
        #[derive(Deserialize)]
        struct File {
            path: String,
            content: String,
        }
        #[derive(Deserialize)]
        struct Files {
            files: Vec<File>,
            #[serde(default)]
            truncated: bool,
        }
        // The dispatch's own commit: githost reads it, never one the runner names.
        let url = self.ci("workflows");
        let f: Files = self.retry("reading the workflow files", || self.agent.get(&url).header("authorization", &self.bearer()).call()?.body_mut().read_json::<Files>())?;
        if f.truncated {
            return Err(WORKFLOWS_TOO_BIG.into());
        }
        Ok(f.files.into_iter().map(|f| (f.path, f.content.into_bytes())).collect())
    }

    fn cache_lookup(&self, _repo: &str, job_id: u64, keys: &[String], version: &str) -> Res<Option<CacheHit>> {
        let url = self.ci(&format!("jobs/{job_id}/caches/lookup"));
        let body = serde_json::json!({"keys": keys, "version": version});
        let l: CacheLookup = self.retry("looking up the cache", || {
            self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body)?.body_mut().read_json::<CacheLookup>()
        })?;
        Ok(l.hit)
    }

    fn cache_download(&self, _repo: &str, job_id: u64, id: u64, dest: &std::path::Path) -> Res<u64> {
        let url = self.ci(&format!("jobs/{job_id}/caches/{id}"));
        self.retry("downloading the cache", || {
            let resp = self.agent.get(&url).header("authorization", &self.bearer()).call()?;
            let mut f = std::fs::File::create(dest).map_err(ureq::Error::Io)?;
            std::io::copy(&mut resp.into_body().into_reader(), &mut f).map_err(ureq::Error::Io)
        })
    }

    fn cache_read(&self, _repo: &str, job_id: u64, id: u64) -> Res<Box<dyn std::io::Read + Send>> {
        let url = self.ci(&format!("jobs/{job_id}/caches/{id}"));
        let body = self.retry("reading the cache", || Ok(self.agent.get(&url).header("authorization", &self.bearer()).call()?.into_body()))?;
        Ok(Box::new(body.into_reader()))
    }

    fn cache_reserve(&self, _repo: &str, job_id: u64, key: &str, version: &str, size: u64) -> Res<CacheReserved> {
        let url = self.ci(&format!("jobs/{job_id}/caches"));
        let body = serde_json::json!({"key": key, "version": version, "size": size});
        let mut resp = self
            .agent
            .post(&url)
            .config()
            .http_status_as_error(false)
            .build()
            .header("authorization", &self.bearer())
            .send_json(&body)
            .map_err(|e| format!("reserving the cache entry: {e}"))?;
        if resp.status().is_success() {
            return Ok(resp.body_mut().read_json::<CacheReserved>()?);
        }
        let msg = resp.body_mut().read_json::<serde_json::Value>().ok().and_then(|v| v["error"].as_str().map(str::to_string));
        Err(format!("githost refused the cache entry ({}): {}", resp.status().as_u16(), msg.unwrap_or_default()).into())
    }

    fn cache_part(&self, _repo: &str, job_id: u64, id: u64, upload_id: &str, part: u32, bytes: &[u8]) -> Res<UploadedPart> {
        let url = self.ci(&format!("jobs/{job_id}/caches/{id}/parts/{part}"));
        self.retry("uploading a cache part", || {
            self.agent
                .put(&url)
                .header("authorization", &self.bearer())
                .header("x-githost-upload-id", upload_id)
                .header("content-type", "application/octet-stream")
                .send(bytes)?
                .body_mut()
                .read_json::<UploadedPart>()
        })
    }

    fn cache_complete(&self, _repo: &str, job_id: u64, id: u64, upload_id: &str, parts: &[UploadedPart]) -> Res<()> {
        let url = self.ci(&format!("jobs/{job_id}/caches/{id}/complete"));
        let body = serde_json::json!({"uploadId": upload_id, "parts": parts});
        self.retry("completing the cache entry", || self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body).map(|_| ()))
    }

    fn cache_abort(&self, _repo: &str, job_id: u64, id: u64, upload_id: &str) -> Res<()> {
        let url = self.ci(&format!("jobs/{job_id}/caches/{id}/abort"));
        let body = serde_json::json!({"uploadId": upload_id});
        self.retry("abandoning the cache entry", || self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body).map(|_| ()))
    }

    fn summary(&self, _repo: &str, job_id: u64, markdown: &[u8]) -> Res<()> {
        let url = self.ci(&format!("jobs/{job_id}/summary"));
        self.retry("storing the job summary", || {
            self.agent.put(&url).header("authorization", &self.bearer()).header("content-type", "text/markdown; charset=utf-8").send(markdown).map(|_| ())
        })
    }
}
