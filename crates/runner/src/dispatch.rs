//! A dispatch, end to end: fetch the commit, find workflows, evaluate `on:` filters, expand
//! matrices, register runs with the gateway, and run each run's jobs in `needs` order with
//! bounded parallelism, fail-fast and max-parallel.

use crate::gateway::{ConcurrencyReq, Dispatch, Gateway, JobEntry, RegisterReq};
use crate::git::{self, Store};
use crate::job::{self, Config, Outcome, Plan, RunEnv};
use crate::workflow::expr::{self, Scope};
use crate::workflow::{self, Workflow, filter, matrix};
use gix::ObjectId;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::time::{Duration, Instant};

pub type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// Limits how many jobs run at once across the whole runner.
pub struct Slots {
    free: Mutex<usize>,
    cv: Condvar,
}

impl Slots {
    pub fn new(n: usize) -> Arc<Slots> {
        Arc::new(Slots { free: Mutex::new(n.max(1)), cv: Condvar::new() })
    }
    /// Take a slot, calling `waiting` every `every` while none is free: a job waiting its turn
    /// still reports, or the gateway ends its run as one whose runner went quiet (10 minutes).
    pub(crate) fn take_reporting(&self, every: Duration, mut waiting: impl FnMut()) {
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
    pub(crate) fn give(&self) {
        *self.free.lock().unwrap() += 1;
        self.cv.notify_one();
    }
}

/// Runner-wide state shared by dispatches.
pub struct Shared {
    pub cfg: Arc<Config>,
    pub gw: Arc<dyn Gateway>,
    pub slots: Arc<Slots>,
    /// Cancel flags of runs in progress, by run id (shared by every dispatch's view).
    pub runs: Arc<Mutex<HashMap<u64, Arc<AtomicBool>>>>,
    /// Cancel flags of jobs run one at a time (one.rs), by `<repoId>/<jobId>`.
    pub jobs: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    /// Runs cancelled before (or while) they registered.
    pub cancelled: Arc<Mutex<HashSet<u64>>>,
}

impl Shared {
    pub fn cancel(&self, run_id: u64) -> bool {
        let mut c = self.cancelled.lock().unwrap();
        if c.len() > 10_000 {
            c.clear();
        }
        c.insert(run_id);
        match self.runs.lock().unwrap().get(&run_id) {
            Some(f) => {
                f.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }
}

const ZERO: &str = "0000000000000000000000000000000000000000";

fn oid(s: &str) -> Option<ObjectId> {
    (s.len() == 40 && s != ZERO).then(|| ObjectId::from_hex(s.as_bytes()).ok()).flatten()
}

/// Handle one dispatch to completion (blocking). Errors that stop it are logged; runs already
/// registered get their jobs failed with the reason.
pub fn handle(sh: &Arc<Shared>, d: Dispatch) {
    // Everything this dispatch asks of the gateway carries its own token, never another's.
    let sh = &Arc::new(Shared { cfg: sh.cfg.clone(), gw: sh.gw.scoped(&d.token, &d.dispatch_id), slots: sh.slots.clone(), jobs: sh.jobs.clone(), runs: sh.runs.clone(), cancelled: sh.cancelled.clone() });
    if let Err(e) = handle_inner(sh, &d) {
        report_failed(sh, &d, None, &e.to_string());
    }
    let dir = sh.cfg.data.join("dispatch").join(job::sanitize(&d.dispatch_id));
    std::fs::remove_dir_all(dir).ok();
}

fn handle_inner(sh: &Arc<Shared>, d: &Dispatch) -> Res<()> {
    let sha = oid(&d.sha).ok_or_else(|| format!("sha {:?} isn't a commit id", d.sha))?;
    let base: Option<ObjectId> = match d.event.as_str() {
        "push" => d.before.as_deref().and_then(oid),
        "pull_request" => d.pr.as_ref().and_then(|p| oid(&p.base_sha)),
        "merge_group" => d.merge_group.as_ref().and_then(|m| oid(&m.base_sha)),
        _ => None,
    };
    // The workflow files first, read by the gateway's engine: a push without any fetches nothing.
    // Past the engine's caps: none run (never a silent subset), and the failure shows as a run.
    let files = match sh.gw.workflows(&d.repo, &d.sha) {
        Err(e) if e.to_string() == crate::gateway::WORKFLOWS_TOO_BIG => {
            let r = invalid_run(sh, d, ".github/workflows", ".github/workflows", crate::gateway::WORKFLOWS_TOO_BIG);
            settled(sh, d, &[]);
            return r;
        }
        r => r?,
    };
    let files: Vec<(String, Vec<u8>)> = files.into_iter().filter(|(p, _)| d.workflow.as_ref().is_none_or(|w| w == p)).collect();
    if files.is_empty() {
        settled(sh, d, &[]);
        return Ok(());
    }
    // No sandbox, and no operator's GITHOST_RUNNER_ALLOW_UNISOLATED: nothing runs, and each
    // workflow's run says why (fail closed, visibly). Nothing is fetched.
    if let Some(why) = sh.cfg.sandbox.refusal() {
        let refused = Refused::default();
        for (path, _) in &files {
            refused.note(sh, d, path, failed_run(sh, d, path, path, "No sandbox on this runner", &why));
        }
        settled(sh, d, &files.iter().map(|(p, _)| p.clone()).collect::<Vec<_>>());
        return refused.all_of(files.len());
    }
    let parsed: Vec<(String, Result<Workflow, String>)> = files
        .into_iter()
        .map(|(path, bytes)| {
            let src = String::from_utf8_lossy(&bytes).to_string();
            let wf = workflow::parse(&path, &src).map_err(|errs| errs.to_string());
            (path, wf)
        })
        .collect();
    // No blobs: the commit for the github context, and for `paths` filters the trees to diff
    // (with the base, or the parent); jobs fetch the whole tree when they check out.
    let paths = d.rerun.is_none() && d.payload.is_none() && parsed.iter().any(|(_, w)| w.as_ref().is_ok_and(|w| filter::needs_paths(&w.on, &d.event)));
    let dir = sh.cfg.data.join("dispatch").join(job::sanitize(&d.dispatch_id));
    std::fs::remove_dir_all(&dir).ok();
    let git_base = sh.gw.git_base(&d.repo);
    let meta_dir = dir.join("meta");
    let mut wants = vec![sha];
    let (depth, filter) = if paths {
        wants.extend(base.filter(|b| *b != sha));
        (if base.is_some() || d.event != "push" { 1 } else { 2 }, "blob:none")
    } else {
        (1, "tree:0")
    };
    let store = match git::fetch_filtered(&git_base, sh.gw.secret(), &wants, depth, Some(filter), &meta_dir) {
        Ok(s) => s,
        Err(e) if wants.len() > 1 => {
            eprintln!("runner: dispatch {}: fetching with the base failed ({e}); without it", d.dispatch_id);
            std::fs::remove_dir_all(&meta_dir).ok();
            git::fetch_filtered(&git_base, sh.gw.secret(), &[sha], 1, Some(filter), &meta_dir)?
        }
        Err(e) => return Err(e),
    };
    let store = Arc::new(git::Snapshot::new(store, git_base, sh.gw.secret().to_string(), dir.clone()));

    // Changed files, for paths filters: lazily, once.
    let mut changed: Option<Option<Vec<String>>> = None;
    let mut changed_files = |store: &Store| -> Option<Vec<String>> {
        changed
            .get_or_insert_with(|| {
                let new = store.commit_tree(&sha).ok()?;
                let old = match base.filter(|b| store.has(b)) {
                    Some(b) => Some(store.commit_tree(&b).ok()?),
                    None if d.event == "push" => match store.commit_parents(&sha).ok()?.first() {
                        Some(p) if store.has(p) => Some(store.commit_tree(p).ok()?),
                        Some(_) => return None,
                        None => None,
                    },
                    None => return None,
                };
                store.diff(old.as_ref(), &new).ok()
            })
            .clone()
    };

    let mut threads = Vec::new();
    let refused = Arc::new(Refused::default());
    // The workflows that register a run, started or shown invalid: githost drops the rest's
    // queued runs once the loop has judged them all.
    let mut keep: Vec<String> = Vec::new();
    for (path, wf) in parsed {
        let wf = match wf {
            Ok(w) => w,
            Err(errs) => {
                refused.note(sh, d, &path, invalid_run(sh, d, &path, &path, &format!("Invalid workflow file: {}\n{errs}", path)));
                keep.push(path);
                continue;
            }
        };
        // Triggering.
        let fires = if d.rerun.is_some() || d.payload.is_some() {
            true
        } else {
            let pr_action = d.pr.as_ref().and_then(|p| p.action.clone());
            let git_ref = match d.event.as_str() {
                "pull_request" => d.pr.as_ref().map(|p| p.base_ref.clone()).unwrap_or_default(),
                // As on GitHub: a merge group's branch filters match the branch it merges into.
                "merge_group" => d.merge_group.as_ref().map(|m| m.base_ref.clone()).unwrap_or_default(),
                _ => d.git_ref.clone(),
            };
            let ch = if filter::needs_paths(&wf.on, &d.event) { changed_files(&store.meta) } else { None };
            filter::triggers(&wf.on, &filter::Event { name: &d.event, git_ref: &git_ref, changed: ch.as_deref(), action: pr_action.as_deref() })
        };
        if !fires {
            continue;
        }
        keep.push(path.clone());
        let inputs = match inputs(&wf, d) {
            Ok(i) => i,
            Err(e) => {
                refused.note(sh, d, &path, invalid_run(sh, d, &path, &wf.display_name(), &e));
                continue;
            }
        };
        let sh = sh.clone();
        let d = d.clone();
        let (store, refused) = (store.clone(), refused.clone());
        threads.push(std::thread::spawn(move || refused.note(&sh, &d, &path, run_workflow(&sh, &d, store, sha, wf, inputs))));
    }
    settled(sh, d, &keep);
    for t in threads {
        t.join().ok();
    }
    refused.all_of(keep.len())
}

/// The workflows of a dispatch this runner couldn't go on with, and why the last one.
#[derive(Default)]
struct Refused(Mutex<(usize, String)>);

impl Refused {
    /// `outcome` of `path`: an error (githost refused its registration, say) is told githost, so
    /// its run ends failed with the reason rather than staying queued.
    fn note(&self, sh: &Arc<Shared>, d: &Dispatch, path: &str, outcome: Res<()>) {
        let Err(e) = outcome else { return };
        let why = e.to_string();
        report_failed(sh, d, Some(path), &why);
        let mut r = self.0.lock().unwrap();
        *r = (r.0 + 1, why);
    }

    /// An error, the last one's, when it was every one of the dispatch's `n`: none of it went on.
    fn all_of(&self, n: usize) -> Res<()> {
        let r = self.0.lock().unwrap();
        if n > 0 && r.0 == n { Err(r.1.clone().into()) } else { Ok(()) }
    }
}

/// Log that `workflow` (or, with none, the dispatch) can't go on, and tell githost.
fn report_failed(sh: &Arc<Shared>, d: &Dispatch, workflow: Option<&str>, why: &str) {
    eprintln!("runner: dispatch {}: {}{why}", d.dispatch_id, workflow.map(|w| format!("{w}: ")).unwrap_or_default());
    if let Err(e) = sh.gw.failed(workflow, why) {
        eprintln!("runner: dispatch {}: {e}", d.dispatch_id);
    }
}

/// Tell githost which workflows this dispatch registers runs for. Only what it shows is at
/// stake (a queued run for a workflow that never starts), so a failure is logged, not fatal.
fn settled(sh: &Arc<Shared>, d: &Dispatch, keep: &[String]) {
    if let Err(e) = sh.gw.settled(keep) {
        eprintln!("runner: dispatch {}: settling its workflows: {e}", d.dispatch_id);
    }
}

/// `inputs` for a workflow_dispatch: given values typed, defaults filled, required checked.
fn inputs(wf: &Workflow, d: &Dispatch) -> Result<Value, String> {
    let given = d.inputs.clone().unwrap_or_default();
    let mut out = Map::new();
    if d.event != "workflow_dispatch" {
        return Ok(Value::Object(out));
    }
    let Some(disp) = &wf.on.workflow_dispatch else { return Ok(Value::Object(out)) };
    for i in &disp.inputs {
        let v = given.get(&i.name).cloned().filter(|v| !v.is_null()).or_else(|| i.default.clone());
        let v = match v {
            None if i.required => return Err(format!("Input '{}' is required by {}", i.name, wf.path)),
            None => match i.kind.as_str() {
                "boolean" => json!(false),
                _ => json!(""),
            },
            Some(v) => match i.kind.as_str() {
                "boolean" => json!(expr::to_string(&v) == "true" || v == json!(true)),
                "number" => {
                    let n = expr::to_number(&v);
                    if n.is_nan() {
                        return Err(format!("Input '{}' must be a number, got {}", i.name, expr::to_string(&v)));
                    }
                    expr::num(n)
                }
                "choice" => {
                    let s = expr::to_string(&v);
                    if !i.options.contains(&s) {
                        return Err(format!("Input '{}' must be one of {}, got {s:?}", i.name, i.options.join(", ")));
                    }
                    json!(s)
                }
                _ => json!(expr::to_string(&v)),
            },
        };
        out.insert(i.name.clone(), v);
    }
    for k in given.keys() {
        if !disp.inputs.iter().any(|i| &i.name == k) {
            return Err(format!("Unexpected input '{k}': {} defines {}", wf.path, disp.inputs.iter().map(|i| i.name.as_str()).collect::<Vec<_>>().join(", ")));
        }
    }
    Ok(Value::Object(out))
}

/// A run for a workflow that can't run: one "(workflow)" job, failed with the reason.
fn invalid_run(sh: &Arc<Shared>, d: &Dispatch, path: &str, name: &str, message: &str) -> Res<()> {
    failed_run(sh, d, path, name, "Invalid workflow file", message)
}

/// A run of one failed job, `job_name`, whose log is `message`: nothing ran.
fn failed_run(sh: &Arc<Shared>, d: &Dispatch, path: &str, name: &str, job_name: &str, message: &str) -> Res<()> {
    let req = RegisterReq {
        dispatch_id: d.dispatch_id.clone(),
        repo: d.repo.clone(),
        workflow_path: path.into(),
        workflow_name: name.into(),
        sha: d.sha.clone(),
        git_ref: d.git_ref.clone(),
        event: d.event.clone(),
        actor: d.actor.clone(),
        run_id: d.rerun.as_ref().map(|r| r.run_id),
        jobs: vec![JobEntry { key: "(workflow)".into(), name: job_name.into(), needs: vec![], permissions: None }],
        concurrency: None,
        title: None,
    };
    let reg = sh.gw.register(&req)?;
    // Held for approval (a fork's): it has no job to fail yet.
    let Some(&job_id) = reg.job_ids.get("(workflow)") else { return Ok(()) };
    let now = job::now();
    let mut text = String::new();
    for l in message.lines() {
        text.push_str(&format!("{now} ##[error]{l}\n"));
    }
    let mut m = crate::log::Masker::new();
    for v in reg.secrets.values() {
        m.add(v);
    }
    let text = m.mask_str(&text);
    // On the run's page as well as in the log.
    let why = crate::gateway::Annotation { path: path.into(), start_line: 1, end_line: 1, start_column: None, end_column: None, annotation_level: "failure".into(), title: Some(job_name.into()), message: m.mask_str(message).chars().take(4096).collect() };
    if let Err(e) = sh.gw.log_part(&d.repo, job_id, 0, text.as_bytes()) {
        eprintln!("runner: {e}");
    }
    sh.gw.log_whole(&d.repo, job_id, text.as_bytes()).ok();
    let st = crate::gateway::JobStatus { status: "completed".into(), conclusion: Some("failure".into()), started_at: Some(now.clone()), completed_at: Some(now), steps: vec![], annotations: vec![why], annotations_dropped: 0, outputs: None };
    sh.gw.job_status(&d.repo, job_id, &st)?;
    Ok(())
}

/// `github.event` for an event githost judged: its payload, over what every event has.
/// The `github.event` githost gave: an event it judged (`payload`), or a pull's GitHub body
/// (`pullPayload`, whose workflows are judged here all the same). None: the runner makes its own.
fn given_event(d: &Dispatch) -> Option<&Map<String, Value>> {
    d.payload.as_ref().or_else(|| d.pull_payload.as_ref().filter(|_| d.event == "pull_request"))
}

fn judged_event(payload: &Map<String, Value>, wf: &Workflow, repository: Value, sender: Value) -> Value {
    let mut event = Map::from_iter([("workflow".into(), json!(wf.path)), ("repository".into(), repository), ("sender".into(), sender)]);
    event.extend(payload.clone());
    Value::Object(event)
}

fn github_context(d: &Dispatch, wf: &Workflow, store: &Store, sha: ObjectId, inputs: &Value) -> Value {
    let (owner, name) = d.repo.split_once('/').unwrap_or(("", &d.repo));
    let ref_name = d.git_ref.strip_prefix("refs/heads/").or_else(|| d.git_ref.strip_prefix("refs/tags/")).unwrap_or(&d.git_ref).to_string();
    let ref_type = if d.git_ref.starts_with("refs/tags/") { "tag" } else { "branch" };
    let repository = json!({"full_name": d.repo, "name": name, "owner": {"login": owner}});
    let sender = json!({"login": d.actor});
    let head_commit = store.commit_info(&sha).unwrap_or(Value::Null);
    let event = match (d.event.as_str(), given_event(d)) {
        (_, Some(payload)) => judged_event(payload, wf, repository, sender),
        ("push", _) => json!({
            "ref": d.git_ref,
            "before": d.before.clone().unwrap_or_else(|| ZERO.into()),
            "after": d.sha,
            "created": d.before.as_deref().is_none_or(|b| b == ZERO),
            "deleted": false,
            "head_commit": head_commit,
            "pusher": {"name": d.actor},
            "repository": repository,
            "sender": sender,
        }),
        ("pull_request", _) => {
            let pr = d.pr.clone().unwrap_or_default();
            json!({
                "action": pr.action.clone().unwrap_or_else(|| "synchronize".into()),
                "number": pr.number,
                "pull_request": {
                    "number": pr.number,
                    "user": {"login": pr.author.clone().unwrap_or_else(|| d.actor.clone())},
                    // head.repo: the base itself, or the fork (as on GitHub, `fork: true`).
                    "head": {
                        "ref": pr.head_ref,
                        "sha": d.sha,
                        "repo": if pr.fork {
                            json!({"full_name": pr.head_repo.clone().unwrap_or_default(), "fork": true})
                        } else {
                            json!({"full_name": d.repo, "fork": false})
                        },
                    },
                    "base": {"ref": pr.base_ref, "sha": pr.base_sha},
                },
                "repository": repository,
                "sender": sender,
            })
        }
        ("merge_group", _) => {
            let m = d.merge_group.clone().unwrap_or_default();
            json!({
                "action": "checks_requested",
                "merge_group": {
                    "head_sha": d.sha,
                    "head_ref": d.git_ref,
                    "base_sha": m.base_sha,
                    "base_ref": m.base_ref,
                    "head_commit": head_commit,
                },
                "repository": repository,
                "sender": sender,
            })
        }
        _ => json!({
            "inputs": inputs.as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), json!(expr::to_string(v)))).collect::<Map<_, _>>()).unwrap_or_default(),
            "ref": d.git_ref,
            "workflow": wf.path,
            "repository": repository,
            "sender": sender,
        }),
    };
    let (head_ref, base_ref) = match &d.pr {
        Some(p) if d.event == "pull_request" => (p.head_ref.clone(), p.base_ref.clone()),
        _ => (String::new(), String::new()),
    };
    json!({
        "event_name": d.event,
        "event": event,
        "sha": d.sha,
        "ref": d.git_ref,
        "ref_name": ref_name,
        "ref_type": ref_type,
        "ref_protected": false,
        "head_ref": head_ref,
        "base_ref": base_ref,
        "repository": d.repo,
        "repository_owner": owner,
        "actor": d.actor,
        "triggering_actor": d.actor,
        "workflow": wf.display_name(),
        "workflow_ref": format!("{}/{}@{}", d.repo, wf.path, d.git_ref),
        "server_url": "",
        "api_url": "",
        "token": "",
        "retention_days": "90",
        "run_id": "",
        "run_number": "",
        "run_attempt": "",
    })
}

