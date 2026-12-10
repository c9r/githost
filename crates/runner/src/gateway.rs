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
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct JobEntry {
    pub key: String,
    pub name: String,
    pub needs: Vec<String>,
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
}

#[derive(Debug, Deserialize, Default)]
struct CancelReply {
    #[serde(default)]
    cancel: bool,
}

/// What the runner needs from the gateway. HTTP in production; tests may substitute.
pub trait Gateway: Send + Sync {
    /// Base URL of the read-only smart HTTP door for `repo`.
    fn git_base(&self, repo: &str) -> String;
    fn secret(&self) -> &str;
    fn register(&self, req: &RegisterReq) -> Res<RegisterRes>;
    /// Returns true when the gateway asks the runner to cancel.
    fn job_status(&self, repo: &str, job_id: u64, s: &JobStatus) -> Res<bool>;
    fn log_part(&self, repo: &str, job_id: u64, seq: u32, bytes: &[u8]) -> Res<bool>;
    fn log_whole(&self, repo: &str, job_id: u64, bytes: &[u8]) -> Res<()>;
}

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

    fn register(&self, req: &RegisterReq) -> Res<RegisterRes> {
        let url = format!("{}/internal/ci/runs", self.base);
        self.retry("registering the run", || {
            self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(req)?.body_mut().read_json::<RegisterRes>()
        })
    }

    fn job_status(&self, repo: &str, job_id: u64, s: &JobStatus) -> Res<bool> {
        let url = format!("{}/internal/ci/jobs/{repo}/{job_id}", self.base);
        let r: CancelReply = self.retry("reporting job status", || {
            self.agent.post(&url).header("x-githost-secret", &self.secret).send_json(s)?.body_mut().read_json::<CancelReply>()
        })?;
        Ok(r.cancel)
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
}
