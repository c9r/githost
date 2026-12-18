//! One job by itself, as githost hands it over: planned, its secrets chosen and its contexts
//! worked out already (program repo, projects/platform/notebooks/what-runs.md). It knows of no
//! other job. It registers nothing, waits for nothing, and reports only itself; its last report
//! carries its outputs, for the repository to decide what runs next.

use crate::gateway::{Annotation, Gateway, JobStatus};
use crate::git::Objects;
use crate::job::{self, Config, Plan, RunEnv};
use crate::workflow;
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// Limits how many jobs run at once on a machine that runs many.
pub struct Slots {
    free: Mutex<usize>,
    cv: Condvar,
}

impl Slots {
    pub fn new(n: usize) -> Arc<Slots> {
        Arc::new(Slots {
            free: Mutex::new(n.max(1)),
            cv: Condvar::new(),
        })
    }
    /// Take a slot, calling `waiting` every `every` while none is free: a job waiting its turn
    /// still reports, or githost ends it as one whose runner went quiet (10 minutes).
    fn take_reporting(&self, every: Duration, mut waiting: impl FnMut()) {
        let mut f = self.free.lock().unwrap();
        let mut last = Instant::now();
        while *f == 0 {
            f = self.cv.wait_timeout(f, every).unwrap().0;
            if *f == 0 && last.elapsed() >= every {
                drop(f);
                waiting();
                last = Instant::now();
                f = self.free.lock().unwrap();
            }
        }
        *f -= 1;
    }
    fn give(&self) {
        *self.free.lock().unwrap() += 1;
        self.cv.notify_one();
    }
}

/// What every job here is run with.
pub struct Shared {
    pub cfg: Arc<Config>,
    /// githost's address.
    pub gateway: String,
    pub slots: Arc<Slots>,
    /// Cancel flags of the jobs here, by `<repoId>/<jobId>`.
    pub jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

/// `POST /job`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobReq {
    pub repo_id: String,
    pub job_id: u64,
    /// `owner/name`.
    pub repo: String,
    pub sha: String,
    /// The branch checkout puts HEAD on; none leaves it detached.
    #[serde(default)]
    pub branch: Option<String>,
    /// What the job's reports carry as their credential. In a Container it's a placeholder: the
    /// way out puts the real one in its place.
    pub report_token: String,
    pub workflow: Source,
    /// The job's id in the workflow file; its own key and name (a matrix combination's).
    pub job: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub matrix: Map<String, Value>,
    #[serde(default)]
    pub strategy: Value,
    #[serde(default)]
    pub needs: Map<String, Value>,
    pub github: Value,
    #[serde(default)]
    pub inputs: Value,
    #[serde(default)]
    pub vars: Map<String, Value>,
    #[serde(default)]
    pub secrets: BTreeMap<String, String>,
    /// The job has every secret its run may have, because the file doesn't say which it uses.
    #[serde(default)]
    pub all_secrets: bool,
    #[serde(default)]
    pub github_token: Option<String>,
    /// Saved keys the workflow names that its own secrets have too (repo's), said in the log.
    #[serde(default)]
    pub shadowed: Vec<String>,
    /// The job was given every saved key the repository has for it: its workflow reads `secrets` without
    /// naming which (repo's pump, which asked for them all).
    #[serde(default)]
    pub every_key: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Source {
    pub path: String,
    pub source: String,
}

impl JobReq {
    /// Who this job is, among all githost's.
    pub fn id(&self) -> String {
        id(&self.repo_id, self.job_id)
    }

    /// Why this can't be a job githost sent, if it can't: what goes into an address or a path.
    pub fn check(&self) -> Result<(), String> {
        let plain = |s: &str, more: &[u8]| {
            !s.is_empty()
                && !s.contains("..")
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b) || more.contains(&b))
        };
        if !plain(&self.repo_id, b"") || !plain(&self.repo, b"/") {
            return Err("repoId and a valid repo are required".into());
        }
        gix::ObjectId::from_hex(self.sha.as_bytes())
            .map(|_| ())
            .map_err(|_| "sha must be a commit's full id".into())
    }
}

fn id(repo_id: &str, job_id: u64) -> String {
    format!("{repo_id}/{job_id}")
}

/// Stop a job: true if it's here and running.
pub fn cancel(sh: &Shared, repo_id: &str, job_id: u64) -> bool {
    match sh.jobs.lock().unwrap().get(&id(repo_id, job_id)) {
        Some(f) => {
            f.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    }
}

/// List the job as here, so that a cancel finds it: before its sender is told that it was taken.
pub fn take(sh: &Shared, j: &JobReq) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    sh.jobs.lock().unwrap().insert(j.id(), flag.clone());
    flag
}