/// Expand a workflow's jobs into plans (matrix combinations), keyed and named as on GitHub.
pub fn plan(wf: &Workflow, scope: &Scope) -> Vec<Plan> {
    let mut plans: Vec<Plan> = Vec::new();
    let mut keys_of: HashMap<&str, Vec<String>> = HashMap::new();
    for (idx, j) in wf.jobs.iter().enumerate() {
        let mut combos: Vec<Map<String, Value>> = vec![Map::new()];
        let mut error = None;
        let mut fail_fast = true;
        let mut max_parallel = Value::Null;
        if let Some(st) = &j.strategy {
            match matrix::expand(&st.matrix, scope) {
                Ok(c) => combos = c,
                Err(e) => error = Some(format!("jobs.{}: {e}", j.id)),
            }
            if let Some(v) = &st.fail_fast {
                fail_fast = expr::eval_deep(v, scope).map(|v| expr::truthy(&v)).unwrap_or(true);
            }
            if let Some(v) = &st.max_parallel {
                max_parallel = expr::eval_deep(v, scope).unwrap_or(Value::Null);
            }
        }
        let total = combos.len();
        let mut keys = Vec::new();
        let mut seen = HashSet::new();
        for (i, m) in combos.into_iter().enumerate() {
            let mut key = if j.strategy.is_some() && error.is_none() { matrix::default_name(&j.id, &m) } else { j.id.clone() };
            if !seen.insert(key.clone()) {
                key = format!("{key} #{}", i + 1);
                seen.insert(key.clone());
            }
            let mut s = scope.clone();
            s.set("matrix", Value::Object(m.clone()));
            let name = match &j.name {
                Some(n) => expr::eval_string(n, &s).unwrap_or_else(|_| n.clone()),
                None => key.clone(),
            };
            let name = if j.name.is_some() && j.strategy.is_some() && !j.name.as_deref().is_some_and(expr::has_template) && total > 1 {
                // A fixed name on a matrix job: GitHub appends the values.
                matrix::default_name(&name, &m)
            } else {
                name
            };
            keys.push(key.clone());
            let strategy = json!({"fail-fast": fail_fast, "job-index": i, "job-total": total, "max-parallel": if max_parallel.is_null() { json!(total) } else { max_parallel.clone() }});
            plans.push(Plan { key, name, job: idx, matrix: m, strategy, needs: Vec::new(), error: error.clone() });
        }
        keys_of.insert(&j.id, keys);
    }
    for p in plans.iter_mut() {
        let j = &wf.jobs[p.job];
        p.needs = j.needs.iter().flat_map(|n| keys_of.get(n.as_str()).cloned().unwrap_or_default()).collect();
    }
    plans
}

