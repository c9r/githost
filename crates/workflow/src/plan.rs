//! What a run's jobs are and which go next: the planning githost does in the engine Worker, as two
//! pure functions over JSON. [`start`] reads a commit's workflow files for one event and says which
//! run and with which jobs. [`step`], asked when a run registers and each time one of its jobs ends,
//! says which jobs are ready, which end without running, and which to stop.
//!
//! No secret's value comes in: a job's secrets are named here, and Repo decides which of the names
//! the run may have. The files may be hostile, so Repo checks what's answered all the same.

use crate::expr::{self, Expr, Part, Scope, Status};
use crate::{Job, StepKind, Workflow, filter, matrix};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashSet};

/// The most jobs a run has, late matrices included (GitHub's limit for one matrix).
pub const MAX_JOBS: usize = 256;
/// Read though no workflow names them: each turns debug logging on.
const DEBUG_SECRETS: [&str; 2] = ["ACTIONS_STEP_DEBUG", "ACTIONS_RUNNER_DEBUG"];
/// What stands for a new run's id and number until Repo, making the run, has them: it puts them in place
/// of these wherever the run's answer holds them (its group, names, matrices, `github`). Private-use
/// characters, which no real value has and `toJSON` leaves as they are.
pub const RUN_ID: &str = "\u{e000}run_id\u{e000}";
pub const RUN_NUMBER: &str = "\u{e000}run_number\u{e000}";
const ZERO: &str = "0000000000000000000000000000000000000000";

#[derive(Debug, Clone, Deserialize)]
pub struct File {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Pull {
    pub number: u64,
    pub base_ref: String,
    pub base_sha: String,
    pub head_ref: String,
    pub action: Option<String>,
    pub fork: bool,
    pub author: Option<String>,
    pub head_repo: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MergeGroup {
    pub base_ref: String,
    pub base_sha: String,
}

/// What happened, as Repo's dispatch has it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Event {
    pub repo: String,
    pub event: String,
    pub sha: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub before: Option<String>,
    pub actor: String,
    pub pr: Option<Pull>,
    pub merge_group: Option<MergeGroup>,
    pub inputs: Option<Map<String, Value>>,
    /// GitHub's action for an event with types other than a pull's (release's), judged against them.
    pub action: Option<String>,
    /// GitHub's webhook body, for an event Repo judged itself: laid over `github.event`.
    pub payload: Option<Map<String, Value>>,
    pub vars: BTreeMap<String, String>,
    /// Which attempt this is: none is the first.
    pub run_attempt: Option<u64>,
    /// Where people reach githost.
    pub server_url: String,
    /// The repository's default branch, as `github.event.repository.default_branch`.
    pub default_branch: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartIn {
    pub files: Vec<File>,
    pub event: Event,
    /// The head commit, as `github.event.head_commit`.
    #[serde(default)]
    pub commit: Value,
    /// These start whatever their `on:` says (a re-run, a workflow_dispatch, an event Repo judged);
    /// nothing else does.
    #[serde(default)]
    pub only: Option<Vec<String>>,
    /// Whether `changed` was read yet. Until it is, a `paths:` filter answers `needsChanged`.
    #[serde(default)]
    pub changed_read: bool,
    /// The files the event changed; null when that can't be known, which passes every filter.
    #[serde(default)]
    pub changed: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StartOut {
    /// A `paths:` filter needs the changed files: ask again with them. Nothing else is answered.
    pub needs_changed: bool,
    pub runs: Vec<Run>,
    /// The workflows that don't start, by name, so one that only runs by hand can be listed. None
    /// where `only` chose.
    pub others: Vec<Other>,
}

/// A workflow the event doesn't start.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Other {
    pub path: String,
    pub name: String,
}

/// A workflow that starts.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub path: String,
    pub name: String,
    /// It can't run, and why: its run is made to fail, saying so.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The head commit's subject, for the run's title.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub concurrency: Option<Group>,
    pub github: Value,
    pub inputs: Value,
    pub jobs: Vec<NewJob>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub group: String,
    pub cancel_in_progress: bool,
}

/// A job of a run: one of the file's, or one combination of its matrix.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NewJob {
    /// Its id in the file.
    pub id: String,
    /// Its own name within the run.
    pub key: String,
    pub name: String,
    /// The ids it waits for.
    pub needs: Vec<String>,
    pub permissions: BTreeMap<String, String>,
    pub matrix: Map<String, Value>,
    pub strategy: Value,
    /// It stands for a matrix that can't be worked out yet, or at all: `step` replaces it or ends it.
    pub late: bool,
}

