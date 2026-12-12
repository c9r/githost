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
    /// Base URL of the read-only smart HTTP door for `repo`.
    fn git_base(&self, repo: &str) -> String;
    /// The credential this client sends: the dispatch's token.
    fn secret(&self) -> &str;
    /// The same gateway with dispatch `token` as the credential.
    fn scoped(&self, token: &str) -> std::sync::Arc<dyn Gateway>;
    fn register(&self, req: &RegisterReq) -> Res<RegisterRes>;
    /// The gateway's reply: whether to cancel, and the job's token when it hands one out.
    fn job_status(&self, repo: &str, job_id: u64, s: &JobStatus) -> Res<JobReply>;
    fn log_part(&self, repo: &str, job_id: u64, seq: u32, bytes: &[u8]) -> Res<bool>;
    fn log_whole(&self, repo: &str, job_id: u64, bytes: &[u8]) -> Res<()>;
}

#[derive(Clone)]
pub struct Http {
    pub base: String,
    pub secret: String,
    agent: ureq::Agent,
}

impl Http {
    pub fn new(base: &str, secret: &str) -> Http {
        let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(120))).build().into();
        Http { base: base.trim_end_matches('/').to_string(), secret: secret.to_string(), agent }
    }

    /// A few tries with backoff for transient failures (connection errors, 5xx, 429).
    fn retry<T>(&self, what: &str, mut f: impl FnMut() -> Result<T, ureq::Error>) -> Res<T> {
        let mut delay = Duration::from_millis(500);
        for attempt in 0..4 {
            match f() {
                Ok(v) => return Ok(v),
                Err(ureq::Error::StatusCode(s)) if s < 500 && s != 429 => return Err(format!("{what}: gateway answered {s}").into()),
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
        format!("{}/internal/ci/git/{repo}", self.base)
    }

    fn secret(&self) -> &str {
        &self.secret
    }

    fn scoped(&self, token: &str) -> std::sync::Arc<dyn Gateway> {
        std::sync::Arc::new(Http { secret: token.to_string(), ..self.clone() })
    }

    fn register(&self, req: &RegisterReq) -> Res<RegisterRes> {
        let url = format!("{}/internal/ci/runs", self.base);
        self.retry("registering the run", || {
            self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(req)?.body_mut().read_json::<RegisterRes>()
        })
    }

    fn job_status(&self, repo: &str, job_id: u64, s: &JobStatus) -> Res<JobReply> {
        let url = format!("{}/internal/ci/jobs/{repo}/{job_id}", self.base);
        self.retry("reporting job status", || {
            self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(s)?.body_mut().read_json::<JobReply>()
        })
    }

    fn log_part(&self, repo: &str, job_id: u64, seq: u32, bytes: &[u8]) -> Res<bool> {
        let url = format!("{}/internal/ci/logs/{repo}/{job_id}/{seq}", self.base);
        let r: CancelReply = self.retry("posting a log part", || {
            self.agent
                .post(&url)
                .header("x-githost-secret", &self.secret)
                .header("content-type", "text/plain; charset=utf-8")
                .send(bytes)?
                .body_mut()
                .read_json::<CancelReply>()
        })?;
        Ok(r.cancel)
    }

    fn log_whole(&self, repo: &str, job_id: u64, bytes: &[u8]) -> Res<()> {
        let url = format!("{}/internal/ci/logs/{repo}/{job_id}", self.base);
        self.retry("storing the job log", || {
            self.agent.put(&url).header("x-githost-secret", &self.secret).header("content-type", "text/plain; charset=utf-8").send(bytes).map(|_| ())
        })
    }

    fn artifact_create(&self, repo: &str, job_id: u64, a: &ArtifactCreate) -> Res<ArtifactCreated> {
        let url = format!("{}/internal/ci/artifacts/{repo}/{job_id}", self.base);
        // 4xx answers carry a reason the job log should show.
        let mut resp = self
            .agent
            .post(&url)
            .config()
            .http_status_as_error(false)
            .build()
            .header("x-githost-secret", &self.secret)
            .send_json(a)
            .map_err(|e| format!("starting the artifact upload: {e}"))?;
        if resp.status().is_success() {
            return Ok(resp.body_mut().read_json::<ArtifactCreated>()?);
        }
        let msg = resp.body_mut().read_json::<serde_json::Value>().ok().and_then(|v| v["error"].as_str().map(str::to_string));
        Err(format!("the gateway refused the artifact ({}): {}", resp.status().as_u16(), msg.unwrap_or_default()).into())
    }

    fn artifact_part(&self, repo: &str, job_id: u64, artifact_id: u64, upload_id: &str, part: u32, bytes: &[u8]) -> Res<UploadedPart> {
        let url = format!("{}/internal/ci/artifacts/{repo}/{job_id}/{artifact_id}/parts/{part}", self.base);
        self.retry("uploading an artifact part", || {
            self.agent
                .put(&url)
                .header("x-githost-secret", &self.secret)
                .header("x-githost-upload-id", upload_id)
                .header("content-type", "application/octet-stream")
                .send(bytes)?
                .body_mut()
                .read_json::<UploadedPart>()
        })
    }

    fn artifact_complete(&self, repo: &str, job_id: u64, artifact_id: u64, upload_id: &str, parts: &[UploadedPart]) -> Res<()> {
        let url = format!("{}/internal/ci/artifacts/{repo}/{job_id}/{artifact_id}/complete", self.base);
        let body = serde_json::json!({"uploadId": upload_id, "parts": parts});
        self.retry("completing the artifact", || self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(&body).map(|_| ()))
    }

    fn artifact_abort(&self, repo: &str, job_id: u64, artifact_id: u64, upload_id: &str) -> Res<()> {
        let url = format!("{}/internal/ci/artifacts/{repo}/{job_id}/{artifact_id}/abort", self.base);
        let body = serde_json::json!({"uploadId": upload_id});
        self.retry("abandoning the artifact", || self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(&body).map(|_| ()))
    }

    fn artifacts(&self, repo: &str, run_id: u64) -> Res<Vec<ArtifactInfo>> {
        let url = format!("{}/internal/ci/artifacts/{repo}/runs/{run_id}", self.base);
        let l: ArtifactList = self.retry("listing the run's artifacts", || {
            self.agent.get(&url).header("x-githost-secret", &self.secret).call()?.body_mut().read_json::<ArtifactList>()
        })?;
        Ok(l.artifacts)
    }

    fn artifact_download(&self, repo: &str, id: u64, dest: &std::path::Path) -> Res<u64> {
        let url = format!("{}/internal/ci/artifacts/{repo}/zip/{id}", self.base);
        self.retry("downloading the artifact", || {
            let resp = self.agent.get(&url).header("x-githost-secret", &self.secret).call()?;
            let mut f = std::fs::File::create(dest).map_err(|e| ureq::Error::Io(e))?;
            let n = std::io::copy(&mut resp.into_body().into_reader(), &mut f).map_err(ureq::Error::Io)?;
            Ok(n)
        })
    }

    fn concurrency(&self, repo: &str, kind: &str, id: u64, req: Option<&ConcurrencyReq>) -> Res<String> {
        let url = format!("{}/internal/ci/concurrency/{repo}/{kind}/{id}", self.base);
        let body = req.map(|r| serde_json::to_value(r).unwrap_or_default()).unwrap_or_else(|| serde_json::json!({}));
        let s: ConcurrencyState = self.retry("asking about the concurrency group", || {
            self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(&body)?.body_mut().read_json::<ConcurrencyState>()
        })?;
        Ok(s.state)
    }

    fn workflows(&self, repo: &str, sha: &str) -> Res<Vec<(String, Vec<u8>)>> {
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
        let url = format!("{}/internal/ci/workflows/{repo}/{sha}", self.base);
        let f: Files = self.retry("reading the workflow files", || self.agent.get(&url).header("x-githost-secret", &self.secret).call()?.body_mut().read_json::<Files>())?;
        if f.truncated {
            return Err(WORKFLOWS_TOO_BIG.into());
        }
        Ok(f.files.into_iter().map(|f| (f.path, f.content.into_bytes())).collect())
    }

    fn cache_lookup(&self, repo: &str, job_id: u64, keys: &[String], version: &str) -> Res<Option<CacheHit>> {
        let url = format!("{}/internal/ci/caches/{repo}/{job_id}/lookup", self.base);
        let body = serde_json::json!({"keys": keys, "version": version});
        let l: CacheLookup = self.retry("looking up the cache", || {
            self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(&body)?.body_mut().read_json::<CacheLookup>()
        })?;
        Ok(l.hit)
    }

    fn cache_download(&self, repo: &str, job_id: u64, id: u64, dest: &std::path::Path) -> Res<u64> {
        let url = format!("{}/internal/ci/caches/{repo}/{job_id}/{id}", self.base);
        self.retry("downloading the cache", || {
            let resp = self.agent.get(&url).header("x-githost-secret", &self.secret).call()?;
            let mut f = std::fs::File::create(dest).map_err(ureq::Error::Io)?;
            std::io::copy(&mut resp.into_body().into_reader(), &mut f).map_err(ureq::Error::Io)
        })
    }

    fn cache_reserve(&self, repo: &str, job_id: u64, key: &str, version: &str, size: u64) -> Res<CacheReserved> {
        let url = format!("{}/internal/ci/caches/{repo}/{job_id}", self.base);
        let body = serde_json::json!({"key": key, "version": version, "size": size});
        let mut resp = self
            .agent
            .post(&url)
            .config()
            .http_status_as_error(false)
            .build()
            .header("x-githost-secret", &self.secret)
            .send_json(&body)
            .map_err(|e| format!("reserving the cache entry: {e}"))?;
        if resp.status().is_success() {
            return Ok(resp.body_mut().read_json::<CacheReserved>()?);
        }
        let msg = resp.body_mut().read_json::<serde_json::Value>().ok().and_then(|v| v["error"].as_str().map(str::to_string));
        Err(format!("the gateway refused the cache entry ({}): {}", resp.status().as_u16(), msg.unwrap_or_default()).into())
    }

    fn cache_part(&self, repo: &str, job_id: u64, id: u64, upload_id: &str, part: u32, bytes: &[u8]) -> Res<UploadedPart> {
        let url = format!("{}/internal/ci/caches/{repo}/{job_id}/{id}/parts/{part}", self.base);
        self.retry("uploading a cache part", || {
            self.agent
                .put(&url)
                .header("x-githost-secret", &self.secret)
                .header("x-githost-upload-id", upload_id)
                .header("content-type", "application/octet-stream")
                .send(bytes)?
                .body_mut()
                .read_json::<UploadedPart>()
        })
    }

    fn cache_complete(&self, repo: &str, job_id: u64, id: u64, upload_id: &str, parts: &[UploadedPart]) -> Res<()> {
        let url = format!("{}/internal/ci/caches/{repo}/{job_id}/{id}/complete", self.base);
        let body = serde_json::json!({"uploadId": upload_id, "parts": parts});
        self.retry("completing the cache entry", || self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(&body).map(|_| ()))
    }

    fn cache_abort(&self, repo: &str, job_id: u64, id: u64, upload_id: &str) -> Res<()> {
        let url = format!("{}/internal/ci/caches/{repo}/{job_id}/{id}/abort", self.base);
        let body = serde_json::json!({"uploadId": upload_id});
        self.retry("abandoning the cache entry", || self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(&body).map(|_| ()))
    }

    fn summary(&self, repo: &str, job_id: u64, markdown: &[u8]) -> Res<()> {
        let url = format!("{}/internal/ci/summaries/{repo}/{job_id}", self.base);
        self.retry("storing the job summary", || {
            self.agent.put(&url).header("x-githost-secret", &self.secret).header("content-type", "text/markdown; charset=utf-8").send(markdown).map(|_| ())
        })
    }
}