/// The head commit's subject (its message's first line, ≤ 256 chars), from the github context:
/// a push's, or a merge group's (the queue's merge commit).
fn subject(github: &Value) -> Option<String> {
    let m = github
        .pointer("/event/head_commit/message")
        .or_else(|| github.pointer("/event/merge_group/head_commit/message"))?
        .as_str()?;
    let line = m.lines().next()?.trim();
    (!line.is_empty()).then(|| line.chars().take(256).collect())
}

/// The `vars` context: the repository's variables as of the dispatch.
fn vars_context(d: &Dispatch) -> Value {
    Value::Object(d.vars.iter().map(|(k, v)| (k.clone(), json!(v))).collect())
}

fn run_workflow(sh: &Arc<Shared>, d: &Dispatch, store: Arc<git::Snapshot>, sha: ObjectId, wf: Workflow, inputs: Value) -> Res<()> {
    let github = github_context(d, &wf, &store.meta, sha, &inputs);
    let mut scope = Scope::default();
    scope.set("github", github.clone());
    scope.set("inputs", inputs.clone());
    scope.set("vars", vars_context(d));
    let plans = plan(&wf, &scope);
    let concurrency = match wf.concurrency.as_ref().map(|c| c.eval(&scope)).transpose() {
        Ok(c) => c.flatten().map(|(group, cancel_in_progress)| ConcurrencyReq { group, cancel_in_progress }),
        Err(e) => {
            return invalid_run(sh, d, &wf.path, &wf.display_name(), &format!("{}: {e}", wf.path));
        }
    };
    let req = RegisterReq {
        dispatch_id: d.dispatch_id.clone(),
        repo: d.repo.clone(),
        workflow_path: wf.path.clone(),
        workflow_name: wf.display_name(),
        sha: d.sha.clone(),
        git_ref: d.git_ref.clone(),
        event: d.event.clone(),
        actor: d.actor.clone(),
        run_id: d.rerun.as_ref().map(|r| r.run_id),
        jobs: plans
            .iter()
            .map(|p| JobEntry { key: p.key.clone(), name: p.name.clone(), needs: p.needs.clone(), permissions: Some(crate::workflow::job_permissions(&wf, &wf.jobs[p.job])) })
            .collect(),
        concurrency,
        title: subject(&github),
    };
    let reg = sh.gw.register(&req)?;
    if reg.cancelled || sh.cancelled.lock().unwrap().contains(&reg.run_id) {
        return Ok(());
    }
    // Another run holds the workflow's concurrency group: wait for it, or for being replaced.
    if reg.concurrency.as_deref() == Some("pending") && wait_for_group(sh.gw.as_ref(), &sh.cfg, &d.repo, "runs", reg.run_id, None)? != "running" {
        return Ok(());
    }
    if reg.concurrency.as_deref() == Some("cancelled") {
        return Ok(());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    sh.runs.lock().unwrap().insert(reg.run_id, cancel.clone());
    let mut github = github;
    github["run_id"] = json!(reg.run_id.to_string());
    github["run_number"] = json!(reg.run_number.to_string());
    github["run_attempt"] = json!(reg.attempt.to_string());
    if let Some(u) = reg.server_url.as_deref().map(|u| u.trim_end_matches('/')).filter(|u| !u.is_empty()) {
        github["server_url"] = json!(u);
        github["api_url"] = json!(format!("{u}/api/v3"));
    }
    let branch = d.git_ref.strip_prefix("refs/heads/").filter(|_| d.event != "pull_request").map(str::to_string);
    let env = Arc::new(RunEnv {
        cfg: sh.cfg.clone(),
        gw: sh.gw.clone(),
        repo: d.repo.clone(),
        store: store.objects.clone(),
        token: None,
        reports_outputs: false,
        all_secrets: false,
        sha,
        branch,
        workflow: Arc::new(wf),
        github,
        inputs,
        secrets: reg.secrets.clone(),
        vars: vars_context(d),
        cancel: cancel.clone(),
    });
    // Which jobs run: all, or on a re-run the named ones and everything that depends on them.
    let selected: HashSet<String> = match d.rerun.as_ref().and_then(|r| r.jobs.clone()) {
        Some(keys) => {
            let mut set: HashSet<String> = keys.into_iter().collect();
            loop {
                let before = set.len();
                for p in &plans {
                    if p.needs.iter().any(|n| set.contains(n)) {
                        set.insert(p.key.clone());
                    }
                }
                if set.len() == before {
                    break;
                }
            }
            set
        }
        None => plans.iter().map(|p| p.key.clone()).collect(),
    };
    schedule(sh, &env, &plans, &reg.job_ids, &selected);
    sh.runs.lock().unwrap().remove(&reg.run_id);
    Ok(())
}

/// Whether a matrix job's outcome cancels its siblings. `result` is the failure that counts:
/// continue-on-error makes it a success, and then the siblings carry on, as on GitHub. A refused job
/// counts only where the workflow writes `fail-fast`, since by default it would cancel, within
/// seconds, every job that could have run.
fn cancels_siblings(wf: &Workflow, p: &Plan, out: &Outcome) -> bool {
    let Some(st) = &wf.jobs[p.job].strategy else { return false };
    out.result == "failure" && p.strategy["fail-fast"].as_bool().unwrap_or(true) && (!out.refused || st.fail_fast.is_some())
}

/// Run plans in `needs` order. Jobs not `selected` (a partial re-run) count as succeeded with
/// no outputs and aren't reported.
pub fn schedule(sh: &Arc<Shared>, env: &Arc<RunEnv>, plans: &[Plan], ids: &BTreeMap<String, u64>, selected: &HashSet<String>) {
    let wf = env.workflow.clone();
    let mut done: HashMap<String, Outcome> = HashMap::new();
    for p in plans {
        if !selected.contains(&p.key) {
            done.insert(p.key.clone(), Outcome::of("success"));
        }
    }
    let mut running: HashMap<String, Arc<AtomicBool>> = HashMap::new();
    let (tx, rx) = mpsc::channel::<(String, Outcome)>();
    let group_of = |p: &Plan| wf.jobs[p.job].id.clone();
    loop {
        // Fail-fast: a failed matrix job cancels its siblings.
        let mut progressed = true;
        while progressed {
            progressed = false;
            for p in plans {
                if done.contains_key(&p.key) || running.contains_key(&p.key) {
                    continue;
                }
                let group = group_of(p);
                let sibling_failed = plans.iter().any(|q| group_of(q) == group && done.get(&q.key).is_some_and(|o| cancels_siblings(&wf, q, o)));
                if !p.needs.iter().all(|n| done.contains_key(n)) && !sibling_failed {
                    continue;
                }
                let Some(&job_id) = ids.get(&p.key) else {
                    done.insert(p.key.clone(), Outcome::of("skipped"));
                    progressed = true;
                    continue;
                };
                if sibling_failed || env.cancel.load(Ordering::Relaxed) {
                    complete_without_running(env, p, job_id, "cancelled");
                    done.insert(p.key.clone(), Outcome::of("cancelled"));
                    progressed = true;
                    continue;
                }
                // needs context and the job's if.
                let needs = needs_ctx(&wf, plans, p, &done);
                let results: Vec<&str> = p.needs.iter().filter_map(|n| done.get(n)).map(|o| o.result.as_str()).collect();
                let status = expr::Status {
                    failed: results.iter().any(|r| *r == "failure"),
                    cancelled: env.cancel.load(Ordering::Relaxed),
                    blocked: results.iter().any(|r| *r == "skipped" || *r == "cancelled"),
                };
                let mut scope = Scope::default();
                scope.set("github", env.github.clone());
                scope.set("needs", needs.clone());
                scope.set("inputs", env.inputs.clone());
                scope.set("vars", env.vars.clone());
                scope.set("matrix", Value::Object(p.matrix.clone()));
                scope.set("strategy", p.strategy.clone());
                scope.status = status;
                let cond = wf.jobs[p.job].cond.clone().unwrap_or_default();
                let go = expr::parse_condition(&cond).and_then(|e| e.eval(&scope)).map(|v| expr::truthy(&v));
                match go {
                    Ok(true) => {}
                    Ok(false) => {
                        complete_without_running(env, p, job_id, "skipped");
                        done.insert(p.key.clone(), Outcome::of("skipped"));
                        progressed = true;
                        continue;
                    }
                    Err(e) => {
                        let mut p2 = p.clone();
                        p2.error = Some(format!("jobs.{}.if: {e}", wf.jobs[p.job].id));
                        start(sh, env, p2, job_id, needs, &tx, &mut running);
                        progressed = true;
                        continue;
                    }
                }
                // max-parallel within a matrix.
                let maxp = expr::to_number(&p.strategy["max-parallel"]);
                let in_group = running.keys().filter(|k| plans.iter().any(|q| &q.key == *k && group_of(q) == group)).count();
                if maxp.is_finite() && maxp >= 1.0 && in_group as f64 >= maxp {
                    continue;
                }
                // The job's concurrency group, evaluated with needs and matrix in scope.
                let group = match wf.jobs[p.job].concurrency.as_ref().map(|c| c.eval(&scope)).transpose() {
                    Ok(c) => c.flatten().map(|(group, cancel_in_progress)| ConcurrencyReq { group, cancel_in_progress }),
                    Err(e) => {
                        let mut p2 = p.clone();
                        p2.error = Some(format!("jobs.{}.{e}", wf.jobs[p.job].id));
                        start(sh, env, p2, job_id, needs, &tx, &mut running);
                        progressed = true;
                        continue;
                    }
                };
                start_in_group(sh, env, p.clone(), job_id, needs, group, &tx, &mut running);
                progressed = true;
            }
        }
        if running.is_empty() {
            break;
        }
        let Ok((key, out)) = rx.recv() else { break };
        running.remove(&key);
        // Fail-fast: cancel running siblings.
        if let Some(p) = plans.iter().find(|p| p.key == key && cancels_siblings(&wf, p, &out)) {
            let g = group_of(p);
            for (k, flag) in &running {
                if plans.iter().any(|q| &q.key == k && group_of(q) == g) {
                    flag.store(true, Ordering::Relaxed);
                }
            }
        }
        done.insert(key, out);
    }
}

/// Ask the gateway about a concurrency group until the answer isn't `pending`: `running` (ours
/// now) or `cancelled` (replaced by a newer one, or the run was cancelled; the gateway has
/// already ended it). A job's `req` goes with every ask, the first of which takes its place.
fn wait_for_group(gw: &dyn Gateway, cfg: &Config, repo: &str, kind: &str, id: u64, req: Option<&ConcurrencyReq>) -> Res<String> {
    loop {
        std::thread::sleep(cfg.concurrency_poll);
        let state = gw.concurrency(repo, kind, id, req)?;
        if state != "pending" {
            return Ok(state);
        }
    }
}

fn start(sh: &Arc<Shared>, env: &Arc<RunEnv>, p: Plan, job_id: u64, needs: Value, tx: &mpsc::Sender<(String, Outcome)>, running: &mut HashMap<String, Arc<AtomicBool>>) {
    start_in_group(sh, env, p, job_id, needs, None, tx, running)
}

/// Start a job: first, if it has a concurrency group, take its place there (waiting without a
/// slot while another run's job holds it), then run it on a slot.
#[allow(clippy::too_many_arguments)]
fn start_in_group(
    sh: &Arc<Shared>,
    env: &Arc<RunEnv>,
    mut p: Plan,
    job_id: u64,
    needs: Value,
    group: Option<ConcurrencyReq>,
    tx: &mpsc::Sender<(String, Outcome)>,
    running: &mut HashMap<String, Arc<AtomicBool>>,
) {
    let flag = Arc::new(AtomicBool::new(false));
    running.insert(p.key.clone(), flag.clone());
    let (sh, env, tx) = (sh.clone(), env.clone(), tx.clone());
    std::thread::spawn(move || {
        if let Some(req) = &group {
            let state = env.gw.concurrency(&env.repo, "jobs", job_id, Some(req)).and_then(|s| {
                if s == "pending" { wait_for_group(env.gw.as_ref(), &env.cfg, &env.repo, "jobs", job_id, Some(req)) } else { Ok(s) }
            });
            match state.as_deref() {
                Ok("running") => {}
                Ok(_) => {
                    // Replaced, or a deadlock with the run's own group: the gateway ended the job.
                    tx.send((p.key.clone(), Outcome::of("cancelled"))).ok();
                    return;
                }
                Err(e) => p.error = Some(format!("concurrency group {:?}: {e}", req.group)),
            }
        }
        sh.slots.take_reporting(sh.cfg.heartbeat, || {
            let st = crate::gateway::JobStatus { status: "queued".into(), conclusion: None, started_at: None, completed_at: None, steps: vec![], annotations: vec![], annotations_dropped: 0, outputs: None };
            if let Err(e) = env.gw.job_status(&env.repo, job_id, &st) {
                eprintln!("runner: job {job_id}: {e}");
            }
        });
        let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| job::run(&env, &p, job_id, needs, flag)));
        sh.slots.give();
        let out = out.unwrap_or_else(|_| Outcome::of("failure"));
        tx.send((p.key.clone(), out)).ok();
    });
}

