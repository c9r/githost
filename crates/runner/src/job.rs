//! Running one job: a fresh workspace, its steps in order, workflow commands, the
//! GITHUB_ENV / GITHUB_OUTPUT / GITHUB_PATH / GITHUB_STEP_SUMMARY files, the checkout builtin,
//! timeouts and cancellation, status callbacks and the masked log.

use crate::artifact;
use crate::exec::{self, Limits, Sandbox};
use crate::gateway::{
    Annotation, ArtifactCreate, ArtifactCreated, ArtifactInfo, Gateway, JobStatus, StepStatus,
    UploadedPart,
};
use crate::log::{self, JobLog, Masker};
use crate::pulse::Pulse;
use crate::workflow::expr::{self, Scope, Status};
use crate::workflow::{self, Job, StepKind, Workflow};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

mod actions;
mod caches;
mod docker;

/// Runner-wide settings.
pub struct Config {
    pub data: PathBuf,
    pub sandbox: Sandbox,
    pub limits: Limits,
    /// Where published actions come from: GitHub, whose archives' addresses it answers.
    pub actions_url: String,
    /// PATH jobs start with.
    pub path: String,
    pub name: String,
    /// Grace between SIGTERM and SIGKILL.
    pub kill_grace: Duration,
    /// How often a running job's last report is said again, so githost knows it's there.
    pub heartbeat: Duration,
    /// How long the runner's own work may go without moving before the job ends failed, stuck.
    pub stuck: Duration,
}

/// What a job runs with.
pub struct RunEnv {
    pub cfg: Arc<Config>,
    pub gw: Arc<Gateway>,
    pub repo: String,
    /// Where checkout reads the commit from, once a step asks.
    pub store: Arc<crate::git::Objects>,
    /// The job's GITHUB_TOKEN.
    pub token: Option<String>,
    /// Whether `secrets` is everything the run may have, not only what the job's part of the file names.
    pub all_secrets: bool,
    pub sha: gix::ObjectId,
    /// The branch checkout puts HEAD on (push to a branch), else detached.
    pub branch: Option<String>,
    pub workflow: Arc<Workflow>,
    /// The github context, without the per-job fields.
    pub github: Value,
    pub inputs: Value,
    pub secrets: BTreeMap<String, String>,
    /// The `vars` context (the repository's variables as its run began; not masked).
    pub vars: Value,
    /// Saved keys the workflow names that it got from its own secrets instead, which win (keys-lead).
    pub shadowed: Vec<String>,
    /// Whether it was given every saved key, its workflow not saying which (repo's).
    pub every_key: bool,
}

/// One job to run: a workflow job, or one matrix combination of it.
#[derive(Debug, Clone)]
pub struct Plan {
    pub key: String,
    pub name: String,
    pub job: usize,
    pub matrix: Map<String, Value>,
    pub strategy: Value,
}

/// The job's reports. One is sent when what it says changes: a step starts or ends, the job ends.
/// Between them the last is said again every `every` (`said_again`), so githost knows the runner is
/// there (its pump ends a job it hasn't heard from in 15 minutes); githost writes no row for a report
/// that changes nothing (MECHANISMS.md §7). Not past the job's own time, so that work which never
/// ends doesn't keep its container.
///
/// Said again isn't progress. The runner's own work beats `pulse` (the job's thread at each turn of
/// its loops, a checkout's pack as bytes come). Silent for `stuck`, a call of its own never returned:
/// the job ends failed here, cause `machine-stuck`, with the step it was on, instead of looking alive
/// until its time is up (job 2054, #131: 51 minutes said again while nothing moved).
struct Reports {
    gw: Arc<Gateway>,
    cancel: Arc<AtomicBool>,
    last: Arc<std::sync::Mutex<Last>>,
    pulse: Pulse,
}

struct Last {
    at: Instant,
    /// What to say again; none before the first report, or once there's nothing more to say.
    status: Option<JobStatus>,
    /// How long the job may take, and once it's canceled, what's left of it.
    until: Instant,
    canceled: bool,
    over: bool,
}

/// The cause a stuck job ends with: a name in githost's one causes table (packages/lib/src/causes.ts).
pub const STUCK_CAUSE: &str = "machine-stuck";

/// The last report a stuck job sends: failed, its running step with it, and why, naming the step.
fn stuck(last: Option<&JobStatus>, quiet: Duration, at: String) -> JobStatus {
    let mut s = last.cloned().unwrap_or(JobStatus {
        status: String::new(),
        conclusion: None,
        started_at: None,
        completed_at: None,
        steps: Vec::new(),
        annotations: Vec::new(),
        annotations_dropped: 0,
        outputs: None,
        cause: None,
    });
    let mut during = String::new();
    for step in s.steps.iter_mut().filter(|x| x.status == "in_progress") {
        during = format!(" during step {} ({})", step.number, step.name);
        step.status = "completed".into();
        step.conclusion = Some("failure".into());
        step.completed_at = Some(at.clone());
    }
    let quiet = match quiet.as_secs() {
        n if n >= 120 => format!("{} minutes", n / 60),
        n => format!("{n} seconds"),
    };
    s.status = "completed".into();
    s.conclusion = Some("failure".into());
    s.completed_at = Some(at);
    s.annotations = vec![Annotation {
        path: ".github".into(),
        start_line: 1,
        end_line: 1,
        start_column: None,
        end_column: None,
        annotation_level: "failure".into(),
        title: Some("The runner got stuck".into()),
        message: format!(
            "The runner's own work made no progress for {quiet}{during}, so the job ended failed. Re-run it to try again."
        ),
    }];
    s.annotations_dropped = 0;
    s.outputs = None;
    s.cause = Some(STUCK_CAUSE.into());
    s
}

impl Reports {
    fn start(
        gw: Arc<Gateway>,
        every: Duration,
        stuck_after: Duration,
        cancel: Arc<AtomicBool>,
    ) -> Reports {
        let pulse = Pulse::default();
        let r = Reports {
            gw,
            cancel,
            pulse: pulse.clone(),
            last: Arc::new(std::sync::Mutex::new(Last {
                at: Instant::now(),
                status: None,
                until: Instant::now() + Duration::from_secs_f64(MAX_TIMEOUT_MINUTES * 60.0),
                canceled: false,
                over: false,
            })),
        };
        let (gw, cancel, last) = (r.gw.clone(), r.cancel.clone(), r.last.clone());
        std::thread::spawn(move || {
            loop {
                std::thread::sleep((every / 4).min(stuck_after / 4));
                let mut l = last.lock().unwrap_or_else(|e| e.into_inner());
                if l.over {
                    return;
                }
                if !l.canceled && cancel.load(Ordering::Relaxed) {
                    l.canceled = true;
                    l.until = l.until.min(Instant::now() + CANCEL_GRACE);
                }
                if Instant::now() > l.until {
                    continue;
                }
                let quiet = pulse.quiet();
                if quiet >= stuck_after {
                    let s = stuck(l.status.as_ref(), quiet, now());
                    eprintln!("runner: {}", s.annotations[0].message);
                    if let Err(e) = gw.job_status(&s) {
                        eprintln!("runner: a stuck job's end: {e}");
                    }
                    cancel.store(true, Ordering::Relaxed);
                    l.over = true;
                    return;
                }
                if l.at.elapsed() < every {
                    continue;
                }
                if let Some(s) = &l.status
                    && gw.job_status(s).is_ok_and(|r| r.cancel)
                {
                    cancel.store(true, Ordering::Relaxed);
                }
                l.at = Instant::now();
            }
        });
        r
    }

    fn until(&self, deadline: Instant) {
        let mut l = self.last.lock().unwrap_or_else(|e| e.into_inner());
        l.until = l.until.min(deadline);
    }

    fn send(&self, s: &JobStatus) -> crate::gateway::Res<()> {
        let mut l = self.last.lock().unwrap_or_else(|e| e.into_inner());
        if l.over {
            // Ended already (stuck, or its last report): githost has its end, and nothing changes it.
            return Ok(());
        }
        self.pulse.beat();
        l.over = s.status == "completed";
        // What a report says once, it doesn't say again.
        l.status = Some(JobStatus {
            annotations: Vec::new(),
            annotations_dropped: 0,
            outputs: None,
            ..s.clone()
        });
        let r = self.gw.job_status(s);
        l.at = Instant::now();
        if r?.cancel {
            self.cancel.store(true, Ordering::Relaxed);
        }
        Ok(())
    }
}

impl Drop for Reports {
    fn drop(&mut self) {
        self.last.lock().unwrap_or_else(|e| e.into_inner()).over = true;
    }
}

/// The job's live log parts, posted to githost off the step's output loop (log::Poster).
fn gw_sink(gw: &Arc<Gateway>, job_id: u64) -> log::Poster {
    let gw = gw.clone();
    log::Poster::new(Arc::new(move |seq, bytes| {
        gw.log_part(seq, bytes).map_err(|e| {
            eprintln!("runner: job {job_id}: {e}");
            e.to_string()
        })
    }))
}

enum Proc {
    Exited(i32),
    TimedOut,
    Cancelled,
}

struct Runner<'a> {
    env: &'a RunEnv,
    plan: &'a Plan,
    job: &'a Job,
    job_id: u64,
    log: JobLog<log::Poster>,
    steps: Vec<StepStatus>,
    started_at: String,
    reports: Reports,
    cancel: Arc<AtomicBool>,
    root: PathBuf,
    workspace: PathBuf,
    /// The user this job's processes run as, where that isn't the runner's own (exec::Sandbox::job_uid).
    uid: Option<u32>,
    /// Where setup actions keep tools (RUNNER_TOOL_CACHE).
    tools: PathBuf,
    pgids: Vec<u32>,
    /// Set by GITHUB_ENV, carried to later steps.
    added_env: Vec<(String, String)>,
    /// Set by GITHUB_PATH, newest first.
    added_path: Vec<String>,
    step_outputs: Map<String, Value>,
    /// What an action's script saved for its later ones (GITHUB_STATE).
    step_state: Vec<(String, String)>,
    stop_token: Option<String>,
    summary: String,
    steps_ctx: Map<String, Value>,
    failed: bool,
    /// The job's services, and the container its steps run in (docker.rs).
    containers: docker::Containers,
    /// What GitHub's cache library talks to, once an action has run (caches.rs).
    caches: Option<caches::Caches>,
    /// Images Docker actions have pulled or built here.
    images: std::collections::HashSet<String>,
    /// The job's outputs, for its last report.
    outputs: Option<Map<String, Value>>,
    /// When what's left of a canceled job must be done: set as the cancel is first seen, which stops
    /// the step then running. Steps and post steps that ask to run anyway (always()) have until then.
    canceled_until: Option<Instant>,
    /// What steps left to do after the job's last one, in step order.
    posts: Vec<Post>,
    /// The `needs` context.
    needs: Value,
    /// Published actions fetched so far: `owner/repo@ref` and its directory.
    actions: BTreeMap<String, PathBuf>,
    /// The composite action being run, and how deep in others it is.
    frame: Option<actions::Frame>,
    depth: usize,
    /// Annotations not yet reported (sent with the next status), those made in all, and those
    /// past MAX_ANNOTATIONS not yet reported as dropped.
    annotations: Vec<Annotation>,
    annotations_made: usize,
    annotations_dropped: u32,
}

