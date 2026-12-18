//! Running a step's action when the runner doesn't have it built in: fetched from GitHub, or from
//! the workspace for `./path`; JavaScript with Node, composite step by step.

use super::{Post, Proc, Runner, authority, now};
use crate::exec;
use crate::gateway::StepStatus;
use crate::workflow::action::{self, Action, DockerRuns, Input, NodeRuns, Remote, Runs, Uses};
use crate::workflow::expr::{self, Scope, Status};
use crate::workflow::{self, Step, StepKind};
use serde_json::{Map, Value, json};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

/// How deep composite actions may use other actions (GitHub's limit).
const MAX_DEPTH: usize = 10;
/// The largest action.yml read.
const ACTION_FILE_MAX: u64 = 1 << 20;
/// How long post steps may take when the job has already used all of its own time.
const POST_GRACE: Duration = Duration::from_secs(300);

/// What an action's own file may read, by where it says it: GitHub's lists (actions/runner,
/// src/Runner.Worker/action_yaml.json). The file is its author's, not the workflow's, so it never
/// sees `secrets`: an action has the ones a step gives it as inputs.
const DEFAULT_CONTEXTS: &[&str] = &["github", "strategy", "matrix", "job", "runner"];
const ACTION_CONTEXTS: &[&str] = &[
    "github", "inputs", "strategy", "matrix", "steps", "job", "runner", "env",
];

/// The composite action whose steps are running: what its expressions and processes see.
#[derive(Clone)]
pub(super) struct Frame {
    dir: PathBuf,
    /// `owner/repo` and the ref it was used at ("" for an action in the workspace).
    repository: String,
    git_ref: String,
    inputs: Value,
}

impl Frame {
    /// The contexts an action's own steps see, its inputs and where it is among them.
    pub(super) fn apply(&self, s: &mut Scope) {
        *s = s.only(ACTION_CONTEXTS);
        s.set("inputs", self.inputs.clone());
        if let Some(Value::Object(g)) = s.get("github").cloned() {
            let mut g = g;
            g.insert("action_path".into(), json!(self.dir.to_string_lossy()));
            g.insert("action_repository".into(), json!(self.repository));
            g.insert("action_ref".into(), json!(self.git_ref));
            s.set("github", Value::Object(g));
        }
    }

    pub(super) fn env(&self) -> Vec<(String, String)> {
        vec![
            (
                "GITHUB_ACTION_PATH".into(),
                self.dir.to_string_lossy().into(),
            ),
            ("GITHUB_ACTION_REPOSITORY".into(), self.repository.clone()),
            ("GITHUB_ACTION_REF".into(), self.git_ref.clone()),
        ]
    }
}

/// An action's last part, run after the job's steps with what its main had.
pub(super) struct PostAction {
    name: String,
    cond: String,
    what: PostWhat,
    /// The action's own environment: its step's, and its inputs.
    env: Vec<(String, String)>,
    state: Vec<(String, String)>,
}

enum PostWhat {
    Node(PathBuf),
    /// A Docker action's `post-entrypoint`, with the arguments its main had.
    Docker {
        uses: String,
        dir: PathBuf,
        runs: Box<DockerRuns>,
        entrypoint: String,
        args: Vec<String>,
    },
}

/// An action ready to run: where its files are, and what its action.yml says.
struct Loaded {
    dir: PathBuf,
    repository: String,
    git_ref: String,
    action: Action,
}