fn complete_without_running(env: &RunEnv, p: &Plan, job_id: u64, conclusion: &str) {
    let now = job::now();
    let steps = env.workflow.jobs[p.job]
        .steps
        .iter()
        .enumerate()
        .map(|(i, s)| crate::gateway::StepStatus {
            number: i as u32 + 1,
            name: s.name.clone().unwrap_or_else(|| s.default_name()),
            status: "completed".into(),
            conclusion: Some(conclusion.into()),
            started_at: None,
            completed_at: None,
        })
        .collect();
    let st = crate::gateway::JobStatus { status: "completed".into(), conclusion: Some(conclusion.into()), started_at: None, completed_at: Some(now), steps, annotations: vec![], annotations_dropped: 0, outputs: None };
    if let Err(e) = env.gw.job_status(&env.repo, job_id, &st) {
        eprintln!("runner: job {job_id}: {e}");
    }
}

/// `needs.<id>.result` and `.outputs` for a plan. A matrix job's result is failure if any
/// combination failed, else cancelled/skipped if any was, else success; outputs merge in
/// completion order (the last writer wins, as on GitHub).
fn needs_ctx(wf: &Workflow, plans: &[Plan], p: &Plan, done: &HashMap<String, Outcome>) -> Value {
    let mut out = Map::new();
    for n in &wf.jobs[p.job].needs {
        let mut results = Vec::new();
        let mut outputs = Map::new();
        for q in plans.iter().filter(|q| &wf.jobs[q.job].id == n) {
            if let Some(o) = done.get(&q.key) {
                results.push(o.result.clone());
                for (k, v) in &o.outputs {
                    outputs.insert(k.clone(), v.clone());
                }
            }
        }
        let result = ["failure", "cancelled", "skipped"].into_iter().find(|r| results.iter().any(|x| x == r)).unwrap_or("success");
        out.insert(n.clone(), json!({"result": result, "outputs": outputs}));
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_waiting_for_a_slot_keeps_reporting() {
        let slots = Slots::new(1);
        slots.take_reporting(Duration::from_millis(20), || panic!("a free slot doesn't wait"));
        let (s2, calls) = (slots.clone(), Arc::new(Mutex::new(0)));
        let c2 = calls.clone();
        let t = std::thread::spawn(move || s2.take_reporting(Duration::from_millis(20), || *c2.lock().unwrap() += 1));
        std::thread::sleep(Duration::from_millis(150));
        slots.give();
        t.join().unwrap();
        assert!(*calls.lock().unwrap() >= 3, "reported {} times", calls.lock().unwrap());
    }

    #[test]
    fn plans_keys_names_needs() {
        let wf = workflow::parse(
            "w.yml",
            "on: push\njobs:\n  build:\n    runs-on: x\n    strategy:\n      matrix:\n        os: [linux, mac]\n        v: [1]\n    steps: [{run: x}]\n  named:\n    name: Test ${{ matrix.n }}\n    runs-on: x\n    strategy:\n      matrix:\n        n: [1, 2]\n    steps: [{run: x}]\n  fixed:\n    name: Lint\n    runs-on: x\n    strategy:\n      matrix:\n        n: [1, 2]\n    steps: [{run: x}]\n  deploy:\n    needs: [build, named]\n    runs-on: x\n    steps: [{run: x}]\n",
        )
        .unwrap();
        let p = plan(&wf, &Scope::default());
        let keys: Vec<&str> = p.iter().map(|p| p.key.as_str()).collect();
        assert_eq!(keys, vec!["build (linux, 1)", "build (mac, 1)", "named (1)", "named (2)", "fixed (1)", "fixed (2)", "deploy"]);
        let names: Vec<&str> = p.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, vec!["build (linux, 1)", "build (mac, 1)", "Test 1", "Test 2", "Lint (1)", "Lint (2)", "deploy"]);
        assert_eq!(p[6].needs, vec!["build (linux, 1)", "build (mac, 1)", "named (1)", "named (2)"]);
        assert_eq!(p[1].strategy["job-index"], json!(1));
        assert_eq!(p[1].strategy["job-total"], json!(2));
    }

    /// An event githost judged, as it sends one: its payload is `github.event`, over what every event has.
    #[test]
    fn a_pull_body_is_given_and_still_judged() {
        let pull = json!({
            "dispatchId": "d", "repo": "acme/app", "event": "pull_request", "actor": "ann", "sha": "a",
            "ref": "refs/pull/1/head", "pr": {"number": 1, "baseRef": "main", "baseSha": "b", "headRef": "x", "action": "labeled"},
        });
        // As an older githost sends it: no body given, so the runner makes its own, and judges.
        let old: Dispatch = serde_json::from_value(pull.clone()).unwrap();
        assert!(given_event(&old).is_none() && old.payload.is_none());
        assert_eq!(old.pr.as_ref().and_then(|p| p.action.as_deref()), Some("labeled"));
        // With GitHub's body: given, and still not taken as judged (that's `payload` alone).
        let mut with = pull.clone();
        with["pullPayload"] = json!({"action": "labeled", "label": {"name": "ready"}});
        let new: Dispatch = serde_json::from_value(with).unwrap();
        assert!(new.payload.is_none());
        assert_eq!(given_event(&new).and_then(|p| p.get("label")), Some(&json!({"name": "ready"})));
        // Only a pull's: on any other event it's no body.
        let mut push = new.clone();
        push.event = "push".into();
        assert!(given_event(&push).is_none());
    }

    #[test]
    fn judged_events() {
        let wf = workflow::parse("w.yml", "on: {schedule: [{cron: '0 0 * * *'}], issues: }\njobs: {j: {runs-on: x, steps: [{run: x}]}}\n").unwrap();
        let d: Dispatch = serde_json::from_value(json!({
            "dispatchId": "d", "repo": "acme/app", "event": "schedule", "actor": "ann",
            "sha": "a", "ref": "refs/heads/main", "workflows": ["w.yml"], "payload": {"schedule": "0 0 * * *"},
        }))
        .unwrap();
        let of = |p: &Map<String, Value>| judged_event(p, &wf, json!({"full_name": d.repo}), json!({"login": d.actor}));
        assert_eq!(
            of(d.payload.as_ref().unwrap()),
            json!({"schedule": "0 0 * * *", "workflow": "w.yml", "repository": {"full_name": "acme/app"}, "sender": {"login": "ann"}})
        );
        let opened = json!({"action": "opened", "issue": {"number": 7}, "sender": {"login": "bo", "id": 3}});
        assert_eq!(of(opened.as_object().unwrap())["sender"], json!({"login": "bo", "id": 3}));
    }

    #[test]
    fn dispatch_inputs() {
        let wf = workflow::parse(
            "w.yml",
            "on:\n  workflow_dispatch:\n    inputs:\n      a: {required: true}\n      b: {type: boolean, default: true}\n      c: {type: choice, options: [x, y], default: x}\n      n: {type: number}\njobs:\n  j:\n    runs-on: x\n    steps: [{run: x}]\n",
        )
        .unwrap();
        let mut d = Dispatch { event: "workflow_dispatch".into(), ..Default::default() };
        assert!(inputs(&wf, &d).unwrap_err().contains("'a' is required"));
        d.inputs = Some(serde_json::from_value(json!({"a": "hi", "n": "4"})).unwrap());
        assert_eq!(inputs(&wf, &d).unwrap(), json!({"a": "hi", "b": true, "c": "x", "n": 4}));
        d.inputs = Some(serde_json::from_value(json!({"a": "hi", "c": "z"})).unwrap());
        assert!(inputs(&wf, &d).unwrap_err().contains("one of"));
        d.inputs = Some(serde_json::from_value(json!({"a": "hi", "zz": 1})).unwrap());
        assert!(inputs(&wf, &d).unwrap_err().contains("Unexpected input"));
    }
}