/// How long a canceled job's remaining steps may take in all, those that run anyway (GitHub's figure).
const CANCEL_GRACE: Duration = Duration::from_secs(300);
/// The largest all of a job's outputs may be together.
const OUTPUTS_MAX: usize = 256 << 10;
/// Annotations a job sends at most (the gateway stores up to its own cap and counts the rest).
const MAX_ANNOTATIONS: usize = 1000;
/// Pending annotations that make the runner report at once (the gateway's per-request batch).
const ANNOTATION_BATCH: usize = 50;
/// Longest annotation message sent (GitHub's limit is 64 KB).
const ANNOTATION_MESSAGE_MAX: usize = 4096;
/// How a cut annotation message ends (the whole line is in the job's log).
const ANNOTATION_CUT_MARK: &str = "… (cut at 4096 bytes; the log has it all)";

/// Uploads one part (number, bytes) of a multipart upload.
type PutPart<'a> = dyn Fn(u32, &[u8]) -> Result<UploadedPart, String> + 'a;

/// What a step leaves to do after the job's last one.
enum Post {
    /// actions/cache's save, if the job succeeds.
    Cache(PostSave),
    /// A JavaScript action's post script.
    Action(Box<actions::PostAction>),
}

/// An actions/cache step's save, run as its post step.
struct PostSave {
    name: String,
    key: String,
    paths: String,
    version: String,
}

/// actions/cache's version: its paths and how they're archived, so another set of paths (or
/// another archive format) never restores this one's entry.
pub fn cache_version(paths: &str) -> String {
    use sha2::{Digest, Sha256};
    let lines: Vec<&str> = paths
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let h = Sha256::digest(format!("{}|zip|githost-1", lines.join("|")).as_bytes());
    h.iter().map(|b| format!("{b:02x}")).collect()
}

/// The most read of one of a step's own files (GITHUB_ENV and the rest).
const STEP_FILE_MAX: u64 = 64 << 20;
/// A step's summary is at most this (GitHub's limit); the job's, stored, too.
pub const SUMMARY_STEP_MAX: usize = 1 << 20;
pub const SUMMARY_MAX: usize = 1 << 20;
const SUMMARY_CUT: &str = "\n\n*This summary was truncated at 1 MiB.*\n";

pub fn now() -> String {
    log::timestamp()
}

/// Run one job to completion and report it. Never panics outward; failures become the job's
/// conclusion and its log.
pub fn run(env: &RunEnv, plan: &Plan, job_id: u64, needs: Value, cancel: Arc<AtomicBool>) {
    let job = &env.workflow.jobs[plan.job];
    let mut masker = Masker::new();
    for v in env.secrets.values() {
        masker.add(v);
    }
    // The reports' credential isn't the job's, but if it ever showed in a log line, it's masked.
    masker.add(env.gw.secret());
    if let Some(t) = &env.token {
        masker.add(t);
    }
    let sink = gw_sink(&env.gw, job_id);
    // In a container of its own a job's paths are the same each time, as on GitHub's machines: what it
    // caches may hold them (a Python environment, a build's records).
    let own = matches!(env.cfg.sandbox.kind, exec::Kind::Own);
    let work = if own {
        sanitize(&env.repo)
    } else {
        format!("{}-{job_id}-{}", sanitize(&env.repo), unique())
    };
    let root = env.cfg.data.join("work").join(work);
    let mut r = Runner {
        env,
        plan,
        job,
        job_id,
        log: JobLog::new(sink, masker),
        steps: Vec::new(),
        started_at: now(),
        reports: Reports::start(
            env.gw.clone(),
            env.cfg.heartbeat,
            env.cfg.stuck,
            cancel.clone(),
        ),
        cancel,
        workspace: root.join("workspace"),
        tools: if own {
            PathBuf::from(exec::TOOL_CACHE)
        } else {
            root.join("toolcache")
        },
        root,
        uid: env.cfg.sandbox.job_uid(),
        pgids: Vec::new(),
        added_env: Vec::new(),
        added_path: Vec::new(),
        step_outputs: Map::new(),
        step_state: Vec::new(),
        stop_token: None,
        summary: String::new(),
        steps_ctx: Map::new(),
        failed: false,
        containers: docker::Containers::default(),
        caches: None,
        images: std::collections::HashSet::new(),
        outputs: None,
        canceled_until: None,
        posts: Vec::new(),
        needs: needs.clone(),
        actions: BTreeMap::new(),
        frame: None,
        depth: 0,
        annotations: Vec::new(),
        annotations_made: 0,
        annotations_dropped: 0,
    };
    r.run(needs);
    r.cleanup();
}

fn unique() -> String {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!(
        "{:x}{:x}",
        t & 0xffff_ffff,
        N.fetch_add(1, Ordering::Relaxed)
    )
}

pub fn sanitize(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// The longest a job (or step) runs, whatever `timeout-minutes` says: GitHub's limit for its
/// hosted runners, and the bound on what one job can cost the operator (hardening.md H5).
pub const MAX_TIMEOUT_MINUTES: f64 = 360.0;

fn minutes(v: &Value) -> Option<Duration> {
    let m = expr::to_number(v);
    (m.is_finite() && m > 0.0).then(|| Duration::from_secs_f64(m.min(MAX_TIMEOUT_MINUTES) * 60.0))
}

/// The log line a `timeout-minutes` past MAX_TIMEOUT_MINUTES gets, saying it was lowered; none otherwise.
fn clamp_note(what: &str, v: &Value) -> Option<String> {
    let m = expr::to_number(v);
    (m > MAX_TIMEOUT_MINUTES).then(|| {
        format!("{what}: {m} is over the limit of {MAX_TIMEOUT_MINUTES} minutes; it runs for at most {MAX_TIMEOUT_MINUTES}")
    })
}

/// `NAME=value` lines and `NAME<<DELIM` heredocs, as GITHUB_ENV and GITHUB_OUTPUT hold them.
pub fn parse_kv(s: &str) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::new();
    let mut lines = s.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l));
    while let Some(line) = lines.next() {
        if line.is_empty() {
            continue;
        }
        let eq = line.find('=');
        let hd = line.find("<<");
        match (eq, hd) {
            (_, Some(h)) if eq.is_none_or(|e| h < e) => {
                let name = line[..h].to_string();
                let delim = &line[h + 2..];
                if name.is_empty() || delim.is_empty() {
                    return Err(format!("invalid line {line:?}"));
                }
                let mut val: Vec<&str> = Vec::new();
                let mut closed = false;
                for l in lines.by_ref() {
                    if l == delim {
                        closed = true;
                        break;
                    }
                    val.push(l);
                }
                if !closed {
                    return Err(format!("{name}<<{delim}: no closing {delim:?} line"));
                }
                out.push((name, val.join("\n")));
            }
            (Some(e), _) => {
                if e == 0 {
                    return Err(format!("invalid line {line:?}: no name before '='"));
                }
                out.push((line[..e].to_string(), line[e + 1..].to_string()));
            }
            _ => {
                return Err(format!(
                    "invalid line {line:?}: expected NAME=value or NAME<<DELIMITER"
                ));
            }
        }
    }
    Ok(out)
}

fn unescape_data(s: &str) -> String {
    s.replace("%0D", "\r")
        .replace("%0A", "\n")
        .replace("%25", "%")
}

fn unescape_prop(s: &str) -> String {
    s.replace("%0D", "\r")
        .replace("%0A", "\n")
        .replace("%3A", ":")
        .replace("%2C", ",")
        .replace("%25", "%")
}