impl Runner<'_> {
    /// Fetch the published actions the job's steps use, and those that these use in turn, before
    /// any step runs: one that can't be had fails the job at its start, as on GitHub. What else is
    /// wrong with one is its step's to report, since the step may never run.
    pub(super) fn fetch_actions(&mut self, steps: &[Step], depth: usize) -> Result<(), String> {
        for s in steps {
            let StepKind::Uses { action, .. } = &s.kind else {
                continue;
            };
            if workflow::builtin(action).is_some() {
                continue;
            }
            let Ok(Uses::Remote(r)) = Uses::parse(action) else {
                continue;
            };
            self.fetch(&r)?;
            if depth < MAX_DEPTH
                && let Ok(Loaded {
                    action:
                        Action {
                            runs: Runs::Composite(inner),
                            ..
                        },
                    ..
                }) = self.load(action)
            {
                self.fetch_actions(&inner, depth + 1)?;
            }
        }
        Ok(())
    }

    /// The directory of `r`'s repository at its ref, downloaded the first time.
    fn fetch(&mut self, r: &Remote) -> Result<PathBuf, String> {
        let key = format!("{}@{}", r.repo.to_ascii_lowercase(), r.git_ref);
        if let Some(d) = self.actions.get(&key) {
            return Ok(d.clone());
        }
        let n = self.actions.len();
        // GitHub's own layout ends in owner/repository/ref; some actions read their path.
        let dir = self
            .root
            .join("actions")
            .join(n.to_string())
            .join(&r.repo)
            .join(r.git_ref.replace('/', "-"));
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("could not make a directory for {key}: {e}"))?;
        let archive = self.root.join("actions").join(format!("{n}.tar.gz"));
        let url = format!(
            "{}/{}/archive/{}.tar.gz",
            self.env.cfg.actions_url, r.repo, r.git_ref
        );
        // As the job's user and with nothing of the runner's environment but how to reach the web.
        // Not in the job's sandbox, which may have no network where an action may still be fetched.
        let mut env = vec![("PATH".to_string(), self.env.cfg.path.clone())];
        for k in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "no_proxy",
            "SSL_CERT_FILE",
            "CURL_CA_BUNDLE",
        ] {
            env.extend(std::env::var(k).ok().map(|v| (k.to_string(), v)));
        }
        let argv = [
            "curl",
            "-fsSL",
            "--retry",
            "3",
            "--connect-timeout",
            "20",
            "--max-time",
            "300",
            "-o",
            &archive.to_string_lossy(),
            &url,
        ]
        .map(String::from);
        let out = exec::spawn(&argv, &self.root, &env, self.env.cfg.limits, self.uid)
            .and_then(|c| c.wait_with_output())
            .map_err(|e| format!("could not run curl to fetch {key}: {e}"))?;
        if !out.status.success() {
            let why = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let hint = if why.contains("404") {
                ". Actions come from github.com: is it published there, and is that branch, tag or commit right?"
            } else {
                ""
            };
            return Err(format!(
                "could not fetch the action {}@{} from {}: {why}{hint}",
                r.repo, r.git_ref, self.env.cfg.actions_url
            ));
        }
        let sha = archive_commit(&archive)
            .map(|c| format!(" (SHA:{c})"))
            .unwrap_or_default();
        self.line(&format!(
            "Download action repository '{}@{}'{sha}",
            r.repo, r.git_ref
        ));
        // Unpacked as the job's own user, in its sandbox: the archive is somebody else's.
        let argv = [
            "tar",
            "-xzf",
            &archive.to_string_lossy(),
            "--strip-components=1",
            "-C",
            &dir.to_string_lossy(),
        ]
        .map(String::from)
        .to_vec();
        let argv = self.env.cfg.sandbox.wrap(argv, &self.root);
        let env = vec![("PATH".to_string(), self.env.cfg.path.clone())];
        let done = self.process(
            &argv,
            &self.root.clone(),
            &env,
            Instant::now() + Duration::from_secs(300),
        )?;
        std::fs::remove_file(&archive).ok();
        if !matches!(done, Proc::Exited(0)) {
            return Err(format!("could not unpack the action {key}"));
        }
        self.actions.insert(key, dir.clone());
        Ok(dir)
    }

    /// The action `uses` names, read from its action.yml.
    fn load(&mut self, uses: &str) -> Result<Loaded, String> {
        let (dir, repository, git_ref) = match Uses::parse(uses)? {
            // An image by itself: what it runs and with what, the step says.
            Uses::Docker(image) => {
                let input = |name: &str| Input {
                    name: name.into(),
                    default: None,
                    required: false,
                    deprecated: None,
                };
                let action = Action {
                    name: uses.into(),
                    inputs: vec![input("entrypoint"), input("args")],
                    outputs: vec![],
                    runs: Runs::Docker(DockerRuns {
                        image: format!("docker://{image}"),
                        ..DockerRuns::default()
                    }),
                };
                return Ok(Loaded {
                    dir: PathBuf::new(),
                    repository: String::new(),
                    git_ref: String::new(),
                    action,
                });
            }
            Uses::Local(p) => (
                self.workspace.join(
                    inside(&p)
                        .ok_or_else(|| format!("uses: {uses} must stay inside the workspace"))?,
                ),
                String::new(),
                String::new(),
            ),
            Uses::Remote(r) => {
                let root = self.fetch(&r)?;
                (root.join(&r.path), r.repo, r.git_ref)
            }
        };
        for name in ["action.yml", "action.yaml"] {
            let Some(src) = exec::read_regular(&dir.join(name), ACTION_FILE_MAX) else {
                continue;
            };
            let action =
                action::parse(&format!("{uses}: {name}"), &src).map_err(|e| e.to_string())?;
            return Ok(Loaded {
                dir,
                repository,
                git_ref,
                action,
            });
        }
        let hint = if uses.starts_with('.') {
            " Does an actions/checkout step run before this one?"
        } else {
            ""
        };
        Err(format!(
            "uses: {uses} has no action.yml or action.yaml.{hint}"
        ))
    }

    /// Run the action a step uses.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn action(
        &mut self,
        uses: &str,
        number: usize,
        step: &Step,
        with: &Value,
        scope: &Scope,
        env_ctx: &Map<String, Value>,
        step_env: Vec<(String, String)>,
        deadline: Instant,
    ) -> Result<Proc, String> {
        self.line(&format!("##[group]Run {uses}"));
        let loaded = self.load(uses);
        let defaults = scope.only(DEFAULT_CONTEXTS);
        let given = loaded.as_ref().map_err(String::clone).and_then(|l| {
            action::inputs_of(&l.action, with, &|d| {
                expr::eval_string(d, &defaults).map_err(|e| e.to_string())
            })
        });
        if let (Ok(l), Some(w)) = (&loaded, with.as_object()) {
            if !w.is_empty() {
                self.line("with:");
            }
            for (k, v) in w {
                self.line(&format!("  {k}: {}", expr::to_string(v)));
                match l
                    .action
                    .inputs
                    .iter()
                    .find(|i| i.name.eq_ignore_ascii_case(k))
                {
                    Some(i) => {
                        if let Some(d) = &i.deprecated {
                            self.line(&format!(
                                "##[warning]Input '{k}' has been deprecated with message: {d}"
                            ));
                        }
                    }
                    None => self.line(&format!(
                        "##[warning]Unexpected input '{k}': {} doesn't declare it",
                        l.action.name
                    )),
                }
            }
        }
        if !step_env.is_empty() {
            self.line("env:");
            for (k, v) in &step_env {
                self.line(&format!("  {k}: {v}"));
            }
        }
        self.line("##[endgroup]");
        let (l, inputs) = (loaded?, given?);
        match l.action.runs.clone() {
            Runs::Unsupported(why) => Err(format!("uses: {uses} can't run here: {why}")),
            Runs::Node(runs) => self.node_action(
                uses, number, step, &l, &runs, &inputs, scope, env_ctx, step_env, deadline,
            ),
            Runs::Docker(runs) => self.docker_step(
                uses, number, step, &l, &runs, &inputs, scope, env_ctx, step_env, deadline,
            ),
            Runs::Composite(steps) => self.composite(
                uses, number, &l, &steps, inputs, env_ctx, &step_env, deadline,
            ),
        }
    }

    /// A Docker action's step: what comes before it, itself, and what it leaves for the job's end.
    #[allow(clippy::too_many_arguments)]
    fn docker_step(
        &mut self,
        uses: &str,
        number: usize,
        step: &Step,
        l: &Loaded,
        runs: &DockerRuns,
        inputs: &[(String, String)],
        scope: &Scope,
        env_ctx: &Map<String, Value>,
        step_env: Vec<(String, String)>,
        deadline: Instant,
    ) -> Result<Proc, String> {
        let mut own = action_env(step, l, inputs, step_env);
        let mut s = scope.only(ACTION_CONTEXTS);
        s.set(
            "inputs",
            Value::Object(inputs.iter().map(|(k, v)| (k.clone(), json!(v))).collect()),
        );
        let given = |k: &str| {
            inputs
                .iter()
                .find(|(n, v)| n == k && !v.is_empty())
                .map(|(_, v)| v.clone())
        };
        // An action's own file says its arguments; a step that names an image gives them itself.
        let bare = l.dir.as_os_str().is_empty();
        let args = if bare {
            shlex::split(&given("args").unwrap_or_default())
                .ok_or("with.args has a quote that isn't closed")?
        } else {
            runs.args
                .iter()
                .map(|a| expr::eval_string(a, &s).map_err(|e| format!("runs.args: {e}")))
                .collect::<Result<_, _>>()?
        };
        let entrypoint = if bare { given("entrypoint") } else { None };
        let set: Vec<String> = own.iter().map(|(k, _)| k.clone()).collect();
        // The step's own variables win over the action's.
        own.extend(
            self.eval_env(&runs.env, &s)
                .map_err(|e| format!("runs.{e}"))?
                .into_iter()
                .filter(|(k, _)| !set.contains(k)),
        );
        self.step_state = Vec::new();
        if let Some(pre) = &runs.pre
            && action_cond(runs.pre_if.as_deref(), &s, "pre-if")?
        {
            match self.docker_action(
                uses,
                &l.dir,
                runs,
                Some(pre.clone()),
                &args,
                number,
                env_ctx,
                own.clone(),
                deadline,
            )? {
                Proc::Exited(0) => {}
                other => return Ok(other),
            }
        }
        let mut main_env = own.clone();
        main_env.extend(state_env(&self.step_state));
        let res = self.docker_action(
            uses, &l.dir, runs, entrypoint, &args, number, env_ctx, main_env, deadline,
        );
        if let Some(post) = &runs.post {
            let what = PostWhat::Docker {
                uses: uses.into(),
                dir: l.dir.clone(),
                runs: Box::new(runs.clone()),
                entrypoint: post.clone(),
                args,
            };
            self.leave_post(uses, step, scope, runs.post_if.as_ref(), what, own);
        }
        res
    }

    /// Keep an action's last part for the job's end, with the state its main left.
    fn leave_post(
        &mut self,
        uses: &str,
        step: &Step,
        scope: &Scope,
        cond: Option<&String>,
        what: PostWhat,
        env: Vec<(String, String)>,
    ) {
        let name = step
            .name
            .as_ref()
            .and_then(|n| expr::eval_string(n, scope).ok())
            .unwrap_or_else(|| format!("Run {uses}"));
        let cond = cond.cloned().unwrap_or_else(|| "always()".into());
        self.posts.push(Post::Action(Box::new(PostAction {
            name,
            cond,
            what,
            env,
            state: std::mem::take(&mut self.step_state),
        })));
    }

    #[allow(clippy::too_many_arguments)]
    fn node_action(
        &mut self,
        uses: &str,
        number: usize,
        step: &Step,
        l: &Loaded,
        runs: &NodeRuns,
        inputs: &[(String, String)],
        scope: &Scope,
        env_ctx: &Map<String, Value>,
        step_env: Vec<(String, String)>,
        deadline: Instant,
    ) -> Result<Proc, String> {
        let script = |p: &str| {
            inside(p)
                .map(|p| l.dir.join(p))
                .ok_or_else(|| format!("uses: {uses}: {p} is outside the action"))
        };
        let own = action_env(step, l, inputs, step_env);
        self.step_state = Vec::new();
        // GitHub runs a published action's pre script before the job's first step; here it's just
        // before its main, and only when that runs.
        if let Some(pre) = &runs.pre
            && action_cond(
                runs.pre_if.as_deref(),
                &scope.only(ACTION_CONTEXTS),
                "pre-if",
            )?
        {
            match self.node(&script(pre)?, number, env_ctx, own.clone(), deadline)? {
                Proc::Exited(0) => {}
                other => return Ok(other),
            }
        }
        let main = script(&runs.main)?;
        let post = runs.post.as_deref().map(script).transpose()?;
        let mut main_env = own.clone();
        main_env.extend(state_env(&self.step_state));
        let res = self.node(&main, number, env_ctx, main_env, deadline);
        // Its post runs even when its main failed, so that it can undo what main did.
        if let Some(script) = post {
            self.leave_post(
                uses,
                step,
                scope,
                runs.post_if.as_ref(),
                PostWhat::Node(script),
                own,
            );
        }
        res
    }

    /// Run one of an action's scripts with the runner's own Node, whatever the job has put on its PATH.
    fn node(
        &mut self,
        script: &Path,
        number: usize,
        env_ctx: &Map<String, Value>,
        own: Vec<(String, String)>,
        deadline: Instant,
    ) -> Result<Proc, String> {
        let node = self
            .node_path()
            .ok_or("this runner has no Node.js, which JavaScript actions need")?;
        self.reset_files()?;
        let mut env = self.process_env(number, None, env_ctx, own);
        self.offer_caches(&mut env, false);
        let argv = self.enter(
            vec![node, script.to_string_lossy().into()],
            &self.workspace,
            &env,
        );
        let res = self.process(&argv, &self.workspace.clone(), &env, deadline);
        self.read_files();
        res
    }

    /// A composite action: its steps in turn, each seeing the action's inputs and the steps before it.
    #[allow(clippy::too_many_arguments)]
    fn composite(
        &mut self,
        uses: &str,
        number: usize,
        l: &Loaded,
        steps: &[Step],
        inputs: Vec<(String, String)>,
        env_ctx: &Map<String, Value>,
        step_env: &[(String, String)],
        deadline: Instant,
    ) -> Result<Proc, String> {
        if self.depth >= MAX_DEPTH {
            return Err(format!(
                "uses: {uses}: composite actions use each other more than {MAX_DEPTH} deep"
            ));
        }
        let inputs: Map<String, Value> = inputs.into_iter().map(|(k, v)| (k, json!(v))).collect();
        let frame = Frame {
            dir: l.dir.clone(),
            repository: l.repository.clone(),
            git_ref: l.git_ref.clone(),
            inputs: Value::Object(inputs),
        };
        let outer_frame = self.frame.replace(frame);
        let outer_steps = std::mem::take(&mut self.steps_ctx);
        self.depth += 1;
        let res = self.composite_steps(number, steps, env_ctx, step_env, deadline);
        let outputs = res.as_ref().ok().map(|(_, scope)| {
            let mut out = Map::new();
            for (name, value) in &l.action.outputs {
                match expr::eval_string(value, scope) {
                    Ok(v) => {
                        out.insert(name.clone(), json!(v));
                    }
                    Err(e) => self.line(&format!("##[warning]outputs.{name}: {e}")),
                }
            }
            out
        });
        self.depth -= 1;
        self.steps_ctx = outer_steps;
        self.frame = outer_frame;
        self.step_outputs = outputs.unwrap_or_default();
        res.map(|(p, _)| p)
    }

    fn composite_steps(
        &mut self,
        number: usize,
        steps: &[Step],
        env_ctx: &Map<String, Value>,
        step_env: &[(String, String)],
        deadline: Instant,
    ) -> Result<(Proc, Scope), String> {
        // The action's steps see whether one of its own has failed, not whether the job's have.
        let mut worst = Proc::Exited(0);
        let needs = self.needs.clone();
        let scope_now = |r: &Self, failed: bool| -> (Scope, Map<String, Value>) {
            let mut ctx = env_ctx.clone();
            ctx.extend(
                r.added_env
                    .iter()
                    .cloned()
                    .chain(step_env.iter().cloned())
                    .map(|(k, v)| (k, json!(v))),
            );
            let status = Status {
                failed,
                cancelled: r.cancelled(),
                blocked: false,
            };
            (r.scope(&ctx, &needs, status), ctx)
        };
        for (i, s) in steps.iter().enumerate() {
            let (scope, ctx) = scope_now(self, !matches!(worst, Proc::Exited(0)));
            let cond = s.cond.clone().unwrap_or_default();
            let run_it = expr::parse_condition(&cond)
                .and_then(|e| e.eval(&scope))
                .map(|v| expr::truthy(&v))
                .map_err(|e| format!("runs.steps[{i}].if: {e}"))?;
            let mut result = ("skipped", "skipped");
            self.step_outputs = Map::new();
            if run_it && !matches!(worst, Proc::TimedOut | Proc::Cancelled) {
                let tolerate = s
                    .continue_on_error
                    .as_ref()
                    .is_some_and(|v| expr::eval_deep(v, &scope).is_ok_and(|v| expr::truthy(&v)));
                let done = match self.step(number, s, &scope, &ctx, deadline) {
                    Ok(p) => p,
                    Err(e) => {
                        self.line(&format!("##[error]{e}"));
                        Proc::Exited(1)
                    }
                };
                result = match done {
                    Proc::Exited(0) => ("success", "success"),
                    Proc::Exited(_) if tolerate => ("failure", "success"),
                    Proc::Cancelled => ("cancelled", "cancelled"),
                    _ => ("failure", "failure"),
                };
                if result.1 != "success" && matches!(worst, Proc::Exited(0)) {
                    worst = done;
                }
            }
            if let Some(id) = &s.id {
                let outputs = std::mem::take(&mut self.step_outputs);
                self.steps_ctx.insert(
                    id.clone(),
                    json!({"outputs": outputs, "outcome": result.0, "conclusion": result.1}),
                );
            }
        }
        let failed = !matches!(worst, Proc::Exited(0));
        Ok((worst, scope_now(self, failed).0))
    }

    /// What's left to do after the job's steps, last first, as GitHub does it: actions/cache's
    /// save if the job succeeded, and actions' post scripts by their own conditions.
    pub(super) fn run_posts(
        &mut self,
        base_env: &Map<String, Value>,
        timed_out: bool,
        deadline: Instant,
    ) {
        for p in std::mem::take(&mut self.posts).into_iter().rev() {
            let (name, cond) = match &p {
                Post::Cache(c) => (c.name.clone(), "success()"),
                Post::Action(a) => (a.name.clone(), a.cond.as_str()),
            };
            let mut env_ctx = base_env.clone();
            env_ctx.extend(self.added_env.iter().map(|(k, v)| (k.clone(), json!(v))));
            let status = Status {
                failed: self.failed || timed_out,
                cancelled: self.cancelled(),
                blocked: false,
            };
            let scope = self
                .scope(&env_ctx, &self.needs.clone(), status)
                .only(ACTION_CONTEXTS);
            let run_it = match expr::parse_condition(cond).and_then(|e| e.eval(&scope)) {
                Ok(v) => expr::truthy(&v),
                Err(e) => {
                    self.line(&format!("##[error]Post {name}: post-if: {e}"));
                    self.failed = true;
                    false
                }
            };
            let number = self.steps.len() as u32 + 1;
            self.steps.push(StepStatus {
                number,
                name: self.log.masker.mask_str(&format!("Post {name}")),
                status: if run_it { "in_progress" } else { "completed" }.into(),
                conclusion: (!run_it).then(|| "skipped".into()),
                started_at: run_it.then(now),
                completed_at: None,
            });
            if !run_it {
                continue;
            }
            self.report("in_progress", None);
            self.line(&format!("##[group]Post {name}"));
            let mut conclusion = "success";
            match p {
                Post::Cache(c) => {
                    if let Err(e) = self.cache_save(&c.key, &c.paths, &c.version, number as usize) {
                        self.line(&format!("##[warning]Failed to save: {e}"));
                    }
                }
                Post::Action(a) => {
                    let mut env = a.env;
                    env.extend(state_env(&a.state));
                    let deadline = deadline.max(Instant::now() + POST_GRACE);
                    let done = match &a.what {
                        PostWhat::Node(script) => {
                            self.node(script, number as usize, &env_ctx, env, deadline)
                        }
                        PostWhat::Docker {
                            uses,
                            dir,
                            runs,
                            entrypoint,
                            args,
                        } => self.docker_action(
                            uses,
                            dir,
                            runs,
                            Some(entrypoint.clone()),
                            args,
                            number as usize,
                            &env_ctx,
                            env,
                            deadline,
                        ),
                    };
                    let failed = match done {
                        Ok(Proc::Exited(0)) => None,
                        Ok(Proc::Exited(code)) => {
                            Some(format!("Process completed with exit code {code}."))
                        }
                        Ok(Proc::TimedOut) => Some("The post step has timed out.".into()),
                        Ok(Proc::Cancelled) => Some("The operation was canceled.".into()),
                        Err(e) => Some(e),
                    };
                    if let Some(e) = failed {
                        self.line(&format!("##[error]{e}"));
                        conclusion = "failure";
                        self.failed = true;
                    }
                }
            }
            self.line("##[endgroup]");
            let last = self.steps.last_mut().expect("pushed");
            last.status = "completed".into();
            last.conclusion = Some(conclusion.into());
            last.completed_at = Some(now());
            self.report("in_progress", None);
        }
    }

    /// The environment of a step's process: the runner's, under the workflow's and job's, under
    /// the step's own; and what gh needs of it.
    pub(super) fn process_env(
        &self,
        number: usize,
        step_id: Option<&str>,
        env_ctx: &Map<String, Value>,
        own: Vec<(String, String)>,
    ) -> Vec<(String, String)> {
        let mut env = self.base_process_env(number, step_id);
        env.extend(self.frame.as_ref().map(Frame::env).unwrap_or_default());
        for (k, v) in env_ctx
            .iter()
            .map(|(k, v)| (k.clone(), expr::to_string(v)))
            .chain(own)
        {
            match env.iter_mut().find(|e| e.0 == k) {
                Some(e) => e.1 = v,
                None => env.push((k, v)),
            }
        }
        let gh = super::gh_enterprise_token(
            &env,
            authority(&expr::to_string(&self.env.github["server_url"])),
        );
        env.extend(gh);
        env
    }
}