/// Run a job that was taken (`take`) to its end. Whatever goes wrong is the job's result, and in its log.
pub fn run(sh: &Shared, j: JobReq, flag: Arc<AtomicBool>) {
    let id = j.id();
    let gw = Arc::new(Gateway::new(
        &sh.gateway,
        &j.report_token,
        &j.repo_id,
        j.job_id,
    ));
    // On a machine that runs many jobs, this one waits for its turn and says that it does. A
    // Container has only this one.
    sh.slots
        .take_reporting(sh.cfg.heartbeat, || report(&gw, &j, "queued", None, vec![]));
    let objects = sh.cfg.data.join("jobs").join(job::sanitize(&id));
    let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        match prepare(sh, &gw, &j, &objects) {
            Ok((env, plan)) => {
                job::run(
                    &env,
                    &plan,
                    j.job_id,
                    Value::Object(j.needs.clone()),
                    flag.clone(),
                );
            }
            Err(why) => fail(&gw, &j, &why),
        }
    }));
    if done.is_err() {
        fail(
            &gw,
            &j,
            "githost's runner failed while it ran this job. That's a fault in githost, not in your workflow.",
        );
    }
    sh.slots.give();
    std::fs::remove_dir_all(&objects).ok();
    sh.jobs.lock().unwrap().remove(&id);
}

fn prepare(
    sh: &Shared,
    gw: &Arc<Gateway>,
    j: &JobReq,
    objects: &std::path::Path,
) -> Result<(RunEnv, Plan), String> {
    if let Some(why) = sh.cfg.sandbox.refusal() {
        return Err(why);
    }
    let wf = workflow::parse(&j.workflow.path, &j.workflow.source).map_err(|e| e.to_string())?;
    let at = wf
        .jobs
        .iter()
        .position(|x| x.id == j.job)
        .ok_or_else(|| format!("{} has no job {}", j.workflow.path, j.job))?;
    let sha = gix::ObjectId::from_hex(j.sha.as_bytes()).map_err(|e| e.to_string())?;
    // Code is read with the job's own token, as a step would read it: what `permissions:` allows.
    let credential = j.github_token.clone().unwrap_or_default();
    let env = RunEnv {
        cfg: sh.cfg.clone(),
        gw: gw.clone(),
        repo: j.repo.clone(),
        store: Arc::new(Objects::new(
            gw.git_base(&j.repo),
            credential,
            objects.to_path_buf(),
        )),
        token: j.github_token.clone(),
        all_secrets: j.all_secrets,
        sha,
        branch: j.branch.clone(),
        workflow: Arc::new(wf),
        github: j.github.clone(),
        inputs: j.inputs.clone(),
        secrets: j.secrets.clone(),
        vars: Value::Object(j.vars.clone()),
        shadowed: j.shadowed.clone(),
        every_key: j.every_key,
    };
    let plan = Plan {
        key: j.key.clone(),
        name: j.name.clone(),
        job: at,
        matrix: j.matrix.clone(),
        strategy: j.strategy.clone(),
    };
    Ok((env, plan))
}

fn report(
    gw: &Gateway,
    j: &JobReq,
    status: &str,
    conclusion: Option<&str>,
    annotations: Vec<Annotation>,
) {
    let end = conclusion.map(|_| job::now());
    let st = JobStatus {
        status: status.into(),
        conclusion: conclusion.map(str::to_string),
        started_at: end.clone(),
        completed_at: end,
        steps: vec![],
        annotations,
        annotations_dropped: 0,
        outputs: conclusion.map(|_| Map::new()),
        cause: None,
    };
    if let Err(e) = gw.job_status(&st) {
        eprintln!("runner: job {}: {e}", j.job_id);
    }
}

/// End the job failed before any step, its log saying why. The log goes first: the report ends the
/// credential both are sent with.
fn fail(gw: &Gateway, j: &JobReq, why: &str) {
    let log: String = why
        .lines()
        .map(|l| format!("{} ##[error]{l}\n", job::now()))
        .collect();
    if let Err(e) = gw.log_whole(log.as_bytes()) {
        eprintln!("runner: job {}: {e}", j.job_id);
    }
    report(
        gw,
        j,
        "completed",
        Some("failure"),
        vec![Annotation::failure(why)],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_waiting_for_a_slot_keeps_reporting() {
        let slots = Slots::new(1);
        slots.take_reporting(Duration::from_millis(20), || {
            panic!("a free slot doesn't wait")
        });
        let (s2, calls) = (slots.clone(), Arc::new(Mutex::new(0)));
        let c2 = calls.clone();
        let t = std::thread::spawn(move || {
            s2.take_reporting(Duration::from_millis(20), || *c2.lock().unwrap() += 1)
        });
        std::thread::sleep(Duration::from_millis(150));
        slots.give();
        t.join().unwrap();
        assert!(
            *calls.lock().unwrap() >= 3,
            "reported {} times",
            calls.lock().unwrap()
        );
    }
}