impl Runner<'_> {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    /// How long what runs next has: until `deadline`, or once the job is canceled, until its grace ends.
    fn until(&mut self, deadline: Instant) -> Instant {
        if self.canceled_until.is_none() && self.cancelled() {
            self.canceled_until = Some(Instant::now() + CANCEL_GRACE);
        }
        self.canceled_until.map_or(deadline, |c| deadline.min(c))
    }

    fn report(&mut self, status: &str, conclusion: Option<&str>) {
        let s = JobStatus {
            status: status.into(),
            conclusion: conclusion.map(str::to_string),
            started_at: Some(self.started_at.clone()),
            completed_at: (status == "completed").then(now),
            steps: self.steps.clone(),
            annotations: std::mem::take(&mut self.annotations),
            annotations_dropped: std::mem::take(&mut self.annotations_dropped),
            outputs: self.outputs.take(),
            cause: None,
        };
        match self.reports.send(&s) {
            Ok(()) => {}
            Err(e) => {
                eprintln!("runner: job {}: {e}", self.job_id);
                // Not delivered: they go with the next report.
                let JobStatus {
                    annotations,
                    annotations_dropped,
                    ..
                } = s;
                self.annotations.splice(0..0, annotations);
                self.annotations_dropped += annotations_dropped;
            }
        }
    }

    /// The runner's own work moved: its thread is back in one of its loops. Reports aren't sent for
    /// it; the last is said again for the job (Reports).
    fn heartbeat(&mut self) {
        self.reports.pulse.beat();
    }

    fn line(&mut self, s: &str) {
        self.log.line(s);
    }

    fn scope(&self, env_ctx: &Map<String, Value>, needs: &Value, status: Status) -> Scope {
        let mut s = Scope::default();
        let mut github = self.env.github.clone();
        if let Value::Object(g) = &mut github {
            g.insert("job".into(), json!(self.job.id));
            g.insert("workspace".into(), json!(self.workspace.to_string_lossy()));
        }
        s.set("env", Value::Object(env_ctx.clone()));
        s.set("matrix", Value::Object(self.plan.matrix.clone()));
        s.set("strategy", self.plan.strategy.clone());
        s.set("needs", needs.clone());
        s.set("steps", Value::Object(self.steps_ctx.clone()));
        let job_status = if status.cancelled {
            "cancelled"
        } else if status.failed {
            "failure"
        } else {
            "success"
        };
        let mut job = self.containers.context.clone();
        for k in ["container", "services"] {
            job.entry(k).or_insert_with(|| json!({}));
        }
        job.insert("status".into(), json!(job_status));
        s.set("job", Value::Object(job));
        s.set("runner", self.runner_ctx());
        let mut secrets: Map<String, Value> = self
            .env
            .secrets
            .iter()
            .map(|(k, v)| (k.clone(), json!(v)))
            .collect();
        if let Some(t) = &self.env.token {
            secrets.insert("GITHUB_TOKEN".into(), json!(t));
            if let Value::Object(g) = &mut github {
                g.insert("token".into(), json!(t));
            }
        }
        s.set("github", github);
        s.set("secrets", Value::Object(secrets));
        s.set("inputs", self.env.inputs.clone());
        s.set("vars", self.env.vars.clone());
        if let Some(f) = &self.frame {
            f.apply(&mut s);
        }
        s.status = status;
        s
    }

    fn runner_ctx(&self) -> Value {
        json!({
            "name": self.env.cfg.name,
            "os": runner_os(),
            "arch": runner_arch(),
            "temp": self.root.join("tmp").to_string_lossy(),
            "tool_cache": self.tools.to_string_lossy(),
            "environment": "self-hosted",
            "debug": if self.debugging() { "1" } else { "" },
        })
    }

    /// ACTIONS_STEP_DEBUG, a secret or a variable set to true: steps' debug messages are in the log.
    fn debugging(&self) -> bool {
        self.env
            .secrets
            .get("ACTIONS_STEP_DEBUG")
            .is_some_and(|v| v == "true")
            || self.env.vars["ACTIONS_STEP_DEBUG"] == "true"
    }

    fn status(&self) -> Status {
        Status {
            failed: self.failed,
            cancelled: self.cancelled(),
            blocked: false,
        }
    }

    /// Evaluate an env mapping (values are templates; key "" is a whole-map expression).
    fn eval_env(
        &self,
        m: &Map<String, Value>,
        scope: &Scope,
    ) -> Result<Vec<(String, String)>, String> {
        let mut out = Vec::new();
        for (k, v) in m {
            let s = expr::to_string(v);
            if k.is_empty() {
                match expr::eval_template(&s, scope).map_err(|e| e.to_string())? {
                    Value::Object(o) => {
                        out.extend(o.iter().map(|(k, v)| (k.clone(), expr::to_string(v))))
                    }
                    other => {
                        return Err(format!(
                            "env must evaluate to a mapping, got {}",
                            expr::to_json(&other)
                        ));
                    }
                }
            } else {
                out.push((
                    k.clone(),
                    expr::eval_string(&s, scope).map_err(|e| format!("env.{k}: {e}"))?,
                ));
            }
        }
        Ok(out)
    }

    fn run(&mut self, needs: Value) {
        let job = self.job;
        let wf = self.env.workflow.clone();
        // Initial step list.
        let base_scope = self.scope(&Map::new(), &needs, Status::default());
        self.steps = job
            .steps
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let name = s
                    .name
                    .as_ref()
                    .and_then(|n| expr::eval_string(n, &base_scope).ok())
                    .unwrap_or_else(|| s.name.clone().unwrap_or_else(|| s.default_name()));
                StepStatus {
                    number: i as u32 + 1,
                    name: self.log.masker.mask_str(&name),
                    status: "queued".into(),
                    conclusion: None,
                    started_at: None,
                    completed_at: None,
                }
            })
            .collect();
        self.report("in_progress", None);
        self.line(&format!("##[group]Runner {}", self.env.cfg.name));
        let runs_on = expr::eval_deep(&job.runs_on, &base_scope);
        let asked = expr::to_json(runs_on.as_ref().unwrap_or(&job.runs_on));
        self.line(&format!("Machine: {}", machine()));
        self.line(&format!(
            "Job: {} ({}), runs-on: {asked}",
            self.plan.name, self.plan.key
        ));
        self.line(&format!("Workflow: {} at {}", wf.path, self.env.sha));
        self.line(&format!("Sandbox: {}", self.env.cfg.sandbox.describe()));
        if matches!(self.env.cfg.sandbox.kind, crate::exec::Kind::None(_)) {
            self.line("##[warning]This job is not isolated: the runner has no sandbox and was told to run jobs anyway (GITHOST_RUNNER_ALLOW_UNISOLATED=1).");
        }
        if self.env.all_secrets {
            self.line("Secrets: this job was given every secret its run may have, because the workflow doesn't say by name which it uses (toJSON(secrets), or a name worked out as it runs).");
        }
        if self.env.every_key {
            self.line("Saved keys: this job was given every saved key, because the workflow reads secrets without naming them (toJSON(secrets), or a name worked out as it runs).");
        }
        for name in &self.env.shadowed {
            self.line(&format!("Secrets: {name} came from the workflow's secrets; a saved key by that name is there too, and is used once that secret is removed."));
        }
        if !job.ignored.is_empty() {
            self.line(&format!(
                "Ignored (not supported by githost): {}",
                job.ignored.join(", ")
            ));
        }
        self.line("##[endgroup]");

        let fail = |r: &mut Self, msg: &str| {
            r.line(&format!("##[error]{msg}"));
            let msg = r.log.masker.mask_str(msg);
            r.annotations.push(Annotation::failure(&msg));
            for s in r.steps.iter_mut() {
                s.status = "completed".into();
                s.conclusion = Some("skipped".into());
            }
            r.finish("failure", Map::new())
        };
        if let Some(u) = &job.unsupported {
            return fail(self, u);
        }
        // Whether githost has such a machine was the planner's to say, before the job came here.
        if let Err(e) = &runs_on {
            return fail(self, &format!("jobs.{}.runs-on: {e}", job.id));
        }
        if let Err(e) = self.setup_dirs() {
            return fail(self, &format!("could not create the job's workspace: {e}"));
        }

        if let Err(e) = self.fetch_actions(&job.steps, 0) {
            return fail(self, &e);
        }

        // Workflow and job env.
        let scope0 = self.scope(&Map::new(), &needs, self.status());
        let mut base_env: Map<String, Value> = Map::new();
        match self.eval_env(&wf.env, &scope0) {
            Ok(v) => base_env.extend(v.into_iter().map(|(k, v)| (k, json!(v)))),
            Err(e) => return fail(self, &format!("workflow env: {e}")),
        }
        let scope1 = self.scope(&base_env, &needs, self.status());
        match self.eval_env(&job.env, &scope1) {
            Ok(v) => base_env.extend(v.into_iter().map(|(k, v)| (k, json!(v)))),
            Err(e) => return fail(self, &format!("jobs.{}.env: {e}", job.id)),
        }
        let timeout = match &job.timeout_minutes {
            Some(v) => match expr::eval_deep(v, &scope1) {
                Ok(v) => {
                    if let Some(note) = clamp_note(&format!("jobs.{}.timeout-minutes", job.id), &v)
                    {
                        self.line(&note);
                    }
                    minutes(&v).unwrap_or(Duration::from_secs(MAX_TIMEOUT_MINUTES as u64 * 60))
                }
                Err(e) => return fail(self, &format!("timeout-minutes: {e}")),
            },
            None => Duration::from_secs(MAX_TIMEOUT_MINUTES as u64 * 60),
        };
        let deadline = Instant::now() + timeout;
        self.reports.until(deadline);
        let mut timed_out = false;
        if let Err(e) = self.start_containers(&needs, deadline) {
            return fail(self, &e);
        }

        for i in 0..job.steps.len() {
            let step = &job.steps[i];
            let number = i + 1;
            // env context for this step: workflow + job + GITHUB_ENV.
            let mut env_ctx = base_env.clone();
            for (k, v) in &self.added_env {
                env_ctx.insert(k.clone(), json!(v));
            }
            let status = Status {
                failed: self.failed,
                cancelled: self.cancelled() || timed_out,
                blocked: false,
            };
            if status.cancelled {
                self.until(deadline);
            }
            let scope = self.scope(&env_ctx, &needs, status);
            let cond = step.cond.clone().unwrap_or_default();
            let run_it = match expr::parse_condition(&cond).and_then(|e| e.eval(&scope)) {
                Ok(v) => expr::truthy(&v),
                Err(e) => {
                    self.line(&format!("##[error]steps[{i}].if: {e}"));
                    self.failed = true;
                    false
                }
            };
            if let Some(n) = &step.name
                && let Ok(n) = expr::eval_string(n, &scope)
            {
                self.steps[i].name = self.log.masker.mask_str(&n);
            }
            if !run_it || (timed_out && !cond.contains("always()")) {
                self.steps[i].status = "completed".into();
                self.steps[i].conclusion = Some("skipped".into());
                if let Some(id) = &step.id {
                    self.steps_ctx.insert(
                        id.clone(),
                        json!({"outputs": {}, "outcome": "skipped", "conclusion": "skipped"}),
                    );
                }
                continue;
            }
            self.steps[i].status = "in_progress".into();
            self.steps[i].started_at = Some(now());
            self.report("in_progress", None);
            self.step_outputs = Map::new();

            let step_timeout = match &step.timeout_minutes {
                Some(v) => expr::eval_deep(v, &scope).ok().and_then(|v| {
                    if let Some(note) = clamp_note(&format!("steps[{number}].timeout-minutes"), &v)
                    {
                        self.line(&note);
                    }
                    minutes(&v)
                }),
                None => None,
            };
            let step_deadline = step_timeout.map_or(deadline, |t| deadline.min(Instant::now() + t));
            let continue_on_error = match &step.continue_on_error {
                Some(v) => expr::eval_deep(v, &scope)
                    .map(|v| expr::truthy(&v))
                    .unwrap_or(false),
                None => false,
            };
            let outcome = match self.step(number, step, &scope, &env_ctx, step_deadline) {
                Ok(Proc::Exited(0)) => "success",
                Ok(Proc::Exited(code)) => {
                    self.line(&format!(
                        "##[error]Process completed with exit code {code}."
                    ));
                    "failure"
                }
                Ok(Proc::TimedOut) => {
                    if Instant::now() >= deadline {
                        timed_out = true;
                        self.line(&format!("##[error]The job has exceeded its maximum execution time of {} minutes.", timeout.as_secs() / 60));
                    } else {
                        self.line(&format!(
                            "##[error]The step has timed out after {} minutes.",
                            step_timeout.map_or(0, |t| t.as_secs() / 60)
                        ));
                    }
                    "failure"
                }
                Ok(Proc::Cancelled) => {
                    self.line("##[error]The operation was canceled.");
                    "cancelled"
                }
                Err(e) => {
                    self.line(&format!("##[error]{e}"));
                    "failure"
                }
            };
            let conclusion = if outcome == "failure" && continue_on_error {
                "success"
            } else {
                outcome
            };
            if conclusion == "failure" {
                self.failed = true;
            }
            self.steps[i].status = "completed".into();
            self.steps[i].conclusion = Some(conclusion.into());
            self.steps[i].completed_at = Some(now());
            if let Some(id) = &step.id {
                self.steps_ctx.insert(id.clone(), json!({"outputs": self.step_outputs, "outcome": outcome, "conclusion": conclusion}));
            }
            self.report("in_progress", None);
        }

        self.run_posts(&base_env, timed_out, deadline);

        // Job outputs.
        let mut env_ctx = base_env.clone();
        for (k, v) in &self.added_env {
            env_ctx.insert(k.clone(), json!(v));
        }
        let scope = self.scope(&env_ctx, &needs, self.status());
        let mut outputs = Map::new();
        for (name, tpl) in &job.outputs {
            match expr::eval_string(tpl, &scope) {
                Ok(v) => {
                    if self.log.masker.mask_str(&v) != v {
                        self.line(&format!(
                            "##[warning]Skip output '{name}' since it may contain secret."
                        ));
                    } else {
                        outputs.insert(name.clone(), json!(v));
                    }
                }
                Err(e) => self.line(&format!("##[warning]outputs.{name}: {e}")),
            }
        }
        let size: usize = outputs
            .iter()
            .map(|(k, v)| k.len() + v.as_str().map_or(0, str::len))
            .sum();
        if size > OUTPUTS_MAX {
            self.line(&format!("##[error]The job's outputs are {} KiB together; the most is {} KiB. Pass larger results as an artifact.", size.div_ceil(1024), OUTPUTS_MAX >> 10));
            self.failed = true;
            outputs = Map::new();
        }
        self.store_summary();
        let conclusion = if self.cancelled() {
            "cancelled"
        } else if timed_out {
            "timed_out"
        } else if self.failed {
            "failure"
        } else {
            "success"
        };
        self.finish(conclusion, outputs)
    }

    fn finish(&mut self, conclusion: &str, outputs: Map<String, Value>) {
        for s in self.steps.iter_mut() {
            if s.status != "completed" {
                s.status = "completed".into();
                s.conclusion = Some(if conclusion == "cancelled" {
                    "cancelled".into()
                } else {
                    "skipped".into()
                });
            }
        }
        self.kill_all();
        self.caches = None;
        self.stop_containers();
        self.line(&format!("Job finished: {conclusion}"));
        let sink = gw_sink(&self.env.gw, self.job_id);
        let log = std::mem::replace(&mut self.log, JobLog::new(sink, Masker::new()));
        let whole = log.finish();
        if let Err(e) = self.env.gw.log_whole(&whole) {
            eprintln!("runner: job {}: {e}", self.job_id);
        }
        self.outputs = Some(outputs);
        self.report("completed", Some(conclusion));
    }

    /// Make the job's directory, and from here on touch files only as the job's user (act_as):
    /// what's in there is the job's to change, links included, so the runner follows none of it
    /// with more than the job's own rights.
    fn setup_dirs(&self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.root)?;
        if let Some(uid) = self.uid {
            use std::os::unix::fs::PermissionsExt;
            // Open to other users: what a job starts as one (a database, say) can read what it's given.
            std::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(0o755))?;
            std::fs::remove_file(exec::RUNNER_HOME).ok();
            std::os::unix::fs::symlink(self.root.join("home"), exec::RUNNER_HOME)?;
            exec::give(&self.root, uid, uid)?;
            exec::act_as(Some(uid))?;
        }
        for d in ["workspace", "home", "tmp", "files"] {
            std::fs::create_dir_all(self.root.join(d))?;
        }
        std::fs::create_dir_all(&self.tools)?;
        std::fs::write(
            self.root.join("files/event.json"),
            serde_json::to_vec_pretty(&self.env.github["event"]).unwrap_or_default(),
        )?;
        Ok(())
    }

    /// The commit with every file's contents, fetched by the first step that asks: the runner's own
    /// files, so as itself, not as the job's user.
    fn objects(&self, deadline: Instant) -> Result<Arc<crate::git::Store>, String> {
        let act = |uid| exec::act_as(uid).map_err(|e| e.to_string());
        if self.uid.is_some() {
            act(None)?;
        }
        let full = self
            .env
            .store
            .full(&self.env.sha, deadline, &self.reports.pulse)
            .map_err(|e| e.to_string());
        if self.uid.is_some() {
            act(self.uid)?;
        }
        full
    }

    /// Whether the container is this job's own, with nothing in it to keep from the job.
    fn owns_container(&self) -> bool {
        matches!(self.env.cfg.sandbox.kind, exec::Kind::Own)
    }

    fn kill_all(&mut self) {
        for pg in self.pgids.drain(..) {
            exec::signal_group(pg, libc::SIGKILL);
        }
    }

    fn cleanup(&mut self) {
        self.kill_all();
        if self.uid.is_some() {
            exec::act_as(None).ok();
        }
        // A container of the job's own goes with everything in it, and until then costs money.
        if self.owns_container() {
            return;
        }
        if std::fs::remove_dir_all(&self.root).is_err() {
            // Read-only files a job made: make them writable and try again.
            let _ = std::process::Command::new("chmod")
                .args(["-R", "u+w"])
                .arg(&self.root)
                .status();
            std::fs::remove_dir_all(&self.root).ok();
        }
    }

    fn base_process_env(&self, number: usize, step_id: Option<&str>) -> Vec<(String, String)> {
        let g = &self.env.github;
        let gs = |k: &str| expr::to_string(&g[k]);
        let files = self.root.join("files");
        let mut path = self.added_path.clone();
        // Where `cargo install` and `pip install --user` put programs, as GitHub has it.
        path.extend([".local/bin", ".cargo/bin"].map(|d| {
            self.root
                .join("home")
                .join(d)
                .to_string_lossy()
                .into_owned()
        }));
        path.push(self.env.cfg.path.clone());
        let mut v: Vec<(String, String)> = vec![
            ("PATH".into(), path.join(":")),
            (
                "HOME".into(),
                self.root.join("home").to_string_lossy().into(),
            ),
            (
                "TMPDIR".into(),
                self.root.join("tmp").to_string_lossy().into(),
            ),
            ("LANG".into(), "C.UTF-8".into()),
            ("CI".into(), "true".into()),
            ("GITHUB_ACTIONS".into(), "true".into()),
            ("GITHUB_ACTOR".into(), gs("actor")),
            ("GITHUB_TRIGGERING_ACTOR".into(), gs("triggering_actor")),
            ("GITHUB_REPOSITORY".into(), gs("repository")),
            ("GITHUB_REPOSITORY_OWNER".into(), gs("repository_owner")),
            ("GITHUB_EVENT_NAME".into(), gs("event_name")),
            (
                "GITHUB_EVENT_PATH".into(),
                files.join("event.json").to_string_lossy().into(),
            ),
            ("GITHUB_SHA".into(), gs("sha")),
            ("GITHUB_REF".into(), gs("ref")),
            ("GITHUB_REF_NAME".into(), gs("ref_name")),
            ("GITHUB_REF_TYPE".into(), gs("ref_type")),
            ("GITHUB_HEAD_REF".into(), gs("head_ref")),
            ("GITHUB_BASE_REF".into(), gs("base_ref")),
            ("GITHUB_RUN_ID".into(), gs("run_id")),
            ("GITHUB_RUN_NUMBER".into(), gs("run_number")),
            ("GITHUB_RUN_ATTEMPT".into(), gs("run_attempt")),
            ("GITHUB_WORKFLOW".into(), gs("workflow")),
            ("GITHUB_WORKFLOW_REF".into(), gs("workflow_ref")),
            ("GITHUB_SERVER_URL".into(), gs("server_url")),
            ("GITHUB_API_URL".into(), gs("api_url")),
            (
                "GITHUB_GRAPHQL_URL".into(),
                format!("{}/api/graphql", gs("server_url")),
            ),
            ("GH_HOST".into(), authority(&gs("server_url")).into()),
            ("GITHUB_JOB".into(), self.job.id.clone()),
            (
                "GITHUB_ACTION".into(),
                step_id.map_or_else(|| format!("__run_{number}"), str::to_string),
            ),
            (
                "GITHUB_WORKSPACE".into(),
                self.workspace.to_string_lossy().into(),
            ),
            (
                "GITHUB_ENV".into(),
                files.join("env").to_string_lossy().into(),
            ),
            (
                "GITHUB_OUTPUT".into(),
                files.join("output").to_string_lossy().into(),
            ),
            (
                "GITHUB_PATH".into(),
                files.join("path").to_string_lossy().into(),
            ),
            (
                "GITHUB_STATE".into(),
                files.join("state").to_string_lossy().into(),
            ),
            (
                "GITHUB_STEP_SUMMARY".into(),
                files.join("summary").to_string_lossy().into(),
            ),
            ("RUNNER_OS".into(), runner_os().into()),
            ("RUNNER_ARCH".into(), runner_arch().into()),
            ("RUNNER_NAME".into(), self.env.cfg.name.clone()),
            (
                "RUNNER_TEMP".into(),
                self.root.join("tmp").to_string_lossy().into(),
            ),
            (
                "RUNNER_TOOL_CACHE".into(),
                self.tools.to_string_lossy().into(),
            ),
            (
                "AGENT_TOOLSDIRECTORY".into(),
                self.tools.to_string_lossy().into(),
            ),
            ("RUNNER_ENVIRONMENT".into(), "self-hosted".into()),
        ];
        // A step's commits are the run's actor's (githost's commit identity): without these, git in
        // the step's private HOME has no identity, or takes the machine's. A workflow's env wins.
        v.extend(git_identity_env(&gs("actor"), &gs("server_url")));
        if self.debugging() {
            v.push(("RUNNER_DEBUG".into(), "1".into()));
        }
        // ImageOS: some setup actions pick their downloads by it (the image sets it).
        for k in ["USER", "LOGNAME", "ImageOS"] {
            if self.owns_container() && k != "ImageOS" {
                v.push((k.into(), "runner".into()));
            } else if let Ok(u) = std::env::var(k) {
                v.push((k.into(), u));
            }
        }
        // What githost names for its steps: where a saved key is used, the variables by which programs
        // trust its key door's certificate (apps/engine/src/agent-keys.ts TRUST_ENV). A workflow's env wins.
        v.extend(passed_env(
            std::env::var("GITHOST_PASS_ENV").ok().as_deref(),
            |k| std::env::var(k).ok(),
        ));
        v
    }

    /// Run one step. Errors are the step's failure message.
    fn step(
        &mut self,
        number: usize,
        step: &workflow::Step,
        scope: &Scope,
        env_ctx: &Map<String, Value>,
        deadline: Instant,
    ) -> Result<Proc, String> {
        let step_env = self.eval_env(&step.env, scope)?;
        match &step.kind {
            StepKind::Uses { action, with } => {
                let with = expr::eval_deep(&Value::Object(with.clone()), scope)
                    .map_err(|e| format!("with: {e}"))?;
                let builtin = match workflow::builtin(action) {
                    Some(workflow::Builtin::Checkout) if !self.can_checkout(&with) => None,
                    b => b,
                };
                let Some(builtin) = builtin else {
                    return self.action(
                        action, number, step, &with, scope, env_ctx, step_env, deadline,
                    );
                };
                match builtin {
                    workflow::Builtin::Checkout => {
                        let deadline = self.until(deadline);
                        self.checkout(action, &with, deadline)?
                    }
                    workflow::Builtin::Upload => self.upload_artifact(action, number, &with)?,
                    workflow::Builtin::Download => self.download_artifact(action, &with)?,
                    workflow::Builtin::Cache
                    | workflow::Builtin::CacheRestore
                    | workflow::Builtin::CacheSave => {
                        let name = step
                            .name
                            .as_ref()
                            .and_then(|n| expr::eval_string(n, scope).ok())
                            .unwrap_or_else(|| format!("Run {action}"));
                        self.cache(action, builtin, number, &name, &with)?
                    }
                }
                Ok(Proc::Exited(0))
            }
            StepKind::Run {
                script,
                shell,
                working_directory,
            } => {
                let script = expr::eval_string(script, scope).map_err(|e| format!("run: {e}"))?;
                // `defaults:` is the workflow's own steps', not an action's.
                let defaults: &[&workflow::RunDefaults] = if self.frame.is_some() {
                    &[]
                } else {
                    &[&self.job.defaults, &self.env.workflow.defaults]
                };
                let shell = shell
                    .clone()
                    .or_else(|| defaults.iter().find_map(|d| d.shell.clone()));
                let wd = working_directory
                    .clone()
                    .or_else(|| defaults.iter().find_map(|d| d.working_directory.clone()));
                let wd = match wd {
                    Some(w) => {
                        let w = expr::eval_string(&w, scope)
                            .map_err(|e| format!("working-directory: {e}"))?;
                        let p = self.workspace.join(&w);
                        if !p.is_dir() {
                            return Err(format!(
                                "working-directory {w} doesn't exist in the workspace"
                            ));
                        }
                        p
                    }
                    None => self.workspace.clone(),
                };
                let file = self.root.join("tmp").join(format!("step-{number}.sh"));
                std::fs::write(&file, &script).map_err(|e| e.to_string())?;
                // In the job's container, programs are the container's to find.
                let inside = self.containers.own.is_some();
                let find = |n: &str| {
                    if inside {
                        Some(n.to_string())
                    } else {
                        self.find(n)
                    }
                };
                let f = file.to_string_lossy().to_string();
                let (argv, shown): (Vec<String>, String) = match shell.as_deref() {
                    Some("bash") => {
                        let b = find("bash")
                            .ok_or("bash isn't installed on this runner; use shell: sh")?;
                        (
                            vec![
                                b.clone(),
                                "--noprofile".into(),
                                "--norc".into(),
                                "-eo".into(),
                                "pipefail".into(),
                                f,
                            ],
                            format!("{b} --noprofile --norc -eo pipefail {{0}}"),
                        )
                    }
                    Some("sh") => {
                        let s = find("sh").unwrap_or_else(|| "/bin/sh".into());
                        (vec![s.clone(), "-e".into(), f], format!("{s} -e {{0}}"))
                    }
                    // Any other is a command line with {0} where the script goes, or a program's name.
                    Some(other) => {
                        let line = match other {
                            "python" => "python3 {0}",
                            "pwsh" | "powershell" => "pwsh -command . '{0}'",
                            o if o.contains("{0}") => o,
                            o => {
                                return Err(format!(
                                    "shell: {o} isn't one githost's runner knows: use bash, sh, python, or a command with {{0}} where the script's path goes"
                                ));
                            }
                        };
                        let mut argv: Vec<String> = line
                            .split_whitespace()
                            .map(|w| w.replace("{0}", &f))
                            .collect();
                        // From the job's PATH, so that what a setup action installed is the one used.
                        let own = self
                            .added_path
                            .iter()
                            .map(|d| Path::new(d).join(&argv[0]))
                            .find(|p| !inside && p.is_file())
                            .map(|p| p.to_string_lossy().into_owned());
                        argv[0] = own.or_else(|| find(&argv[0])).ok_or_else(|| {
                            format!("shell: {other}: {} isn't installed on this runner", argv[0])
                        })?;
                        (argv, line.to_string())
                    }
                    None => match find("bash").filter(|_| !inside) {
                        Some(b) => (vec![b.clone(), "-e".into(), f], format!("{b} -e {{0}}")),
                        None => (vec!["sh".into(), "-e".into(), f], "sh -e {0}".into()),
                    },
                };
                let first = script
                    .lines()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("")
                    .to_string();
                self.line(&format!("##[group]Run {first}"));
                for l in script.lines() {
                    self.line(l);
                }
                self.line(&format!("shell: {shown}"));
                if !step_env.is_empty() {
                    self.line("env:");
                    for (k, v) in &step_env {
                        self.line(&format!("  {k}: {v}"));
                    }
                }
                self.line("##[endgroup]");
                self.reset_files()?;
                let penv = self.process_env(number, step.id.as_deref(), env_ctx, step_env);
                let argv = self.enter(argv, &wd, &penv);
                let res = self.process(&argv, &wd, &penv, deadline);
                self.read_files();
                res
            }
        }
    }

    /// A program on the PATH jobs start with, or the runner's own.
    fn find(&self, name: &str) -> Option<String> {
        let own = std::env::var("PATH").unwrap_or_default();
        std::env::split_paths(&self.env.cfg.path)
            .chain(std::env::split_paths(&own))
            .map(|d| d.join(name))
            .find(|p| p.is_file())
            .map(|p| p.to_string_lossy().into_owned())
    }

    /// Empty files for the next process to write its env, outputs, path, state and summary to.
    fn reset_files(&self) -> Result<(), String> {
        for n in ["env", "output", "path", "state", "summary"] {
            std::fs::write(self.root.join("files").join(n), b"")
                .map_err(|e| format!("could not reset GITHUB_{}: {e}", n.to_uppercase()))?;
        }
        Ok(())
    }

    fn read_files(&mut self) {
        let files = self.root.join("files");
        let read = |n: &str| exec::read_regular(&files.join(n), STEP_FILE_MAX).unwrap_or_default();
        match parse_kv(&read("env")) {
            Ok(kv) => {
                for (k, v) in kv {
                    if k.starts_with("GITHUB_") || k.starts_with("RUNNER_") || k == "NODE_OPTIONS" {
                        self.line(&format!("##[warning]GITHUB_ENV can't set {k}; ignored."));
                        continue;
                    }
                    self.added_env.retain(|e| e.0 != k);
                    self.added_env.push((k, v));
                }
            }
            Err(e) => self.line(&format!("##[error]GITHUB_ENV: {e}")),
        }
        match parse_kv(&read("output")) {
            Ok(kv) => {
                for (k, v) in kv {
                    self.step_outputs.insert(k, json!(v));
                }
            }
            Err(e) => self.line(&format!("##[error]GITHUB_OUTPUT: {e}")),
        }
        match parse_kv(&read("state")) {
            Ok(kv) => self.step_state.extend(kv),
            Err(e) => self.line(&format!("##[error]GITHUB_STATE: {e}")),
        }
        for p in read("path")
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
        {
            self.added_path.insert(0, p.to_string());
        }
        let s = read("summary");
        if !s.is_empty() {
            if s.len() > SUMMARY_STEP_MAX {
                self.line(&format!("##[warning]This step's summary is {} KiB; a step's summary is at most 1 MiB, so it wasn't kept.", s.len() >> 10));
                return;
            }
            self.summary.push_str(&s);
            if !self.summary.ends_with('\n') {
                self.summary.push('\n');
            }
        }
    }

    fn process(
        &mut self,
        argv: &[String],
        cwd: &Path,
        env: &[(String, String)],
        deadline: Instant,
    ) -> Result<Proc, String> {
        // A cancel already seen has stopped its step; this one runs in the time that's left.
        let cancel_seen = self.canceled_until.is_some();
        let deadline = self.until(deadline);
        if !cancel_seen && self.canceled_until.is_some() {
            return Ok(Proc::Cancelled);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        let limits = Limits {
            cpu_secs: remaining.as_secs().max(1) + 60,
            ..self.env.cfg.limits
        };
        let mut child = exec::spawn(argv, cwd, env, limits, self.uid)
            .map_err(|e| format!("could not start {}: {e}", argv[0]))?;
        self.pgids.push(child.id());
        let (tx, rx) = mpsc::channel::<(usize, Option<Vec<u8>>)>();
        let pipes: Vec<Box<dyn Read + Send>> = vec![
            Box::new(child.stdout.take().expect("stdout")),
            Box::new(child.stderr.take().expect("stderr")),
        ];
        for (i, mut p) in pipes.into_iter().enumerate() {
            let tx = tx.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match p.read(&mut buf) {
                        Ok(0) | Err(_) => {
                            tx.send((i, None)).ok();
                            return;
                        }
                        Ok(n) => {
                            if tx.send((i, Some(buf[..n].to_vec()))).is_err() {
                                return;
                            }
                        }
                    }
                }
            });
        }
        drop(tx);
        let mut partial: [Vec<u8>; 2] = [Vec::new(), Vec::new()];
        let mut open = 2;
        let mut exited: Option<(Proc, Instant)> = None;
        loop {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok((i, Some(d))) => {
                    partial[i].extend_from_slice(&d);
                    while let Some(nl) = partial[i].iter().position(|&b| b == b'\n') {
                        let line: Vec<u8> = partial[i].drain(..=nl).collect();
                        self.handle_line(&line[..line.len() - 1]);
                    }
                    if partial[i].len() > 16 * 1024 {
                        let chunk = std::mem::take(&mut partial[i]);
                        self.handle_line(&chunk);
                    }
                }
                Ok((i, None)) => {
                    open -= 1;
                    if !partial[i].is_empty() {
                        let chunk = std::mem::take(&mut partial[i]);
                        self.handle_line(&chunk);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => open = 0,
            }
            if exited.is_none() {
                if let Ok(Some(st)) = child.try_wait() {
                    exited = Some((Proc::Exited(exit_code(st)), Instant::now()));
                } else if Instant::now() >= deadline {
                    exec::kill_group(&mut child, self.env.cfg.kill_grace);
                    exited = Some((Proc::TimedOut, Instant::now()));
                } else if !cancel_seen && self.cancelled() {
                    self.until(deadline);
                    exec::kill_group(&mut child, self.env.cfg.kill_grace);
                    exited = Some((Proc::Cancelled, Instant::now()));
                }
            }
            if let Some((_, at)) = &exited {
                // Background processes may hold the pipes open; don't wait on them for long.
                if open == 0 || at.elapsed() > Duration::from_secs(2) {
                    break;
                }
            }
            self.log.tick();
            self.heartbeat();
        }
        for part in &mut partial {
            if !part.is_empty() {
                let chunk = std::mem::take(part);
                self.handle_line(&chunk);
            }
        }
        Ok(exited.map(|e| e.0).unwrap_or(Proc::Exited(-1)))
    }

    /// One line of a step's output: a workflow command, or log text.
    fn handle_line(&mut self, raw: &[u8]) {
        let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
        let text = String::from_utf8_lossy(raw).to_string();
        if let Some(tok) = &self.stop_token {
            if text.trim() == format!("::{tok}::") {
                self.stop_token = None;
            } else {
                self.line(&text);
            }
            return;
        }
        if text.starts_with("##[add-matcher]") || text.starts_with("##[remove-matcher") {
            return;
        }
        let Some(rest) = text.trim_start().strip_prefix("::") else {
            self.line(&text);
            return;
        };
        let Some(end) = rest.find("::") else {
            self.line(&text);
            return;
        };
        let (head, data) = (&rest[..end], &rest[end + 2..]);
        let (cmd, props) = head.split_once(' ').unwrap_or((head, ""));
        let prop = |name: &str| -> Option<String> {
            props
                .split(',')
                .filter_map(|p| p.split_once('='))
                .find(|(k, _)| k.trim() == name)
                .map(|(_, v)| unescape_prop(v.trim()))
        };
        match cmd {
            "add-mask" => {
                let v = unescape_data(data);
                self.log.masker.add(&v);
            }
            "set-output" => match prop("name") {
                Some(n) => {
                    self.step_outputs.insert(n, json!(unescape_data(data)));
                    self.line("##[warning]The set-output command is deprecated; write to $GITHUB_OUTPUT instead.");
                }
                None => self.line("##[error]set-output needs name=..."),
            },
            "stop-commands" => self.stop_token = Some(data.to_string()),
            "group" => self.line(&format!("##[group]{}", unescape_data(data))),
            "endgroup" => self.line("##[endgroup]"),
            // Shown only when someone turned debugging on (a secret or variable), as on GitHub.
            "debug" => {
                if self.debugging() {
                    self.line(&format!("##[debug]{}", unescape_data(data)));
                }
            }
            "error" | "warning" | "notice" => {
                self.annotate(cmd, &prop, data);
                let mut loc = String::new();
                if let Some(f) = prop("file") {
                    loc = f.to_string();
                    if let Some(l) = prop("line") {
                        loc.push_str(&format!(":{l}"));
                    }
                    loc.push_str(": ");
                }
                if let Some(t) = prop("title") {
                    loc.push_str(&format!("{t}: "));
                }
                self.line(&format!("##[{cmd}]{loc}{}", unescape_data(data)));
            }
            "set-env" | "add-path" => self.line(&format!("##[error]The `{cmd}` command is disabled. Use $GITHUB_ENV or $GITHUB_PATH files instead.")),
            "save-state" => {
                if let Some(n) = prop("name") {
                    self.step_state.push((n, unescape_data(data)));
                }
            }
            // Problem matchers aren't applied yet; the command isn't output.
            "echo" | "add-matcher" | "remove-matcher" => {}
            _ => self.line(&text),
        }
    }

    /// An `::error`/`::warning`/`::notice` as an annotation on the job's check run: masked like the
    /// log, its file relative to the workspace (GitHub's `.github` when it names none), reported
    /// with the next status, at once when a batch is full.
    fn annotate(&mut self, cmd: &str, prop: &dyn Fn(&str) -> Option<String>, data: &str) {
        self.annotations_made += 1;
        if self.annotations_made > MAX_ANNOTATIONS {
            self.annotations_dropped += 1;
            return;
        }
        let num = |k: &str| {
            prop(k)
                .and_then(|v| v.trim().parse::<u32>().ok())
                .filter(|&n| n > 0)
        };
        let mask = |s: &str| self.log.masker.mask_str(s);
        let ws = self.workspace.to_string_lossy().into_owned();
        let path = match prop("file").map(|f| f.trim().replace('\\', "/")) {
            Some(f) if !f.is_empty() => {
                let rel = f
                    .strip_prefix(&format!("{ws}/"))
                    .unwrap_or(&f)
                    .trim_start_matches("./")
                    .to_string();
                // githost's checks take paths of at most 1024 characters.
                mask(&rel).chars().take(1024).collect()
            }
            _ => ".github".into(),
        };
        let start = num("line").unwrap_or(1);
        let end = num("endLine").filter(|&e| e >= start).unwrap_or(start);
        let one_line = start == end;
        let col = num("col").filter(|_| one_line);
        let end_col = num("endColumn").filter(|_| one_line);
        let mut message = mask(&unescape_data(data));
        if message.len() > ANNOTATION_MESSAGE_MAX {
            let mut cut = ANNOTATION_MESSAGE_MAX - ANNOTATION_CUT_MARK.len();
            while !message.is_char_boundary(cut) {
                cut -= 1;
            }
            message.truncate(cut);
            message.push_str(ANNOTATION_CUT_MARK);
        }
        if message.is_empty() {
            message = cmd.into();
        }
        let title = prop("title")
            .map(|t| mask(&t))
            .filter(|t| !t.is_empty())
            .map(|t| t.chars().take(255).collect());
        let level = match cmd {
            "error" => "failure",
            l => l,
        };
        self.annotations.push(Annotation {
            path,
            start_line: start,
            end_line: end,
            start_column: col,
            end_column: end_col,
            annotation_level: level.into(),
            title,
            message,
        });
        if self.annotations.len() >= ANNOTATION_BATCH {
            self.report("in_progress", None);
        }
    }

    /// The job's step summaries, masked and capped, to the gateway (our job JSON's `summary_url`).
    fn store_summary(&mut self) {
        let s = std::mem::take(&mut self.summary);
        if s.is_empty() {
            return;
        }
        let mut m = self.log.masker.mask_str(&s);
        if m.len() > SUMMARY_MAX {
            let mut cut = SUMMARY_MAX - SUMMARY_CUT.len();
            while !m.is_char_boundary(cut) {
                cut -= 1;
            }
            m.truncate(cut);
            m.push_str(SUMMARY_CUT);
        }
        match self.env.gw.summary(m.as_bytes()) {
            Ok(()) => self.line(&format!("Job summary stored ({} bytes)", m.len())),
            Err(e) => self.line(&format!("##[warning]Could not store the job summary: {e}")),
        }
    }

    fn with_str(with: &Value, k: &str) -> Option<String> {
        with.get(k)
            .filter(|v| !v.is_null())
            .map(expr::to_string)
            .filter(|s| !s.is_empty())
    }

    fn with_bool(with: &Value, k: &str, default: bool) -> bool {
        match with.get(k) {
            None | Some(Value::Null) => default,
            Some(Value::Bool(b)) => *b,
            Some(v) => expr::to_string(v).eq_ignore_ascii_case("true"),
        }
    }

    fn run_id(&self) -> Result<u64, String> {
        expr::to_string(&self.env.github["run_id"])
            .parse()
            .map_err(|_| "this job has no run id".to_string())
    }

    /// `actions/upload-artifact`: zip the selected files and upload them in parts.
    fn upload_artifact(&mut self, action: &str, number: usize, with: &Value) -> Result<(), String> {
        self.line(&format!("##[group]Run {action} (githost builtin)"));
        let r = self.upload_inner(number, with);
        self.line("##[endgroup]");
        r
    }

    fn upload_inner(&mut self, number: usize, with: &Value) -> Result<(), String> {
        let name = Self::with_str(with, "name").unwrap_or_else(|| "artifact".into());
        artifact::valid_name(&name)?;
        let paths =
            Self::with_str(with, "path").ok_or("actions/upload-artifact: with.path is required")?;
        let if_none = Self::with_str(with, "if-no-files-found").unwrap_or_else(|| "warn".into());
        if !matches!(if_none.as_str(), "warn" | "error" | "ignore") {
            return Err(format!(
                "if-no-files-found must be warn, error or ignore, not {if_none:?}"
            ));
        }
        let retention = match Self::with_str(with, "retention-days") {
            None => None,
            Some(v) => match v.parse::<u32>() {
                Ok(0) => None,
                Ok(d) if d <= 90 => Some(d),
                _ => return Err(format!("retention-days must be 1 to 90, not {v:?}")),
            },
        };
        let level = match Self::with_str(with, "compression-level") {
            None => 6,
            Some(v) => v
                .parse::<u32>()
                .ok()
                .filter(|l| *l <= 9)
                .ok_or_else(|| format!("compression-level must be 0 to 9, not {v:?}"))?,
        };
        let overwrite = Self::with_bool(with, "overwrite", false);
        let hidden = Self::with_bool(with, "include-hidden-files", false);
        for k in with
            .as_object()
            .map(|m| m.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default()
        {
            if !matches!(
                k.as_str(),
                "name"
                    | "path"
                    | "if-no-files-found"
                    | "retention-days"
                    | "compression-level"
                    | "overwrite"
                    | "include-hidden-files"
            ) {
                self.line(&format!(
                    "with.{k}: ignored by githost's builtin upload-artifact"
                ));
            }
        }
        let (root, files) = artifact::select(&paths, &self.workspace, &self.root, hidden)?;
        if files.is_empty() {
            let msg = format!(
                "No files were found with the provided path: {}. No artifacts will be uploaded.",
                paths.trim()
            );
            return match if_none.as_str() {
                "error" => Err(msg),
                "warn" => {
                    self.line(&format!("##[warning]{msg}"));
                    Ok(())
                }
                _ => {
                    self.line(&msg);
                    Ok(())
                }
            };
        }
        self.line(&format!(
            "With the provided path, there will be {} files uploaded (relative to {})",
            files.len(),
            root.display()
        ));
        let zip_path = self.root.join("tmp").join(format!("artifact-{number}.zip"));
        let t = Instant::now();
        let (size, digest) = artifact::zip(&files, &zip_path, level)?;
        self.line(&format!(
            "Zipped {} files into {size} bytes ({digest}) in {} ms",
            files.len(),
            t.elapsed().as_millis()
        ));
        let res = self.send_artifact(&name, &zip_path, size, &digest, retention, overwrite);
        std::fs::remove_file(&zip_path).ok();
        let created = res?;
        self.line(&format!("Artifact {name} has been successfully uploaded! Final size is {size} bytes. Artifact ID is {}", created.artifact_id));
        self.step_outputs
            .insert("artifact-id".into(), json!(created.artifact_id.to_string()));
        self.step_outputs
            .insert("artifact-url".into(), json!(created.url));
        self.step_outputs.insert(
            "artifact-digest".into(),
            json!(digest.trim_start_matches("sha256:")),
        );
        Ok(())
    }

    fn send_artifact(
        &mut self,
        name: &str,
        zip: &Path,
        size: u64,
        digest: &str,
        retention: Option<u32>,
        overwrite: bool,
    ) -> Result<ArtifactCreated, String> {
        let gw = self.env.gw.clone();
        let req = ArtifactCreate {
            name: name.into(),
            size,
            digest: digest.into(),
            retention_days: retention,
            overwrite,
        };
        let created = gw.artifact_create(&req).map_err(|e| e.to_string())?;
        let (id, up) = (created.artifact_id, created.upload_id.clone());
        let sent = self
            .send_parts(zip, size, created.part_size, &|n, bytes| {
                gw.artifact_part(id, &up, n, bytes)
                    .map_err(|e| e.to_string())
            })
            .and_then(|parts| {
                gw.artifact_complete(id, &up, &parts)
                    .map_err(|e| e.to_string())
            });
        if let Err(e) = sent {
            gw.artifact_abort(created.artifact_id, &created.upload_id)
                .ok();
            return Err(format!("uploading artifact {name}: {e}"));
        }
        Ok(created)
    }

    /// Send `file` (`size` bytes) a part at a time through `put`, heartbeating between parts.
    fn send_parts(
        &mut self,
        file: &Path,
        size: u64,
        part_size: u64,
        put: &PutPart,
    ) -> Result<Vec<UploadedPart>, String> {
        let part_size = part_size.clamp(5 << 20, 64 << 20) as usize;
        let mut f = std::fs::File::open(file).map_err(|e| e.to_string())?;
        let mut parts = Vec::new();
        let mut buf = vec![0u8; part_size.min(size.max(1) as usize)];
        let mut n = 1u32;
        loop {
            let mut filled = 0;
            while filled < buf.len() {
                let k = f.read(&mut buf[filled..]).map_err(|e| e.to_string())?;
                if k == 0 {
                    break;
                }
                filled += k;
            }
            if filled == 0 {
                break;
            }
            if self.cancelled() {
                return Err("cancelled".into());
            }
            parts.push(put(n, &buf[..filled])?);
            self.line(&format!("Uploaded part {n} ({filled} bytes)"));
            self.heartbeat();
            n += 1;
            if filled < buf.len() {
                break;
            }
        }
        Ok(parts)
    }

    /// `actions/cache` (restore now, save as a post step), `actions/cache/restore`, `actions/cache/save`.
    fn cache(
        &mut self,
        action: &str,
        kind: workflow::Builtin,
        number: usize,
        name: &str,
        with: &Value,
    ) -> Result<(), String> {
        self.line(&format!("##[group]Run {action} (githost builtin)"));
        let r = self.cache_inner(kind, number, name, with);
        self.line("##[endgroup]");
        r
    }

    fn cache_inner(
        &mut self,
        kind: workflow::Builtin,
        number: usize,
        name: &str,
        with: &Value,
    ) -> Result<(), String> {
        use workflow::Builtin;
        let key = Self::with_str(with, "key").ok_or("Input required and not supplied: key")?;
        let paths = Self::with_str(with, "path").ok_or("Input required and not supplied: path")?;
        let restore_keys: Vec<String> = Self::with_str(with, "restore-keys")
            .map(|r| {
                r.lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let known: &[&str] = match kind {
            Builtin::CacheSave => &["key", "path", "upload-chunk-size", "enableCrossOsArchive"],
            _ => &[
                "key",
                "path",
                "restore-keys",
                "fail-on-cache-miss",
                "lookup-only",
                "upload-chunk-size",
                "enableCrossOsArchive",
                "save-always",
            ],
        };
        for k in with
            .as_object()
            .map(|m| m.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default()
        {
            if !known.contains(&k.as_str()) {
                self.line(&format!(
                    "##[warning]Unexpected input(s) '{k}', valid inputs are [{}]",
                    known.join(", ")
                ));
            } else if matches!(
                k.as_str(),
                "upload-chunk-size" | "enableCrossOsArchive" | "save-always"
            ) {
                self.line(&format!("with.{k}: ignored by githost's builtin cache"));
            }
        }
        let keys: Vec<String> = std::iter::once(key.clone()).chain(restore_keys).collect();
        if keys.len() > 10 {
            return Err(format!(
                "Key Validation Error: Keys are limited to a maximum of 10, and {} were given.",
                keys.len()
            ));
        }
        for k in &keys {
            if k.len() > 512 {
                return Err(format!(
                    "Key Validation Error: {k} cannot be larger than 512 characters."
                ));
            }
            if k.contains(',') {
                return Err(format!("Key Validation Error: {k} cannot contain commas."));
            }
        }
        let version = cache_version(&paths);
        if kind == Builtin::CacheSave {
            if let Err(e) = self.cache_save(&key, &paths, &version, number) {
                self.line(&format!("##[warning]Failed to save: {e}"));
            }
            return Ok(());
        }
        let fail_on_miss = Self::with_bool(with, "fail-on-cache-miss", false);
        let lookup_only = Self::with_bool(with, "lookup-only", false);
        self.step_outputs
            .insert("cache-primary-key".into(), json!(key));
        let hit = match self.env.gw.cache_lookup(&keys, &version) {
            Ok(h) => h,
            Err(e) => {
                self.line(&format!("##[warning]Failed to restore: {e}"));
                None
            }
        };
        let mut exact = false;
        match hit {
            None => {
                if fail_on_miss {
                    return Err(format!(
                        "Failed to restore cache entry. Exiting as fail-on-cache-miss is set. Input key: {key}"
                    ));
                }
                self.line(&format!(
                    "Cache not found for input keys: {}",
                    keys.join(", ")
                ));
            }
            Some(h) if lookup_only => {
                exact = h.exact;
                self.line(&format!(
                    "Cache found and can be restored from key: {}",
                    h.key
                ));
                self.step_outputs
                    .insert("cache-matched-key".into(), json!(h.key));
                self.step_outputs
                    .insert("cache-hit".into(), json!(h.exact.to_string()));
            }
            Some(h) => {
                let zip = self.root.join("tmp").join(format!("cache-{}.zip", h.id));
                let t = Instant::now();
                let got = self
                    .env
                    .gw
                    .cache_download(h.id, &zip)
                    .map_err(|e| e.to_string())
                    // Entries hold paths under the job's directory (the workspace, ~, RUNNER_TEMP): back there.
                    .and_then(|_| artifact::unzip(&zip, &self.root));
                std::fs::remove_file(&zip).ok();
                match got {
                    Ok(n) => {
                        exact = h.exact;
                        self.line(&format!(
                            "Cache Size: ~{} MB ({} B), {n} files, in {} ms",
                            h.size.div_ceil(1 << 20),
                            h.size,
                            t.elapsed().as_millis()
                        ));
                        self.line(&format!("Cache restored from key: {}", h.key));
                        self.step_outputs
                            .insert("cache-matched-key".into(), json!(h.key));
                        self.step_outputs
                            .insert("cache-hit".into(), json!(h.exact.to_string()));
                    }
                    Err(e) => {
                        if fail_on_miss {
                            return Err(format!("Failed to restore cache entry {}: {e}", h.key));
                        }
                        self.line(&format!("##[warning]Failed to restore: {e}"));
                    }
                }
            }
        }
        if kind == Builtin::Cache {
            if exact {
                self.line(&format!(
                    "Cache hit occurred on the primary key {key}, not saving cache."
                ));
            } else {
                self.posts.push(Post::Cache(PostSave {
                    name: name.to_string(),
                    key,
                    paths,
                    version,
                }));
            }
        }
        Ok(())
    }

    /// Archive `paths` (relative to the job's directory, so they restore in place) and save them
    /// under `key` in this run's own scope. Errors are warnings for the caller to show.
    fn cache_save(
        &mut self,
        key: &str,
        paths: &str,
        version: &str,
        number: usize,
    ) -> Result<(), String> {
        let (_, found) = artifact::select(paths, &self.workspace, &self.root, true)?;
        if found.is_empty() {
            self.line("##[warning]Path Validation Error: Path(s) specified in the action for caching do(es) not exist, hence no cache is being saved.");
            return Ok(());
        }
        let files: Vec<(PathBuf, String)> = found
            .into_iter()
            .filter_map(|(p, _)| {
                let rel = p
                    .strip_prefix(&self.root)
                    .ok()?
                    .to_string_lossy()
                    .replace('\\', "/");
                Some((p, rel))
            })
            .collect();
        let zip = self
            .root
            .join("tmp")
            .join(format!("cache-save-{number}.zip"));
        let r = (|| -> Result<u64, String> {
            let (size, _) = artifact::zip(&files, &zip, 6)?;
            let gw = self.env.gw.clone();
            let res = gw
                .cache_reserve(key, version, size)
                .map_err(|e| e.to_string())?;
            let (id, up) = (res.cache_id, res.upload_id.clone());
            let sent = self
                .send_parts(&zip, size, res.part_size, &|n, bytes| {
                    gw.cache_part(id, &up, n, bytes).map_err(|e| e.to_string())
                })
                .and_then(|parts| {
                    gw.cache_complete(id, &up, &parts)
                        .map_err(|e| e.to_string())
                });
            if let Err(e) = sent {
                gw.cache_abort(id, &up).ok();
                return Err(e);
            }
            self.line(&format!(
                "Cache saved in {} ({} files, {size} B)",
                res.scope,
                files.len()
            ));
            Ok(size)
        })();
        std::fs::remove_file(&zip).ok();
        r?;
        self.line(&format!("Cache saved with key: {key}"));
        Ok(())
    }

    /// `actions/download-artifact`: artifacts of this run, by name, pattern, or all.
    fn download_artifact(&mut self, action: &str, with: &Value) -> Result<(), String> {
        self.line(&format!("##[group]Run {action} (githost builtin)"));
        let r = self.download_inner(with);
        self.line("##[endgroup]");
        r
    }

    fn download_inner(&mut self, with: &Value) -> Result<(), String> {
        for k in ["run-id", "github-token", "repository"] {
            if Self::with_str(with, k).is_some() {
                return Err(format!(
                    "with.{k}: githost's builtin download-artifact reads artifacts of this run only"
                ));
            }
        }
        let name = Self::with_str(with, "name");
        let pattern = Self::with_str(with, "pattern");
        let merge = Self::with_bool(with, "merge-multiple", false);
        let rel = Self::with_str(with, "path").unwrap_or_default();
        let dest = artifact::normalize(&self.workspace.join(&rel));
        if !dest.starts_with(&self.root) {
            return Err(format!("path {rel:?} is outside the job's directory"));
        }
        let all = self
            .env
            .gw
            .artifacts(self.run_id()?)
            .map_err(|e| e.to_string())?;
        let chosen: Vec<ArtifactInfo> = match &name {
            Some(n) => match all.iter().find(|a| &a.name == n) {
                Some(a) => vec![a.clone()],
                None => {
                    let have: Vec<&str> = all.iter().map(|a| a.name.as_str()).collect();
                    return Err(format!(
                        "Unable to download artifact(s): Artifact not found for name: {n}. This run has: {}",
                        if have.is_empty() {
                            "no artifacts".into()
                        } else {
                            have.join(", ")
                        }
                    ));
                }
            },
            None => {
                let mut seen = std::collections::HashSet::new();
                all.iter()
                    .filter(|a| {
                        pattern
                            .as_deref()
                            .is_none_or(|p| artifact::name_matches(p, &a.name))
                    })
                    .filter(|a| seen.insert(a.name.clone()))
                    .cloned()
                    .collect()
            }
        };
        if chosen.is_empty() {
            self.line("No artifacts to download.");
        }
        for a in &chosen {
            let zip = self.root.join("tmp").join(format!("download-{}.zip", a.id));
            let t = Instant::now();
            self.env
                .gw
                .artifact_download(a.id, &zip)
                .map_err(|e| format!("downloading artifact {}: {e}", a.name))?;
            if !a.digest.is_empty() {
                let got = artifact::sha256_file(&zip)?;
                if got != a.digest {
                    std::fs::remove_file(&zip).ok();
                    return Err(format!(
                        "artifact {} is corrupt: expected {}, got {got}",
                        a.name, a.digest
                    ));
                }
            }
            let target = if name.is_some() || merge {
                dest.clone()
            } else {
                dest.join(&a.name)
            };
            let n = artifact::unzip(&zip, &target);
            std::fs::remove_file(&zip).ok();
            let n = n?;
            self.line(&format!(
                "Artifact {} ({} bytes, {n} files) downloaded to {} in {} ms",
                a.name,
                a.size,
                target.display(),
                t.elapsed().as_millis()
            ));
        }
        self.step_outputs
            .insert("download-path".into(), json!(dest.to_string_lossy()));
        Ok(())
    }

    /// Whether the built-in checkout does what `with` asks: this repository at the run's commit.
    /// Anything more (another repository or ref, submodules, LFS, part of the tree, another
    /// credential) is for the real actions/checkout.
    fn can_checkout(&self, with: &Value) -> bool {
        let s = |k: &str| Self::with_str(with, k);
        let on = |k: &str| s(k).is_some_and(|v| !v.eq_ignore_ascii_case("false"));
        s("repository").is_none_or(|r| r.eq_ignore_ascii_case(&self.env.repo))
            && s("ref").is_none_or(|r| names_the_runs_commit(&self.env.github, &r))
            && s("token").is_none_or(|t| self.env.token.as_deref() == Some(t.as_str()))
            && ![
                "submodules",
                "lfs",
                "sparse-checkout",
                "filter",
                "ssh-key",
                "fetch-tags",
                "github-server-url",
            ]
            .iter()
            .any(|k| on(k))
    }

    /// What the real actions/checkout leaves in .git/config: `origin`, the branch following it,
    /// and the job's token for git to send to githost, unless persist-credentials is false.
    fn git_config(&mut self, git: &Path, with: &Value) -> std::io::Result<()> {
        let server = expr::to_string(&self.env.github["server_url"]);
        let mut c = format!(
            "[remote \"origin\"]\n\turl = {server}/{}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n",
            self.env.repo
        );
        if let Some(b) = &self.env.branch {
            c.push_str(&format!(
                "[branch \"{}\"]\n\tremote = origin\n\tmerge = refs/heads/{b}\n",
                b.replace('"', "\\\"")
            ));
            let tracking = git.join("refs/remotes/origin").join(b);
            std::fs::create_dir_all(tracking.parent().unwrap_or(git))?;
            std::fs::write(tracking, format!("{}\n", self.env.sha))?;
        }
        if let Some(t) = self
            .env
            .token
            .clone()
            .filter(|_| Self::with_bool(with, "persist-credentials", true))
        {
            let basic = base64(format!("x-access-token:{t}").as_bytes());
            self.log.masker.add(&basic);
            c.push_str(&format!(
                "[http \"{server}/\"]\n\textraheader = AUTHORIZATION: basic {basic}\n"
            ));
        }
        use std::io::Write;
        std::fs::OpenOptions::new()
            .append(true)
            .open(git.join("config"))?
            .write_all(c.as_bytes())
    }

    fn checkout(&mut self, action: &str, with: &Value, deadline: Instant) -> Result<(), String> {
        self.line(&format!("##[group]Run {action} (githost builtin)"));
        let w = |k: &str| with.get(k).filter(|v| !v.is_null());
        let rel = w("path").map(expr::to_string).unwrap_or_default();
        if rel.split('/').any(|p| p == "..") {
            self.line("##[endgroup]");
            return Err("actions/checkout: path must stay inside the workspace".into());
        }
        let dest = if rel.is_empty() {
            self.workspace.clone()
        } else {
            self.workspace.join(&rel)
        };
        if dest.exists() {
            for e in std::fs::read_dir(&dest)
                .map_err(|e| e.to_string())?
                .flatten()
            {
                let p = e.path();
                if p.is_dir() && !p.is_symlink() {
                    std::fs::remove_dir_all(&p).ok();
                } else {
                    std::fs::remove_file(&p).ok();
                }
            }
        }
        let depth = w("fetch-depth")
            .map(expr::to_number)
            .filter(|n| n.is_finite() && *n >= 0.0)
            .map(|n| n as u32)
            .unwrap_or(1);
        let t = Instant::now();
        let result = if depth == 1 {
            self.objects(deadline).and_then(|s| {
                s.checkout(&self.env.sha, &dest, self.env.branch.as_deref())
                    .map_err(|e| e.to_string())
            })
        } else {
            // A different depth (0 = all history): fetch it for this job.
            let dir = self.root.join("objects");
            self.line(&format!(
                "Fetching {} with fetch-depth {depth}",
                self.env.sha
            ));
            self.env
                .store
                .at_depth(&self.env.sha, depth, &dir, deadline, &self.reports.pulse)
                .and_then(|s| s.checkout(&self.env.sha, &dest, self.env.branch.as_deref()))
                .map_err(|e| e.to_string())
        };
        let result = result.and_then(|files| {
            self.git_config(&dest.join(".git"), with)
                .map(|()| files)
                .map_err(|e| e.to_string())
        });
        match result {
            Ok(files) => {
                self.step_outputs
                    .insert("commit".into(), json!(self.env.sha.to_string()));
                self.step_outputs
                    .insert("ref".into(), self.env.github["ref"].clone());
                self.line(&format!(
                    "Checked out {} ({files} files) into {} in {} ms",
                    self.env.sha,
                    dest.display(),
                    t.elapsed().as_millis()
                ));
                self.line("##[endgroup]");
                Ok(())
            }
            Err(e) => {
                self.line("##[endgroup]");
                Err(format!("actions/checkout: {e}"))
            }
        }
    }
}

fn base64(b: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    b.chunks(3)
        .flat_map(|c| {
            let n = c.iter().fold(0u32, |n, &x| n << 8 | x as u32) << (8 * (3 - c.len()));
            (0..4).map(move |i| {
                if i > c.len() {
                    '='
                } else {
                    A[(n >> (18 - 6 * i) & 63) as usize] as char
                }
            })
        })
        .collect()
}

fn exit_code(st: std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    st.code().unwrap_or_else(|| 128 + st.signal().unwrap_or(0))
}

pub fn runner_os() -> &'static str {
    if cfg!(target_os = "macos") {
        "macOS"
    } else {
        "Linux"
    }
}

pub fn runner_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "ARM64"
    } else {
        "X64"
    }
}