/// What an action's processes are told beside the job's environment: who it is, and its inputs.
fn action_env(
    step: &Step,
    l: &Loaded,
    inputs: &[(String, String)],
    step_env: Vec<(String, String)>,
) -> Vec<(String, String)> {
    let mut own = step_env;
    let id = step.id.clone().unwrap_or_else(|| {
        if l.repository.is_empty() {
            "__self".into()
        } else {
            format!("__{}", l.repository.replace('/', "_"))
        }
    });
    own.push(("GITHUB_ACTION".into(), id));
    own.push(("GITHUB_ACTION_REPOSITORY".into(), l.repository.clone()));
    own.push(("GITHUB_ACTION_REF".into(), l.git_ref.clone()));
    own.extend(inputs.iter().map(|(k, v)| {
        (
            format!("INPUT_{}", k.replace(' ', "_").to_uppercase()),
            v.clone(),
        )
    }));
    own
}

/// Whether an action's `pre` runs: `cond`, or always.
fn action_cond(cond: Option<&str>, scope: &Scope, what: &str) -> Result<bool, String> {
    expr::parse_condition(cond.unwrap_or("always()"))
        .and_then(|e| e.eval(scope))
        .map(|v| expr::truthy(&v))
        .map_err(|e| format!("{what}: {e}"))
}

