//! What the runner tells githost about a job, and asks of it: the bodies, and the client for
//! `/api/runner/ci/jobs/<repoId>/<jobId>/…`, the only address it calls besides git's.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::time::Duration;

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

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

/// `POST …`: where the job stands.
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
    /// With the last report: the job's outputs, for the repository to plan on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outputs: Option<Map<String, Value>>,
    /// With a conclusion the runner reached for a reason of its own: a name from githost's one causes
    /// table (packages/lib/src/causes.ts), never free text. The sentence for people is the annotation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<String>,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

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

impl Annotation {
    /// Why a job couldn't run, shown with it as GitHub shows what isn't about a file.
    pub fn failure(why: &str) -> Annotation {
        let message = why.chars().take(1000).collect();
        Annotation {
            path: ".github".into(),
            start_line: 1,
            end_line: 1,
            start_column: None,
            end_column: None,
            annotation_level: "failure".into(),
            title: None,
            message,
        }
    }
}

/// The answer to a job's status: whether to stop.
#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct JobReply {
    #[serde(default)]
    pub cancel: bool,
}

/// `POST …/artifacts`: start an artifact upload.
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

/// The cache entry a lookup found (`POST …/caches/lookup`).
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

/// A reserved cache entry (`POST …/caches`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheReserved {
    pub cache_id: u64,
    pub scope: String,
    pub upload_id: String,
    pub part_size: u64,
}

/// One job's way to githost, with the credential its reports carry. That credential is good for this
/// job alone, whatever address it's sent to.
pub struct Gateway {
    base: String,
    url: String,
    secret: String,
    agent: ureq::Agent,
}

/// Milliseconds for githost's report, from the runner's timestamps (left out when unreadable).
fn millis(t: &Option<String>) -> Value {
    t.as_deref()
        .and_then(crate::log::iso_millis)
        .map(Value::from)
        .unwrap_or(Value::Null)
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
    if let Some(c) = &s.cause {
        r["cause"] = serde_json::json!(c);
    }
    if let Some(o) = &s.outputs {
        r["outputs"] = serde_json::json!(o);
    }
    r
}