/// A URL's `host[:port]`.
fn authority(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    authority.rsplit_once('@').map_or(authority, |(_, h)| h)
}

/// `GH_ENTERPRISE_TOKEN` for a step that gives gh a token as a workflow on GitHub does. gh sends
/// `GH_TOKEN` and `GITHUB_TOKEN` to github.com alone, and takes any other host's from this. None
/// where the step sets one itself, or points gh at another host: its token isn't that host's to have.
fn gh_enterprise_token(env: &[(String, String)], host: &str) -> Option<(String, String)> {
    let get = |k: &str| {
        env.iter()
            .find(|e| e.0 == k)
            .map(|e| e.1.as_str())
            .filter(|v| !v.is_empty())
    };
    if get("GH_HOST") != Some(host)
        || env
            .iter()
            .any(|e| e.0 == "GH_ENTERPRISE_TOKEN" || e.0 == "GITHUB_ENTERPRISE_TOKEN")
    {
        return None;
    }
    get("GH_TOKEN")
        .or_else(|| get("GITHUB_TOKEN"))
        .map(|t| ("GH_ENTERPRISE_TOKEN".into(), t.into()))
}

/// `GIT_AUTHOR_*` and `GIT_COMMITTER_*` for `actor`: its login, and `<login>@noreply.<host>`
/// (apps/gateway/src/accounts/git-identity.ts, without the id the runner isn't told) under the
/// server's hostname. None without an actor.
fn git_identity_env(actor: &str, server_url: &str) -> Vec<(String, String)> {
    if actor.is_empty() {
        return Vec::new();
    }
    let authority = authority(server_url);
    let host = if let Some(v6) = authority.strip_prefix('[') {
        v6.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    let host = if host.is_empty() {
        "localhost".to_string()
    } else {
        host.to_ascii_lowercase()
    };
    let email = format!("{}@noreply.{host}", actor.replace('/', "."));
    vec![
        ("GIT_AUTHOR_NAME".into(), actor.into()),
        ("GIT_AUTHOR_EMAIL".into(), email.clone()),
        ("GIT_COMMITTER_NAME".into(), actor.into()),
        ("GIT_COMMITTER_EMAIL".into(), email),
    ]
}

/// The machine a job really got: its system, processor and CPUs.
fn machine() -> String {
    let release = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
    let system = release
        .lines()
        .find_map(|l| l.strip_prefix("PRETTY_NAME="))
        .map_or(runner_os(), |n| n.trim_matches('"'));
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get());
    format!(
        "{system}, {}, {cpus} {}",
        runner_arch(),
        if cpus == 1 { "CPU" } else { "CPUs" }
    )
}