/// A run's job as Repo has it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JobNow {
    pub id: String,
    pub key: String,
    pub matrix: Map<String, Value>,
    pub strategy: Value,
    pub late: bool,
    pub state: State,
    /// With `done`: success, failure, cancelled, skipped or timed_out.
    pub conclusion: Option<String>,
    /// Its `continue-on-error`, as [`Ready`] said it.
    pub continues: bool,
    pub outputs: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum State {
    #[default]
    Waiting,
    /// Said to be ready before, and not over.
    Active,
    Done,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepIn {
    pub path: String,
    pub source: String,
    /// The run's contexts, as `start` gave them, with the run's id, number and attempt filled in.
    pub github: Value,
    #[serde(default)]
    pub inputs: Value,
    #[serde(default)]
    pub vars: Map<String, Value>,
    /// The run was asked to stop: nothing more starts.
    #[serde(default)]
    pub cancelled: bool,
    pub jobs: Vec<JobNow>,
}

/// In the order Repo applies them.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct StepOut {
    /// A late job, and the jobs that take its place.
    pub expand: Vec<Expansion>,
    /// Jobs over without running.
    pub end: Vec<End>,
    /// Jobs to start.
    pub ready: Vec<Ready>,
    /// Active jobs to stop: one of their matrix failed, and it's fail-fast.
    pub cancel: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Expansion {
    pub key: String,
    pub jobs: Vec<NewJob>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct End {
    pub key: String,
    pub conclusion: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    pub key: String,
    /// The `needs` context.
    pub needs: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub concurrency: Option<Group>,
    /// A failure of it counts as success for what depends on it.
    pub continues: bool,
    /// The secrets it names.
    pub secrets: Vec<String>,
    /// It reads secrets in a way that names none: it needs every one its run may have.
    pub all_secrets: bool,
    /// The Container size its `runs-on` names (runs_on.rs SIZES); none for the default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
}

/// Which workflows an event starts, each with its jobs.
pub fn start(i: &StartIn) -> StartOut {
    let mut out = StartOut::default();
    for f in &i.files {
        if i.only.as_ref().is_some_and(|only| !only.contains(&f.path)) {
            continue;
        }
        let wf = match crate::parse(&f.path, &f.content) {
            Ok(wf) => wf,
            Err(e) => {
                out.runs.push(failed(&f.path, &f.path, format!("Invalid workflow file: {}\n{e}", f.path)));
                continue;
            }
        };
        if i.only.is_none() {
            if !i.changed_read && filter::needs_paths(&wf.on, &i.event.event) {
                // Whether its other filters already rule it out, the changed files can't change that.
                if fires(&wf, &i.event, None) {
                    return StartOut { needs_changed: true, ..Default::default() };
                }
                out.others.push(other(&wf));
                continue;
            }
            if !fires(&wf, &i.event, i.changed.as_deref()) {
                out.others.push(other(&wf));
                continue;
            }
        }
        out.runs.push(match run(&wf, &i.event, &i.commit) {
            Ok(r) => r,
            Err(e) => failed(&f.path, &wf.display_name(), e),
        });
    }
    out
}

fn other(wf: &Workflow) -> Other {
    Other { path: wf.path.clone(), name: wf.display_name() }
}

fn failed(path: &str, name: &str, error: String) -> Run {
    Run { path: path.into(), name: name.into(), error: Some(error), ..Default::default() }
}

fn fires(wf: &Workflow, e: &Event, changed: Option<&[String]>) -> bool {
    let git_ref = match e.event.as_str() {
        // Both match their branch filters against the pull request's base.
        "pull_request" | "pull_request_target" => e.pr.as_ref().map(|p| p.base_ref.as_str()).unwrap_or_default(),
        // As on GitHub: a merge group's branch filters match the branch it merges into.
        "merge_group" => e.merge_group.as_ref().map(|m| m.base_ref.as_str()).unwrap_or_default(),
        _ => &e.git_ref,
    };
    let action = e.pr.as_ref().and_then(|p| p.action.as_deref()).or(e.action.as_deref());
    filter::triggers(&wf.on, &filter::Event { name: &e.event, git_ref, changed, action })
}

fn run(wf: &Workflow, e: &Event, commit: &Value) -> Result<Run, String> {
    let inputs = inputs(wf, e)?;
    let github = github_context(e, wf, commit, &inputs);
    let vars: Map<String, Value> = e.vars.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
    let scope = base_scope(&github, &inputs, &vars);
    let concurrency = group(&wf.concurrency, &scope).map_err(|e| format!("{}: {e}", wf.path))?;
    let mut jobs = Vec::new();
    for j in &wf.jobs {
        match combinations(wf, j, &scope) {
            Ok(js) if !reads_needs(j) => jobs.extend(js),
            // Its matrix waits for an earlier job, or is wrong, which its turn says.
            _ => jobs.push(NewJob { late: true, ..job_of(wf, j, j.id.clone(), j.name.clone().unwrap_or_else(|| j.id.clone())) }),
        }
    }
    if jobs.len() > MAX_JOBS {
        return Err(format!("{} makes {} jobs; a run has at most {MAX_JOBS}", wf.path, jobs.len()));
    }
    let title = title(wf, &scope).or_else(|| subject(commit));
    Ok(Run { path: wf.path.clone(), name: wf.display_name(), error: None, title, concurrency, github, inputs, jobs })
}

/// The run's `run-name`, as GitHub evaluates it: with `github`, `inputs` and `vars`. One that fails
/// or comes out empty leaves the run its usual title, as on GitHub.
fn title(wf: &Workflow, scope: &Scope) -> Option<String> {
    let n = wf.run_name.as_ref()?;
    expr::eval_string(n, scope).ok().map(|t| t.trim().to_owned()).filter(|t| !t.is_empty())
}

fn base_scope(github: &Value, inputs: &Value, vars: &Map<String, Value>) -> Scope {
    let mut s = Scope::default();
    s.set("github", github.clone());
    s.set("inputs", inputs.clone());
    s.set("vars", Value::Object(vars.clone()));
    s
}

fn group(c: &Option<crate::Concurrency>, scope: &Scope) -> Result<Option<Group>, String> {
    Ok(c.as_ref().map(|c| c.eval(scope)).transpose()?.flatten().map(|(group, cancel_in_progress)| Group { group, cancel_in_progress }))
}

/// Whether the job's matrix is made from an earlier job's outputs.
fn reads_needs(j: &Job) -> bool {
    let mut reads = false;
    if let Some(s) = &j.strategy {
        for v in [Some(&s.matrix), s.fail_fast.as_ref(), s.max_parallel.as_ref()].into_iter().flatten() {
            each_expr(v, &mut |e| {
                let mut names = Vec::new();
                e.contexts(&mut names);
                reads |= names.iter().any(|n| n == "needs");
            });
        }
    }
    reads
}

fn job_of(wf: &Workflow, j: &Job, key: String, name: String) -> NewJob {
    NewJob { id: j.id.clone(), key, name, needs: j.needs.clone(), permissions: crate::job_permissions(wf, j), matrix: Map::new(), strategy: json!({}), late: false }
}

/// The job's matrix expanded, keyed and named as on GitHub; itself when it has none.
fn combinations(wf: &Workflow, j: &Job, scope: &Scope) -> Result<Vec<NewJob>, String> {
    let Some(st) = &j.strategy else {
        let name = j.name.as_ref().map_or_else(|| j.id.clone(), |n| expr::eval_string(n, scope).unwrap_or_else(|_| n.clone()));
        let strategy = json!({"fail-fast": true, "job-index": 0, "job-total": 1, "max-parallel": 1});
        return Ok(vec![NewJob { strategy, ..job_of(wf, j, j.id.clone(), name) }]);
    };
    let combos = matrix::expand(&st.matrix, scope).map_err(|e| format!("jobs.{}: {e}", j.id))?;
    let total = combos.len();
    let at = |what: &str, e: expr::ExprError| format!("jobs.{}.strategy.{what}: {e}", j.id);
    let fail_fast = match &st.fail_fast {
        Some(v) => expr::truthy(&expr::eval_deep(v, scope).map_err(|e| at("fail-fast", e))?),
        None => true,
    };
    let max_parallel = match &st.max_parallel {
        Some(v) => expr::eval_deep(v, scope).map_err(|e| at("max-parallel", e))?,
        None => json!(total),
    };
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(total);
    for (i, m) in combos.into_iter().enumerate() {
        let mut key = matrix::default_name(&j.id, &m);
        if !seen.insert(key.clone()) {
            key = format!("{key} #{}", i + 1);
            seen.insert(key.clone());
        }
        let mut s = scope.clone();
        s.set("matrix", Value::Object(m.clone()));
        let name = match &j.name {
            // A fixed name on a matrix job: GitHub appends the values.
            Some(n) if !expr::has_template(n) && total > 1 => matrix::default_name(n, &m),
            Some(n) => expr::eval_string(n, &s).unwrap_or_else(|_| n.clone()),
            None => key.clone(),
        };
        let strategy = json!({"fail-fast": fail_fast, "job-index": i, "job-total": total, "max-parallel": max_parallel});
        out.push(NewJob { matrix: m, strategy, ..job_of(wf, j, key, name) });
    }
    Ok(out)
}

impl JobNow {
    /// What `needs.<id>.result` says of it, once it's done.
    fn result(&self) -> &str {
        match self.conclusion.as_deref() {
            Some("failure" | "timed_out") if self.continues => "success",
            Some("failure" | "timed_out") | None => "failure",
            Some(c) => c,
        }
    }
    fn fail_fast(&self) -> bool {
        self.strategy["fail-fast"].as_bool().unwrap_or(true)
    }
    fn of(n: &NewJob) -> JobNow {
        JobNow { id: n.id.clone(), key: n.key.clone(), matrix: n.matrix.clone(), strategy: n.strategy.clone(), ..Default::default() }
    }
}

/// What a run does next, from its jobs as they stand. Err when its file can't be read, which a run
/// that started says only if what planned it and this disagree.
pub fn step(i: &StepIn) -> Result<StepOut, String> {
    let wf = crate::parse(&i.path, &i.source).map_err(|e| e.to_string())?;
    let base = base_scope(&i.github, &i.inputs, &i.vars);
    let mut jobs = i.jobs.clone();
    let mut out = StepOut::default();
    for j in &jobs {
        if wf.job(&j.id).is_none() {
            return Err(format!("{} has no job {:?}", i.path, j.id));
        }
    }
    // A job that ends here can let another go, so until nothing changes.
    loop {
        let mut changed = false;
        let mut n = 0;
        while n < jobs.len() {
            if jobs[n].state != State::Waiting {
                n += 1;
                continue;
            }
            match turn(&wf, i, &base, &jobs, n) {
                Turn::Wait => n += 1,
                Turn::End(conclusion, error) => {
                    let j = &mut jobs[n];
                    j.state = State::Done;
                    j.conclusion = Some(conclusion.into());
                    out.end.push(End { key: j.key.clone(), conclusion, error });
                    changed = true;
                    n += 1;
                }
                Turn::Ready(r) => {
                    jobs[n].state = State::Active;
                    out.ready.push(*r);
                    n += 1;
                }
                // Its jobs take its place, and are judged in their turn.
                Turn::Expand(new) => {
                    let key = jobs[n].key.clone();
                    jobs.splice(n..=n, new.iter().map(JobNow::of));
                    out.expand.push(Expansion { key, jobs: new });
                    changed = true;
                }
            }
        }
        // One said to be ready before a job of its matrix ended failed here doesn't start after all.
        for n in 0..jobs.len() {
            if jobs[n].state == State::Active && jobs[n].fail_fast() && sibling_failed(&wf, &base, &jobs, &jobs[n]) {
                let key = jobs[n].key.clone();
                if let Some(at) = out.ready.iter().position(|r| r.key == key) {
                    out.ready.remove(at);
                    jobs[n].state = State::Done;
                    jobs[n].conclusion = Some("cancelled".into());
                    out.end.push(End { key, conclusion: "cancelled", error: None });
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    out.cancel = jobs.iter().filter(|j| j.state == State::Active && j.fail_fast() && sibling_failed(&wf, &base, &jobs, j)).map(|j| j.key.clone()).collect();
    Ok(out)
}

enum Turn {
    Wait,
    End(&'static str, Option<String>),
    Ready(Box<Ready>),
    Expand(Vec<NewJob>),
}

/// Another of the job's matrix failed, and wasn't allowed to. One that only asked for a machine githost
/// doesn't have says nothing about the code, so it stops the others only where the file says fail-fast.
fn sibling_failed(wf: &Workflow, base: &Scope, jobs: &[JobNow], j: &JobNow) -> bool {
    let Some(job) = wf.job(&j.id) else { return false };
    let written = job.strategy.as_ref().is_some_and(|s| s.fail_fast.is_some());
    jobs.iter().filter(|q| q.id == j.id && q.key != j.key && q.state == State::Done && q.result() == "failure").any(|q| written || !matches!(machine(job, &job_scope(base, job, jobs, q)), Err((true, _))))
}

/// The size of the machine the job's `runs-on` asks for (none: the default), if githost has it. If
/// not, why, and whether that's for want of one (true) or because the expression is wrong.
fn machine(job: &Job, scope: &Scope) -> Result<Option<&'static str>, (bool, String)> {
    let (missing, why) = match expr::eval_deep(&job.runs_on, scope) {
        Ok(v) => match crate::runs_on::machine(&v) {
            Ok(size) => return Ok(size),
            Err(m) => (true, m),
        },
        Err(e) => (false, e.to_string()),
    };
    Err((missing, format!("jobs.{}.runs-on: {why}", job.id)))
}

/// What the job's own keys read: the run's contexts, the jobs it needs, and its place in its matrix.
fn job_scope(base: &Scope, job: &Job, jobs: &[JobNow], now: &JobNow) -> Scope {
    let mut s = base.clone();
    s.set("needs", needs_context(job, jobs));
    s.set("matrix", Value::Object(now.matrix.clone()));
    s.set("strategy", now.strategy.clone());
    s
}

fn turn(wf: &Workflow, i: &StepIn, base: &Scope, jobs: &[JobNow], n: usize) -> Turn {
    let now = &jobs[n];
    let Some(job) = wf.job(&now.id) else { return Turn::Wait };
    if i.cancelled || (now.fail_fast() && sibling_failed(wf, base, jobs, now)) {
        return Turn::End("cancelled", None);
    }
    let needed = || jobs.iter().filter(|q| job.needs.contains(&q.id));
    if needed().any(|q| q.state != State::Done) {
        return Turn::Wait;
    }
    let needs = needs_context(job, jobs);
    let mut scope = base.clone();
    scope.set("needs", needs.clone());
    scope.status = Status {
        failed: needed().any(|q| q.result() == "failure"),
        cancelled: false,
        blocked: needed().any(|q| matches!(q.result(), "skipped" | "cancelled")),
    };
    let wrong = |e: String| Turn::End("failure", Some(e));
    if now.late {
        // Its `if` first, as on GitHub: a job that's skipped never needs its matrix.
        match holds(job, &scope) {
            Err(e) => return wrong(e),
            Ok(false) => return Turn::End("skipped", None),
            Ok(true) => {}
        }
        return match combinations(wf, job, &scope) {
            Err(e) => wrong(e),
            Ok(new) if jobs.len() - 1 + new.len() > MAX_JOBS => wrong(format!("jobs.{}: its matrix makes {} jobs, and a run has at most {MAX_JOBS}", job.id, new.len())),
            Ok(new) => Turn::Expand(new),
        };
    }
    scope.set("matrix", Value::Object(now.matrix.clone()));
    scope.set("strategy", now.strategy.clone());
    match holds(job, &scope) {
        Err(e) => return wrong(e),
        Ok(false) => return Turn::End("skipped", None),
        Ok(true) => {}
    }
    if let Some(u) = &job.unsupported {
        return wrong(u.clone());
    }
    let instance = match machine(job, &scope) {
        Ok(size) => size.map(str::to_string),
        Err((_, why)) => return wrong(why),
    };
    let most = expr::to_number(&now.strategy["max-parallel"]);
    let active = jobs.iter().filter(|q| q.id == now.id && q.state == State::Active).count();
    if job.strategy.is_some() && most.is_finite() && most >= 1.0 && active as f64 >= most {
        return Turn::Wait;
    }
    let concurrency = match group(&job.concurrency, &scope) {
        Ok(c) => c,
        Err(e) => return wrong(format!("jobs.{}.{e}", job.id)),
    };
    let continues = match job.continue_on_error.as_ref().map(|v| expr::eval_deep(v, &scope)).transpose() {
        Ok(v) => v.is_some_and(|v| expr::truthy(&v)),
        Err(e) => return wrong(format!("jobs.{}.continue-on-error: {e}", job.id)),
    };
    let (names, all_secrets) = secrets(wf, job, &scope);
    Turn::Ready(Box::new(Ready { key: now.key.clone(), needs, concurrency, continues, secrets: names.into_iter().collect(), all_secrets, instance }))
}

fn holds(job: &Job, scope: &Scope) -> Result<bool, String> {
    expr::parse_condition(job.cond.as_deref().unwrap_or_default())
        .and_then(|e| e.eval(scope))
        .map(|v| expr::truthy(&v))
        .map_err(|e| format!("jobs.{}.if: {e}", job.id))
}

/// `needs.<id>.result` and `.outputs`. A matrix's result is the worst of its jobs', and its outputs
/// are merged in order, a later job's over an earlier's.
fn needs_context(job: &Job, jobs: &[JobNow]) -> Value {
    let mut out = Map::new();
    for id in &job.needs {
        let of = || jobs.iter().filter(|q| &q.id == id);
        let result = ["failure", "cancelled", "skipped"].into_iter().find(|r| of().any(|q| q.result() == *r)).unwrap_or("success");
        let outputs: Map<String, Value> = of().flat_map(|q| q.outputs.clone()).collect();
        out.insert(id.clone(), json!({"result": result, "outputs": outputs}));
    }
    Value::Object(out)
}

/// The secrets a job names, upper-cased, and whether it reads them in a way that names none.
/// `scope` works out an indexed one (`secrets[matrix.key]`).
fn secrets(wf: &Workflow, job: &Job, scope: &Scope) -> (BTreeSet<String>, bool) {
    let mut names: BTreeSet<String> = DEBUG_SECRETS.iter().map(|s| s.to_string()).collect();
    let mut all = false;
    {
        let mut see = |e: &Expr| all |= !named(e, scope, &mut names);
        each_expr(&Value::Object(wf.env.clone()), &mut see);
        each_expr(&Value::Object(job.env.clone()), &mut see);
        for d in [&wf.defaults, &job.defaults] {
            each_in(d.shell.as_deref(), &mut see);
            each_in(d.working_directory.as_deref(), &mut see);
        }
        for (_, v) in &job.outputs {
            each_in(Some(v), &mut see);
        }
        for v in job.container.iter().chain(job.services.iter().map(|(_, v)| v)) {
            each_expr(v, &mut see);
        }
        for v in [&job.timeout_minutes, &job.continue_on_error].into_iter().flatten() {
            each_expr(v, &mut see);
        }
        for s in &job.steps {
            each_in(s.name.as_deref(), &mut see);
            each_expr(&Value::Object(s.env.clone()), &mut see);
            if let Some(Ok(e)) = s.cond.as_deref().map(expr::parse_condition) {
                see(&e);
            }
            for v in [&s.timeout_minutes, &s.continue_on_error].into_iter().flatten() {
                each_expr(v, &mut see);
            }
            match &s.kind {
                StepKind::Run { script, shell, working_directory } => {
                    each_in(Some(script), &mut see);
                    each_in(shell.as_deref(), &mut see);
                    each_in(working_directory.as_deref(), &mut see);
                }
                StepKind::Uses { action, with } => {
                    each_in(Some(action), &mut see);
                    each_expr(&Value::Object(with.clone()), &mut see);
                }
            }
        }
    }
    // The job's own token, which isn't one of the repository's.
    names.remove("GITHUB_TOKEN");
    (names, all)
}

/// Adds the secrets `e` names to `names`. False when it reads `secrets` without saying which.
fn named(e: &Expr, scope: &Scope, names: &mut BTreeSet<String>) -> bool {
    let is_secrets = |e: &Expr| matches!(e, Expr::Context(c) if c == "secrets");
    match e {
        Expr::Prop(of, name) if is_secrets(of) => {
            names.insert(name.to_ascii_uppercase());
            true
        }
        Expr::Index(of, at) if is_secrets(of) => {
            // What its step alone knows (env, steps, another secret) can't be worked out here.
            let mut reads = Vec::new();
            at.contexts(&mut reads);
            let known = reads.iter().all(|c| scope.contexts.contains_key(c)) && !at.has_status_fn() && !calls_hash_files(at);
            match at.eval(scope) {
                Ok(Value::String(name)) if known => {
                    names.insert(name.to_ascii_uppercase());
                    true
                }
                _ => {
                    named(at, scope, names);
                    false
                }
            }
        }
        Expr::Context(c) => c != "secrets",
        Expr::Lit(_) => true,
        Expr::Prop(e, _) | Expr::Filter(e) | Expr::Not(e) => named(e, scope, names),
        Expr::Index(a, b) | Expr::Bin(a, _, b) => {
            let a = named(a, scope, names);
            named(b, scope, names) && a
        }
        // Every argument, not only up to the first unnamed one: each adds what it names.
        Expr::Call(_, args) => {
            let mut ok = true;
            for a in args {
                ok &= named(a, scope, names);
            }
            ok
        }
    }
}

fn calls_hash_files(e: &Expr) -> bool {
    match e {
        Expr::Call(n, a) => n == "hashfiles" || a.iter().any(calls_hash_files),
        Expr::Prop(e, _) | Expr::Filter(e) | Expr::Not(e) => calls_hash_files(e),
        Expr::Index(a, b) | Expr::Bin(a, _, b) => calls_hash_files(a) || calls_hash_files(b),
        Expr::Lit(_) | Expr::Context(_) => false,
    }
}

/// Every expression in a value's strings, keys included.
fn each_expr(v: &Value, see: &mut dyn FnMut(&Expr)) {
    match v {
        Value::String(s) => each_in(Some(s), see),
        Value::Array(a) => a.iter().for_each(|v| each_expr(v, see)),
        Value::Object(m) => m.iter().for_each(|(k, v)| {
            each_in(Some(k), see);
            each_expr(v, see);
        }),
        _ => {}
    }
}

fn each_in(s: Option<&str>, see: &mut dyn FnMut(&Expr)) {
    let Some(s) = s.filter(|s| expr::has_template(s)) else { return };
    // One that doesn't parse was refused with its file.
    for p in expr::template(s).unwrap_or_default() {
        if let Part::Expr(e) = p {
            see(&e);
        }
    }
}

/// `inputs` for a workflow_dispatch: given values typed, defaults filled, required checked.
fn inputs(wf: &Workflow, e: &Event) -> Result<Value, String> {
    let mut out = Map::new();
    let Some(disp) = wf.on.workflow_dispatch.as_ref().filter(|_| e.event == "workflow_dispatch") else {
        return Ok(Value::Object(out));
    };
    let given = e.inputs.clone().unwrap_or_default();
    for i in &disp.inputs {
        let v = given.get(&i.name).cloned().filter(|v| !v.is_null()).or_else(|| i.default.clone());
        let v = match (v, i.kind.as_str()) {
            (None, _) if i.required => return Err(format!("Input '{}' is required by {}", i.name, wf.path)),
            (None, "boolean") => json!(false),
            (None, _) => json!(""),
            (Some(v), "boolean") => json!(v == json!(true) || expr::to_string(&v) == "true"),
            (Some(v), "number") => {
                let n = expr::to_number(&v);
                if n.is_nan() {
                    return Err(format!("Input '{}' must be a number, got {}", i.name, expr::to_string(&v)));
                }
                expr::num(n)
            }
            (Some(v), kind) => {
                let s = expr::to_string(&v);
                if kind == "choice" && !i.options.contains(&s) {
                    return Err(format!("Input '{}' must be one of {}, got {s:?}", i.name, i.options.join(", ")));
                }
                json!(s)
            }
        };
        out.insert(i.name.clone(), v);
    }
    if let Some(k) = given.keys().find(|k| !disp.inputs.iter().any(|i| &&i.name == k)) {
        let names: Vec<&str> = disp.inputs.iter().map(|i| i.name.as_str()).collect();
        return Err(format!("Unexpected input '{k}': {} defines {}", wf.path, names.join(", ")));
    }
    Ok(Value::Object(out))
}

/// The head commit's subject (its message's first line, at most 256 characters).
fn subject(commit: &Value) -> Option<String> {
    let line = commit.get("message")?.as_str()?.lines().next()?.trim();
    (!line.is_empty()).then(|| line.chars().take(256).collect())
}

/// The `github` context, without what only the run (its id, number, attempt) and the job know.
fn github_context(e: &Event, wf: &Workflow, commit: &Value, inputs: &Value) -> Value {
    let (owner, name) = e.repo.split_once('/').unwrap_or(("", &e.repo));
    let ref_name = e.git_ref.strip_prefix("refs/heads/").or_else(|| e.git_ref.strip_prefix("refs/tags/")).unwrap_or(&e.git_ref);
    let ref_type = if e.git_ref.starts_with("refs/tags/") { "tag" } else { "branch" };
    let mut repository = json!({"full_name": e.repo, "name": name, "owner": {"login": owner}});
    // What actions read of the repository beyond its name: where it is, and its default branch
    // (paths-filter compares a push with it, for one).
    if !e.server_url.is_empty() {
        repository["html_url"] = json!(format!("{}/{}", e.server_url, e.repo));
        repository["clone_url"] = json!(format!("{}/{}.git", e.server_url, e.repo));
        repository["url"] = json!(format!("{}/api/v3/repos/{}", e.server_url, e.repo));
    }
    if let Some(b) = &e.default_branch {
        repository["default_branch"] = json!(b);
        repository["master_branch"] = json!(b);
    }
    let sender = json!({"login": e.actor});
    let mut event = match e.event.as_str() {
        "push" => json!({
            "ref": e.git_ref,
            "before": e.before.as_deref().unwrap_or(ZERO),
            "after": e.sha,
            "created": e.before.as_deref().is_none_or(|b| b == ZERO),
            "deleted": false,
            "head_commit": commit,
            "pusher": {"name": e.actor},
        }),
        // pull_request_target's run is at the base's tip (e.sha), so its head sha is the payload's
        // (eventBodyOf), which replaces this pull_request below.
        "pull_request" | "pull_request_target" => {
            let pr = e.pr.clone().unwrap_or_default();
            json!({
                "action": pr.action.unwrap_or_else(|| "synchronize".into()),
                "number": pr.number,
                "pull_request": {
                    "number": pr.number,
                    "user": {"login": pr.author.unwrap_or_else(|| e.actor.clone())},
                    // head.repo: the base itself, or the fork (as on GitHub, `fork: true`).
                    "head": {
                        "ref": pr.head_ref,
                        "sha": e.sha,
                        "repo": {"full_name": if pr.fork { pr.head_repo.unwrap_or_default() } else { e.repo.clone() }, "fork": pr.fork},
                    },
                    "base": {"ref": pr.base_ref, "sha": pr.base_sha},
                },
            })
        }
        "merge_group" => {
            let m = e.merge_group.clone().unwrap_or_default();
            json!({
                "action": "checks_requested",
                "merge_group": {"head_sha": e.sha, "head_ref": e.git_ref, "base_sha": m.base_sha, "base_ref": m.base_ref, "head_commit": commit},
            })
        }
        "workflow_dispatch" => {
            let given: Map<String, Value> = inputs.as_object().into_iter().flatten().map(|(k, v)| (k.clone(), json!(expr::to_string(v)))).collect();
            json!({"inputs": given, "ref": e.git_ref, "workflow": wf.path})
        }
        _ => json!({}),
    };
    if let Value::Object(o) = &mut event {
        o.insert("repository".into(), repository);
        o.insert("sender".into(), sender);
        o.extend(e.payload.clone().unwrap_or_default());
    }
    let (head_ref, base_ref) = match &e.pr {
        Some(p) if e.event == "pull_request" || e.event == "pull_request_target" => (p.head_ref.as_str(), p.base_ref.as_str()),
        _ => ("", ""),
    };
    let url = |path: &str| if e.server_url.is_empty() { String::new() } else { format!("{}{path}", e.server_url) };
    json!({
        "event_name": e.event,
        "event": event,
        "sha": e.sha,
        "ref": e.git_ref,
        "ref_name": ref_name,
        "ref_type": ref_type,
        "ref_protected": false,
        "head_ref": head_ref,
        "base_ref": base_ref,
        "repository": e.repo,
        "repository_owner": owner,
        "actor": e.actor,
        "triggering_actor": e.actor,
        "workflow": wf.display_name(),
        "workflow_ref": format!("{}/{}@{}", e.repo, wf.path, e.git_ref),
        "server_url": e.server_url,
        "api_url": url("/api/v3"),
        "graphql_url": url("/api/graphql"),
        "token": "",
        "retention_days": "90",
        "run_id": RUN_ID,
        "run_number": RUN_NUMBER,
        "run_attempt": e.run_attempt.unwrap_or(1).to_string(),
    })
}