impl Gateway {
    pub fn new(base: &str, secret: &str, repo_id: &str, job_id: u64) -> Gateway {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(120)))
            .build()
            .into();
        let base = base.trim_end_matches('/').to_string();
        Gateway {
            url: format!("{base}/api/runner/ci/jobs/{repo_id}/{job_id}"),
            base,
            secret: secret.to_string(),
            agent,
        }
    }

    fn at(&self, rest: &str) -> String {
        format!("{}/{rest}", self.url)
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
                Err(ureq::Error::StatusCode(s)) if s < 500 && s != 429 => {
                    return Err(format!("{what}: githost answered {s}").into());
                }
                Err(e) if attempt == 3 => return Err(format!("{what}: {e}").into()),
                Err(_) => {
                    std::thread::sleep(delay);
                    delay *= 2;
                }
            }
        }
        unreachable!()
    }

    /// The repository's smart HTTP (githost's git front), which the job's GITHUB_TOKEN reads.
    pub fn git_base(&self, repo: &str) -> String {
        format!("{}/{repo}", self.base)
    }

    /// The credential the job's reports carry.
    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// Report where the job stands; the answer says whether to stop.
    pub fn job_status(&self, s: &JobStatus) -> Res<JobReply> {
        let url = self.url.clone();
        let body = report_of(s);
        self.retry("reporting job status", || {
            self.agent
                .post(&url)
                .header("authorization", &self.bearer())
                .send_json(&body)?
                .body_mut()
                .read_json::<JobReply>()
        })
    }

    pub fn log_part(&self, seq: u32, bytes: &[u8]) -> Res<()> {
        let url = self.at(&format!("log/parts/{seq}"));
        // 204; whether to stop comes with the job's next report.
        self.retry("posting a log part", || {
            self.agent
                .post(&url)
                .header("authorization", &self.bearer())
                .header("content-type", "text/plain; charset=utf-8")
                .send(bytes)
                .map(|_| ())
        })
    }

    pub fn log_whole(&self, bytes: &[u8]) -> Res<()> {
        let url = self.at("log");
        self.retry("storing the job log", || {
            self.agent
                .post(&url)
                .header("authorization", &self.bearer())
                .header("content-type", "text/plain; charset=utf-8")
                .send(bytes)
                .map(|_| ())
        })
    }

    pub fn artifact_create(&self, a: &ArtifactCreate) -> Res<ArtifactCreated> {
        let url = self.at("artifacts");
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
        let msg = resp
            .body_mut()
            .read_json::<serde_json::Value>()
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_string));
        Err(format!(
            "githost refused the artifact ({}): {}",
            resp.status().as_u16(),
            msg.unwrap_or_default()
        )
        .into())
    }

    pub fn artifact_part(
        &self,
        artifact_id: u64,
        upload_id: &str,
        part: u32,
        bytes: &[u8],
    ) -> Res<UploadedPart> {
        let url = self.at(&format!("artifacts/{artifact_id}/parts/{part}"));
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

    pub fn artifact_complete(
        &self,
        artifact_id: u64,
        upload_id: &str,
        parts: &[UploadedPart],
    ) -> Res<()> {
        let url = self.at(&format!("artifacts/{artifact_id}/complete"));
        let body = serde_json::json!({"uploadId": upload_id, "parts": parts});
        self.retry("completing the artifact", || {
            self.agent
                .post(&url)
                .header("authorization", &self.bearer())
                .send_json(&body)
                .map(|_| ())
        })
    }

    pub fn artifact_abort(&self, artifact_id: u64, upload_id: &str) -> Res<()> {
        let url = self.at(&format!("artifacts/{artifact_id}/abort"));
        let body = serde_json::json!({"uploadId": upload_id});
        self.retry("abandoning the artifact", || {
            self.agent
                .post(&url)
                .header("authorization", &self.bearer())
                .send_json(&body)
                .map(|_| ())
        })
    }

    /// The run's artifacts (every attempt's), newest first.
    pub fn artifacts(&self, run_id: u64) -> Res<Vec<ArtifactInfo>> {
        let url = self.at(&format!("runs/{run_id}/artifacts"));
        let l: ArtifactList = self.retry("listing the run's artifacts", || {
            self.agent
                .get(&url)
                .header("authorization", &self.bearer())
                .call()?
                .body_mut()
                .read_json::<ArtifactList>()
        })?;
        Ok(l.artifacts)
    }

    /// Stream artifact `id`'s zip into `dest`.
    pub fn artifact_download(&self, id: u64, dest: &std::path::Path) -> Res<u64> {
        let url = self.at(&format!("artifacts/{id}/zip"));
        self.retry("downloading the artifact", || {
            let resp = self
                .agent
                .get(&url)
                .header("authorization", &self.bearer())
                .call()?;
            let mut f = std::fs::File::create(dest).map_err(ureq::Error::Io)?;
            let n = std::io::copy(&mut resp.into_body().into_reader(), &mut f)
                .map_err(ureq::Error::Io)?;
            Ok(n)
        })
    }

    /// actions/cache: the entry `keys` (primary, then restore-key prefixes) find for this job.
    pub fn cache_lookup(&self, keys: &[String], version: &str) -> Res<Option<CacheHit>> {
        let url = self.at("caches/lookup");
        let body = serde_json::json!({"keys": keys, "version": version});
        let l: CacheLookup = self.retry("looking up the cache", || {
            self.agent
                .post(&url)
                .header("authorization", &self.bearer())
                .send_json(&body)?
                .body_mut()
                .read_json::<CacheLookup>()
        })?;
        Ok(l.hit)
    }

    /// Stream cache entry `id`'s archive into `dest`.
    pub fn cache_download(&self, id: u64, dest: &std::path::Path) -> Res<u64> {
        let url = self.at(&format!("caches/{id}"));
        self.retry("downloading the cache", || {
            let resp = self
                .agent
                .get(&url)
                .header("authorization", &self.bearer())
                .call()?;
            let mut f = std::fs::File::create(dest).map_err(ureq::Error::Io)?;
            std::io::copy(&mut resp.into_body().into_reader(), &mut f).map_err(ureq::Error::Io)
        })
    }

    /// Cache entry `id`'s archive, as it comes.
    pub fn cache_read(&self, id: u64) -> Res<Box<dyn std::io::Read + Send>> {
        let url = self.at(&format!("caches/{id}"));
        let body = self.retry("reading the cache", || {
            Ok(self
                .agent
                .get(&url)
                .header("authorization", &self.bearer())
                .call()?
                .into_body())
        })?;
        Ok(Box::new(body.into_reader()))
    }

    /// Reserve an entry of `size` bytes in this job's own scope (refused: githost's reason).
    pub fn cache_reserve(&self, key: &str, version: &str, size: u64) -> Res<CacheReserved> {
        let url = self.at("caches");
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
        let msg = resp
            .body_mut()
            .read_json::<serde_json::Value>()
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_string));
        Err(format!(
            "githost refused the cache entry ({}): {}",
            resp.status().as_u16(),
            msg.unwrap_or_default()
        )
        .into())
    }

    pub fn cache_part(
        &self,
        id: u64,
        upload_id: &str,
        part: u32,
        bytes: &[u8],
    ) -> Res<UploadedPart> {
        let url = self.at(&format!("caches/{id}/parts/{part}"));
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

    pub fn cache_complete(&self, id: u64, upload_id: &str, parts: &[UploadedPart]) -> Res<()> {
        let url = self.at(&format!("caches/{id}/complete"));
        let body = serde_json::json!({"uploadId": upload_id, "parts": parts});
        self.retry("completing the cache entry", || {
            self.agent
                .post(&url)
                .header("authorization", &self.bearer())
                .send_json(&body)
                .map(|_| ())
        })
    }

    pub fn cache_abort(&self, id: u64, upload_id: &str) -> Res<()> {
        let url = self.at(&format!("caches/{id}/abort"));
        let body = serde_json::json!({"uploadId": upload_id});
        self.retry("abandoning the cache entry", || {
            self.agent
                .post(&url)
                .header("authorization", &self.bearer())
                .send_json(&body)
                .map(|_| ())
        })
    }

    /// Store the job's step summary (markdown, already masked, ≤ 1 MiB).
    pub fn summary(&self, markdown: &[u8]) -> Res<()> {
        let url = self.at("summary");
        self.retry("storing the job summary", || {
            self.agent
                .put(&url)
                .header("authorization", &self.bearer())
                .header("content-type", "text/markdown; charset=utf-8")
                .send(markdown)
                .map(|_| ())
        })
    }
}
