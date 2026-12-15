//! The runner ↔ gateway contract (program repo, projects/ci/PLAN.md): request and callback
//! bodies, and the HTTP client for `/internal/ci/...`.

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
    /// This dispatch's token: the runner's only credential for the gateway's /internal/ci routes,
    /// good for this dispatch of this repository alone (the gateway's ci/dispatchtoken.ts).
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

/// `POST /internal/ci/runs`.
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

/// `POST /internal/ci/jobs/<repo>/<jobId>`.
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

#[derive(Debug, Deserialize, Default)]
struct CancelReply {
    #[serde(default)]
    cancel: bool,
}

/// The reply to a job's status: cancel, and (once, while it runs) the job's GITHUB_TOKEN.
#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct JobReply {
    #[serde(default)]
    pub cancel: bool,
    #[serde(default)]
    pub token: Option<String>,
}

/// `POST /internal/ci/artifacts/<repo>/<jobId>`: start an artifact upload.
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

/// The cache entry a lookup found (`POST /internal/ci/caches/<repo>/<jobId>/lookup`).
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

/// A reserved cache entry (`POST /internal/ci/caches/<repo>/<jobId>`).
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
}

/// githost's side, over HTTP: `/api/runner/ci/dispatches/<id>/…` on the platform's origin, each
/// call with the dispatch's token as its bearer (api's runner-ops.ts; repo checks the token names
/// this dispatch of this repository). Where githost's wire differs from the runner's own types
/// (registration's job ids, a report's times in milliseconds), this is where they're translated.
#[derive(Clone)]
pub struct Http {
    pub base: String,
    pub secret: String,
    /// The dispatch this client is for (empty until [`Gateway::scoped`]).
    pub dispatch: String,
    agent: ureq::Agent,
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

/// A job's status as githost's report reads it: times in milliseconds. Annotations aren't sent:
/// githost takes a job's annotations through the checks API, not its report.
fn report_of(s: &JobStatus) -> Value {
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
    serde_json::json!({
        "status": s.status,
        "conclusion": s.conclusion,
        "startedAt": millis(&s.started_at),
        "completedAt": millis(&s.completed_at),
        "steps": steps,
    })
}

impl Http {
    pub fn new(base: &str, secret: &str) -> Http {
        let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(120))).build().into();
        Http { base: base.trim_end_matches('/').to_string(), secret: secret.to_string(), dispatch: String::new(), agent }
    }

    /// `…/api/runner/ci/dispatches/<this dispatch>/<rest>`.
    fn ci(&self, rest: &str) -> String {
        format!("{}/api/runner/ci/dispatches/{}/{rest}", self.base, self.dispatch)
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

    /// What githost doesn't serve the runner yet (artifacts, caches, summaries): said, not tried.
    fn unserved<T>(what: &str) -> Res<T> {
        Err(format!("{what}: githost doesn't take this from the runner yet").into())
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
        std::sync::Arc::new(Http { secret: token.to_string(), dispatch: dispatch_id.to_string(), ..self.clone() })
    }

    fn register(&self, req: &RegisterReq) -> Res<RegisterRes> {
        let url = self.ci("runs");
        let body = serde_json::json!({
            "workflowPath": req.workflow_path,
            "workflowName": req.workflow_name,
            "jobs": req.jobs,
            "title": req.title,
            "concurrency": req.concurrency,
        });
        let r: Registered = self.retry("registering the run", || {
            self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body)?.body_mut().read_json::<Registered>()
        })?;
        Ok(RegisterRes {
            run_id: r.run_id,
            run_number: r.run_number,
            attempt: r.attempt,
            job_ids: r.jobs.into_iter().map(|j| (j.key, j.job_id)).collect(),
            secrets: BTreeMap::new(),
            cancelled: r.cancelled,
            concurrency: r.concurrency,
            server_url: Some(self.base.clone()),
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

    fn artifact_create(&self, _repo: &str, _job_id: u64, _a: &ArtifactCreate) -> Res<ArtifactCreated> {
        Http::unserved("starting the artifact upload")
    }

    fn artifact_part(&self, _repo: &str, _job_id: u64, _artifact_id: u64, _upload_id: &str, _part: u32, _bytes: &[u8]) -> Res<UploadedPart> {
        Http::unserved("uploading an artifact part")
    }

    fn artifact_complete(&self, _repo: &str, _job_id: u64, _artifact_id: u64, _upload_id: &str, _parts: &[UploadedPart]) -> Res<()> {
        Http::unserved("completing the artifact")
    }

    fn artifact_abort(&self, _repo: &str, _job_id: u64, _artifact_id: u64, _upload_id: &str) -> Res<()> {
        Http::unserved("abandoning the artifact")
    }

    fn artifacts(&self, _repo: &str, _run_id: u64) -> Res<Vec<ArtifactInfo>> {
        Http::unserved("listing the run's artifacts")
    }

    fn artifact_download(&self, _repo: &str, _id: u64, _dest: &std::path::Path) -> Res<u64> {
        Http::unserved("downloading the artifact")
    }

    fn concurrency(&self, _repo: &str, kind: &str, id: u64, req: Option<&ConcurrencyReq>) -> Res<String> {
        let url = self.ci(&format!("{kind}/{id}/concurrency"));
        let body = req.map(|r| serde_json::to_value(r).unwrap_or_default()).unwrap_or_else(|| serde_json::json!({}));
        let s: ConcurrencyState = self.retry("asking about the concurrency group", || {
            self.agent.post(&url).header("authorization", &self.bearer()).send_json(&body)?.body_mut().read_json::<ConcurrencyState>()
        })?;
        Ok(s.state)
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

    fn cache_lookup(&self, _repo: &str, _job_id: u64, _keys: &[String], _version: &str) -> Res<Option<CacheHit>> {
        Http::unserved("looking up the cache")
    }

    fn cache_download(&self, _repo: &str, _job_id: u64, _id: u64, _dest: &std::path::Path) -> Res<u64> {
        Http::unserved("downloading the cache")
    }

    fn cache_reserve(&self, _repo: &str, _job_id: u64, _key: &str, _version: &str, _size: u64) -> Res<CacheReserved> {
        Http::unserved("reserving the cache entry")
    }

    fn cache_part(&self, _repo: &str, _job_id: u64, _id: u64, _upload_id: &str, _part: u32, _bytes: &[u8]) -> Res<UploadedPart> {
        Http::unserved("uploading a cache part")
    }

    fn cache_complete(&self, _repo: &str, _job_id: u64, _id: u64, _upload_id: &str, _parts: &[UploadedPart]) -> Res<()> {
        Http::unserved("completing the cache entry")
    }

    fn cache_abort(&self, _repo: &str, _job_id: u64, _id: u64, _upload_id: &str) -> Res<()> {
        Http::unserved("abandoning the cache entry")
    }

    fn summary(&self, _repo: &str, _job_id: u64, _markdown: &[u8]) -> Res<()> {
        Http::unserved("storing the job summary")
    }
}