fn state_env(state: &[(String, String)]) -> Vec<(String, String)> {
    state
        .iter()
        .map(|(k, v)| (format!("STATE_{k}"), v.clone()))
        .collect()
}

/// `p` relative to where it starts, or none when it would lead out of there.
pub(super) fn inside(p: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for c in Path::new(p).components() {
        match c {
            Component::Normal(s) => out.push(s),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(out)
}

/// The commit a GitHub archive was made from: git writes it as the comment of the tar's first header.
fn archive_commit(archive: &Path) -> Option<String> {
    let mut head = [0u8; 1024];
    flate2::read::GzDecoder::new(std::fs::File::open(archive).ok()?)
        .read_exact(&mut head)
        .ok()?;
    let text = String::from_utf8_lossy(&head[512..]);
    let sha = text.split_once("comment=")?.1.get(..40)?;
    (head[156] == b'g' && sha.bytes().all(|b| b.is_ascii_hexdigit())).then(|| sha.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_stay_inside() {
        assert_eq!(inside("./a/../b"), Some(PathBuf::from("b")));
        assert_eq!(
            inside("dist/index.js"),
            Some(PathBuf::from("dist/index.js"))
        );
        assert_eq!(inside("../x"), None);
        assert_eq!(inside("a/../../x"), None);
        assert_eq!(inside("/etc/passwd"), None);
    }
}