/// The variables `names` (space-separated) lists, as `get` has them: the ones it has, each once.
fn passed_env(names: Option<&str>, get: impl Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    let mut seen = std::collections::HashSet::new();
    names
        .unwrap_or("")
        .split_whitespace()
        .filter(|k| seen.insert(*k))
        .filter_map(|k| get(k).map(|v| (k.to_string(), v)))
        .collect()
}

/// Whether checkout's `ref` names the commit the job runs at, which the built-in checks out. Under
/// pull_request_target the job runs at the default branch's tip, and `head_ref` names the pull's
/// branch: that goes to the real checkout, which a fork's head can't reach (githost lends these jobs
/// none of a fork's commits).
fn names_the_runs_commit(g: &Value, r: &str) -> bool {
    let target = expr::to_string(&g["event_name"]) == "pull_request_target";
    let ours: &[&str] = if target {
        &["sha", "ref", "ref_name"]
    } else {
        &["sha", "ref", "ref_name", "head_ref"]
    };
    ours.iter().any(|k| expr::to_string(&g[*k]) == r)
        || format!("refs/heads/{r}") == expr::to_string(&g["ref"])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_get_what_githost_names_and_has_nothing_else() {
        let get = |k: &str| match k {
            "NODE_EXTRA_CA_CERTS" => Some("/ca.crt".to_string()),
            "SSL_CERT_FILE" => Some("/all.crt".to_string()),
            _ => None,
        };
        assert!(passed_env(None, get).is_empty());
        assert_eq!(
            passed_env(
                Some(" NODE_EXTRA_CA_CERTS  SSL_CERT_FILE MISSING NODE_EXTRA_CA_CERTS"),
                get
            ),
            vec![
                ("NODE_EXTRA_CA_CERTS".to_string(), "/ca.crt".to_string()),
                ("SSL_CERT_FILE".to_string(), "/all.crt".to_string())
            ]
        );
    }

    #[test]
    fn git_identity_is_the_actors() {
        let e = git_identity_env("alice", "https://Git.Example.com/");
        assert_eq!(e[0], ("GIT_AUTHOR_NAME".into(), "alice".into()));
        assert_eq!(
            e[1],
            (
                "GIT_AUTHOR_EMAIL".into(),
                "alice@noreply.git.example.com".into()
            )
        );
        assert_eq!(
            e[3],
            (
                "GIT_COMMITTER_EMAIL".into(),
                "alice@noreply.git.example.com".into()
            )
        );
        assert_eq!(
            git_identity_env("acme/rev", "http://127.0.0.1:8787")[1].1,
            "acme.rev@noreply.127.0.0.1"
        );
        assert_eq!(git_identity_env("bo", "")[1].1, "bo@noreply.localhost");
        assert!(git_identity_env("", "https://git.example.com").is_empty());
    }

    #[test]
    fn gh_gets_the_steps_token_for_this_host_only() {
        let t = |vars: &[(&str, &str)]| {
            let env: Vec<(String, String)> = vars
                .iter()
                .map(|(k, v)| ((*k).into(), (*v).into()))
                .collect();
            gh_enterprise_token(&env, "git.example.com").map(|e| e.1)
        };
        let here = ("GH_HOST", "git.example.com");
        assert_eq!(
            t(&[here, ("GH_TOKEN", "a"), ("GITHUB_TOKEN", "b")]).as_deref(),
            Some("a")
        );
        assert_eq!(
            t(&[here, ("GH_TOKEN", ""), ("GITHUB_TOKEN", "b")]).as_deref(),
            Some("b")
        );
        assert_eq!(t(&[here]), None);
        assert_eq!(
            t(&[here, ("GH_TOKEN", "a"), ("GH_ENTERPRISE_TOKEN", "c")]),
            None
        );
        assert_eq!(t(&[("GH_HOST", "github.com"), ("GH_TOKEN", "a")]), None);
        assert_eq!(
            authority("https://u@Git.example.com:8443/x?y"),
            "Git.example.com:8443"
        );
    }

    #[test]
    fn pull_request_target_checks_out_its_own_commit_only() {
        let pull = serde_json::json!({"event_name": "pull_request", "sha": "h", "ref": "refs/pull/1/head", "ref_name": "1/head", "head_ref": "fix"});
        assert!(names_the_runs_commit(&pull, "fix"));
        let target = serde_json::json!({"event_name": "pull_request_target", "sha": "t", "ref": "refs/heads/main", "ref_name": "main", "head_ref": "fix"});
        assert!(names_the_runs_commit(&target, "main"));
        assert!(names_the_runs_commit(&target, "t"));
        assert!(
            !names_the_runs_commit(&target, "fix"),
            "the pull's branch isn't the commit it runs at"
        );
    }

    #[test]
    fn timeouts_are_clamped() {
        assert_eq!(minutes(&json!(5)), Some(Duration::from_secs(300)));
        assert_eq!(minutes(&json!(100000)), Some(Duration::from_secs(360 * 60)));
        // Huge values used to panic in from_secs_f64; now they're the cap too.
        assert_eq!(minutes(&json!(1e300)), Some(Duration::from_secs(360 * 60)));
        assert_eq!(minutes(&json!(0)), None);
        assert!(
            clamp_note("timeout-minutes", &json!(100000))
                .is_some_and(|n| n.contains("over the limit of 360"))
        );
        assert_eq!(clamp_note("timeout-minutes", &json!(360)), None);
        assert_eq!(minutes(&json!("nope")), None);
    }

    #[test]
    fn kv_files() {
        assert_eq!(
            parse_kv("A=1\nB=x=y\n\n").unwrap(),
            vec![("A".into(), "1".into()), ("B".into(), "x=y".into())]
        );
        assert_eq!(
            parse_kv("M<<EOF\nl1\nl2\nEOF\nN=2").unwrap(),
            vec![("M".into(), "l1\nl2".into()), ("N".into(), "2".into())]
        );
        assert_eq!(
            parse_kv("E<<X\nX\n").unwrap(),
            vec![("E".into(), "".into())]
        );
        assert!(parse_kv("M<<EOF\nno end").is_err());
        assert!(parse_kv("junk").is_err());
        assert!(parse_kv("=v").is_err());
        assert_eq!(parse_kv("W=a\r\n").unwrap(), vec![("W".into(), "a".into())]);
    }
}
