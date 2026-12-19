//! Workflow files: the documented GitHub Actions subset (docs/using/ci.md), parsed into a model that
//! githost plans a run from (plan.rs, wasm in the engine Worker) and the runner executes a job of.
//! Parsing checks structure and every `${{ }}` expression's syntax up front, so a broken file fails at
//! once with its line, not halfway through a run.

pub mod action;
pub mod expr;
pub mod filter;
pub mod hashfiles;
pub mod matrix;
pub mod plan;
pub mod runs_on;
pub mod yaml;

use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use yaml::{N, Node};

#[derive(Debug, Clone, PartialEq)]
pub struct ParseError {
    pub file: String,
    pub line: usize,
    pub message: String,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}: {}", self.file, self.line, self.message)
    }
}

#[derive(Debug, Clone)]
pub struct Errors(pub Vec<ParseError>);

impl fmt::Display for Errors {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (i, e) in self.0.iter().enumerate() {
            if i > 0 {
                writeln!(f)?;
            }
            write!(f, "{e}")?;
        }
        Ok(())
    }
}

impl std::error::Error for Errors {}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Workflow {
    pub path: String,
    pub name: Option<String>,
    /// `run-name`: each run's title, evaluated as the run starts.
    pub run_name: Option<String>,
    pub on: Triggers,
    pub env: Map<String, Value>,
    pub defaults: RunDefaults,
    pub jobs: Vec<Job>,
    pub concurrency: Option<Concurrency>,
    pub permissions: Option<Permissions>,
}

/// `permissions:` as githost's token permissions (contents, issues, pull_requests, checks,
/// actions, metadata, deployments) → read | write. GitHub's scopes githost has no counterpart for are dropped.
pub type Permissions = BTreeMap<String, String>;

/// GitHub's permission scopes, and githost's name for each (None: no counterpart, dropped).
const SCOPES: &[(&str, Option<&str>)] = &[
    ("actions", Some("actions")),
    ("attestations", None),
    ("checks", Some("checks")),
    ("contents", Some("contents")),
    ("deployments", Some("deployments")),
    ("discussions", None),
    ("id-token", None),
    ("issues", Some("issues")),
    ("metadata", Some("metadata")),
    ("models", None),
    ("packages", None),
    ("pages", None),
    ("pull-requests", Some("pull_requests")),
    ("repository-projects", None),
    ("security-events", None),
    ("statuses", Some("checks")),
];

fn grant(p: &mut Permissions, scope: &str, level: &str) {
    if let Some((_, Some(ours))) = SCOPES.iter().find(|(g, _)| *g == scope) {
        let cur = p.get(*ours).map(String::as_str);
        if level == "write" || (level == "read" && cur != Some("write")) {
            p.insert(ours.to_string(), level.to_string());
        }
    }
}

/// A job's token permissions: the job's `permissions:`, else the workflow's, else GitHub's
/// restricted default (contents and metadata read); metadata is always readable.
pub fn job_permissions(wf: &Workflow, job: &Job) -> Permissions {
    let mut p = job.permissions.clone().or_else(|| wf.permissions.clone()).unwrap_or_else(|| {
        let mut d = Permissions::new();
        grant(&mut d, "contents", "read");
        d
    });
    p.entry("metadata".into()).or_insert_with(|| "read".into());
    p
}

/// `concurrency:` (workflow or job): a group (a template) and whether a newer run cancels the
/// running one (a bool or a template).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Concurrency {
    pub group: String,
    pub cancel_in_progress: Option<Value>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Triggers {
    pub push: Option<RefFilter>,
    pub pull_request: Option<PrFilter>,
    /// `pull_request_target`: pull_request's filters, but the workflow is the default branch's own,
    /// run at its tip with the base repository's standing (githost holds it in public repositories
    /// until a repository admin allows it).
    pub pull_request_target: Option<PrFilter>,
    pub workflow_dispatch: Option<Dispatch>,
    /// `merge_group`: `types` (only checks_requested) and branch filters on the queue's base branch.
    pub merge_group: Option<PrFilter>,
    /// `release`: its `types`, or None for every type (GitHub's default).
    pub release: Option<Option<Vec<String>>>,
    /// Events the runner doesn't judge: githost starts the ones for the default branch itself
    /// (schedule, issues, issue_comment), and the rest (workflow_run, ...) are accepted and start nothing.
    pub ignored: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RefFilter {
    pub branches: Option<Vec<String>>,
    pub branches_ignore: Option<Vec<String>>,
    pub tags: Option<Vec<String>>,
    pub tags_ignore: Option<Vec<String>>,
    pub paths: Option<Vec<String>>,
    pub paths_ignore: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct PrFilter {
    pub types: Option<Vec<String>>,
    pub refs: RefFilter,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Dispatch {
    pub inputs: Vec<Input>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Input {
    pub name: String,
    pub description: Option<String>,
    pub required: bool,
    pub default: Option<Value>,
    /// string, boolean, number, choice or environment.
    pub kind: String,
    pub options: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunDefaults {
    pub shell: Option<String>,
    pub working_directory: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Job {
    pub id: String,
    pub line: usize,
    pub name: Option<String>,
    pub runs_on: Value,
    pub needs: Vec<String>,
    pub cond: Option<String>,
    pub strategy: Option<Strategy>,
    pub timeout_minutes: Option<Value>,
    pub continue_on_error: Option<Value>,
    pub outputs: Vec<(String, String)>,
    pub env: Map<String, Value>,
    pub defaults: RunDefaults,
    pub steps: Vec<Step>,
    pub concurrency: Option<Concurrency>,
    pub permissions: Option<Permissions>,
    /// `container:`, as written: an image or a mapping.
    pub container: Option<Value>,
    /// `services:`, each by its id, as written.
    pub services: Vec<(String, Value)>,
    /// Keys githost doesn't run (a reusable workflow): the job fails with
    /// this message instead of running without them.
    pub unsupported: Option<String>,
    /// Keys accepted and ignored (environment): noted in the log.
    pub ignored: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Strategy {
    /// A mapping (possibly holding templates) or one `${{ }}` string.
    pub matrix: Value,
    pub fail_fast: Option<Value>,
    pub max_parallel: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StepKind {
    Run { script: String, shell: Option<String>, working_directory: Option<String> },
    Uses { action: String, with: Map<String, Value> },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    pub line: usize,
    pub id: Option<String>,
    pub name: Option<String>,
    pub kind: StepKind,
    pub env: Map<String, Value>,
    pub cond: Option<String>,
    pub continue_on_error: Option<Value>,
    pub timeout_minutes: Option<Value>,
}

impl Workflow {
    pub fn job(&self, id: &str) -> Option<&Job> {
        self.jobs.iter().find(|j| j.id == id)
    }
    pub fn display_name(&self) -> String {
        self.name.clone().unwrap_or_else(|| self.path.clone())
    }
}

impl Concurrency {
    /// The group (trimmed) and cancel-in-progress, evaluated in `scope`. An empty group means
    /// no concurrency, as on GitHub when the expression comes out empty.
    pub fn eval(&self, scope: &expr::Scope) -> Result<Option<(String, bool)>, String> {
        let group = expr::eval_string(&self.group, scope).map_err(|e| format!("concurrency.group: {e}"))?;
        let group = group.trim().to_string();
        if group.is_empty() {
            return Ok(None);
        }
        if group.chars().count() > 400 {
            return Err("concurrency.group is longer than 400 characters".into());
        }
        let cancel = match &self.cancel_in_progress {
            None => false,
            Some(v) => expr::truthy(&expr::eval_deep(v, scope).map_err(|e| format!("concurrency.cancel-in-progress: {e}"))?),
        };
        Ok(Some((group, cancel)))
    }
}

impl Step {
    /// The step's name as GitHub shows it when none is given.
    pub fn default_name(&self) -> String {
        match &self.kind {
            StepKind::Run { script, .. } => format!("Run {}", script.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim()),
            StepKind::Uses { action, .. } => format!("Run {action}"),
        }
    }
}

/// GitHub's `release` activity types.
pub const RELEASE_TYPES: &[&str] = &["published", "unpublished", "created", "edited", "deleted", "prereleased", "released"];

/// Events GitHub defines besides the ones judged here (push, pull_request, pull_request_target,
/// merge_group, release and workflow_dispatch), accepted so existing workflows parse. githost starts schedule, issues and
/// issue_comment itself; the rest never fire.
const GITHUB_EVENTS: &[&str] = &[
    "branch_protection_rule", "check_run", "check_suite", "create", "delete", "deployment", "deployment_status",
    "discussion", "discussion_comment", "fork", "gollum", "image_version", "issue_comment", "issues", "label",
    "milestone", "page_build", "public", "pull_request_review", "pull_request_review_comment",
    "registry_package", "repository_dispatch", "schedule", "status", "watch",
    "workflow_call", "workflow_run",
];

struct P {
    file: String,
    errors: Vec<ParseError>,
}

impl P {
    fn err(&mut self, line: usize, msg: impl Into<String>) {
        self.errors.push(ParseError { file: self.file.clone(), line, message: msg.into() });
    }

    fn map<'a>(&mut self, n: &'a Node, what: &str) -> &'a [(Node, Node)] {
        match &n.v {
            N::Map(m) => m,
            N::Null => &[],
            _ => {
                self.err(n.line, format!("{what} must be a mapping, not {}", n.kind()));
                &[]
            }
        }
    }

    fn string(&mut self, n: &Node, what: &str) -> Option<String> {
        let s = n.text();
        if s.is_none() {
            self.err(n.line, format!("{what} must be a string, not {}", n.kind()));
        }
        if let Some(s) = &s {
            self.check_template(n.line, s, what);
        }
        s
    }

    /// A string or a list of strings.
    fn strings(&mut self, n: &Node, what: &str) -> Vec<String> {
        match &n.v {
            N::Seq(items) => items.iter().filter_map(|i| self.string(i, what)).collect(),
            N::Null => Vec::new(),
            _ => self.string(n, what).into_iter().collect(),
        }
    }

    fn check_template(&mut self, line: usize, s: &str, what: &str) {
        if let Err(e) = expr::template(s) {
            self.err(line, format!("{what}: {e}"));
        }
    }

    fn check_cond(&mut self, line: usize, s: &str, what: &str) {
        if let Err(e) = expr::parse_condition(s) {
            self.err(line, format!("{what}: invalid expression: {e}"));
        }
    }

    /// `permissions: read-all | write-all | {}` or `{<scope>: read | write | none}`.
    fn permissions(&mut self, n: &Node, what: &str) -> Option<Permissions> {
        let mut p = Permissions::new();
        match &n.v {
            N::Map(m) => {
                for (k, v) in m {
                    let scope = k.key();
                    if !SCOPES.iter().any(|(g, _)| *g == scope) {
                        let all: Vec<&str> = SCOPES.iter().map(|(g, _)| *g).collect();
                        self.err(k.line, format!("unknown permission {what}.{scope} (one of {})", all.join(", ")));
                        continue;
                    }
                    match self.string(v, &format!("{what}.{scope}")).as_deref() {
                        Some(l @ ("read" | "write")) => grant(&mut p, &scope, l),
                        Some("none") | None => {}
                        Some(other) => self.err(v.line, format!("{what}.{scope} must be read, write or none, not {other:?}")),
                    }
                }
            }
            N::Str(s) if s == "read-all" || s == "write-all" => {
                for (g, _) in SCOPES {
                    grant(&mut p, g, if s == "read-all" { "read" } else { "write" });
                }
            }
            _ => {
                self.err(n.line, format!("{what} must be read-all, write-all, or a mapping of scope: read | write | none"));
                return None;
            }
        }
        Some(p)
    }

    /// `concurrency: <group>` or `concurrency: {group, cancel-in-progress}`.
    fn concurrency(&mut self, n: &Node, what: &str) -> Option<Concurrency> {
        match &n.v {
            N::Map(m) => {
                let mut c = Concurrency::default();
                let mut have_group = false;
                for (k, v) in m {
                    match k.key().as_str() {
                        "group" => {
                            have_group = true;
                            c.group = self.string(v, &format!("{what}.group")).unwrap_or_default();
                        }
                        "cancel-in-progress" => c.cancel_in_progress = self.scalar_value(v, &format!("{what}.cancel-in-progress")),
                        other => self.err(k.line, format!("unknown key {what}.{other} (allowed: group, cancel-in-progress)")),
                    }
                }
                if !have_group {
                    self.err(n.line, format!("{what} needs a group"));
                }
                Some(c)
            }
            N::Seq(_) | N::Null => {
                self.err(n.line, format!("{what} must be a group name or a mapping with group and cancel-in-progress"));
                None
            }
            _ => self.string(n, what).map(|group| Concurrency { group, cancel_in_progress: None }),
        }
    }

    /// A scalar that may be a template, kept as JSON (`timeout-minutes: 5`, `continue-on-error: ${{ ... }}`).
    fn scalar_value(&mut self, n: &Node, what: &str) -> Option<Value> {
        match &n.v {
            N::Seq(_) | N::Map(_) => {
                self.err(n.line, format!("{what} must be a single value, not {}", n.kind()));
                None
            }
            N::Str(s) => {
                self.check_template(n.line, s, what);
                Some(Value::String(s.clone()))
            }
            _ => Some(n.to_json()),
        }
    }

    /// A container's description: an image's name, or a mapping with one. Worked out when the job starts.
    fn container(&mut self, n: &Node, what: &str) -> Option<Value> {
        if let N::Map(m) = &n.v {
            for (k, v) in m {
                let key = k.key();
                let lists = matches!(key.as_str(), "ports" | "volumes");
                match key.as_str() {
                    "image" | "options" | "entrypoint" | "command" => {
                        self.scalar_value(v, &format!("{what}.{key}"));
                    }
                    "env" | "credentials" => {
                        self.env(v, &format!("{what}.{key}"));
                    }
                    _ if lists && matches!(v.v, N::Seq(_)) => {
                        self.strings(v, &format!("{what}.{key}"));
                    }
                    _ if lists => self.err(v.line, format!("{what}.{key} must be a list")),
                    _ => self.err(k.line, format!("unknown key {what}.{key} (allowed: image, credentials, env, ports, volumes, options, entrypoint, command)")),
                }
            }
            if !m.iter().any(|(k, _)| k.key() == "image") {
                self.err(n.line, format!("{what} needs an image"));
            }
            return Some(n.to_json());
        }
        self.string(n, what).map(Value::String)
    }

    fn env(&mut self, n: &Node, what: &str) -> Map<String, Value> {
        if let N::Str(s) = &n.v
            && expr::has_template(s)
        {
            self.check_template(n.line, s, what);
            // `env: ${{ fromJSON(...) }}`: evaluated at run time.
            let mut m = Map::new();
            m.insert(String::new(), Value::String(s.clone()));
            return m;
        }
        let mut out = Map::new();
        for (k, v) in self.map(n, what) {
            let key = k.key();
            match &v.v {
                N::Seq(_) | N::Map(_) => self.err(v.line, format!("{what}.{key} must be a string, number or boolean, not {}", v.kind())),
                N::Null => {
                    out.insert(key, Value::String(String::new()));
                }
                _ => {
                    let s = v.text().unwrap_or_default();
                    self.check_template(v.line, &s, &format!("{what}.{key}"));
                    out.insert(key, Value::String(s));
                }
            }
        }
        out
    }

    fn defaults(&mut self, n: &Node, what: &str) -> RunDefaults {
        let mut d = RunDefaults::default();
        for (k, v) in self.map(n, what) {
            match k.key().as_str() {
                "run" => {
                    for (k2, v2) in self.map(v, &format!("{what}.run")) {
                        match k2.key().as_str() {
                            "shell" => d.shell = self.shell(v2),
                            "working-directory" => d.working_directory = self.string(v2, "working-directory"),
                            other => self.err(k2.line, format!("unknown key {what}.run.{other} (allowed: shell, working-directory)")),
                        }
                    }
                }
                other => self.err(k.line, format!("unknown key {what}.{other} (allowed: run)")),
            }
        }
        d
    }

    fn shell(&mut self, n: &Node) -> Option<String> {
        // Which shells there are is the runner's to say when the step runs: an action's step for
        // another system names a shell this one lacks, and never runs here.
        self.string(n, "shell")
    }

    fn ref_filter(&mut self, key: &str, v: &Node, f: &mut RefFilter) -> bool {
        let list = |p: &mut P| Some(p.patterns(v, key));
        match key {
            "branches" => f.branches = list(self),
            "branches-ignore" => f.branches_ignore = list(self),
            "tags" => f.tags = list(self),
            "tags-ignore" => f.tags_ignore = list(self),
            "paths" => f.paths = list(self),
            "paths-ignore" => f.paths_ignore = list(self),
            _ => return false,
        }
        true
    }

    fn patterns(&mut self, v: &Node, what: &str) -> Vec<String> {
        let pats: Vec<String> = match &v.v {
            N::Seq(items) => items.iter().filter_map(|i| i.text().or_else(|| {
                self.err(i.line, format!("{what}: each pattern must be a string"));
                None
            })).collect(),
            _ => match v.text() {
                Some(s) => vec![s],
                None => {
                    self.err(v.line, format!("{what} must be a pattern or a list of patterns, not {}", v.kind()));
                    vec![]
                }
            },
        };
        for p in &pats {
            if let Err(e) = filter::Glob::new(p) {
                self.err(v.line, format!("{what}: {e}"));
            }
        }
        pats
    }

    fn check_filter(&mut self, line: usize, event: &str, f: &RefFilter) {
        if f.branches.is_some() && f.branches_ignore.is_some() {
            self.err(line, format!("on.{event}: use branches or branches-ignore, not both (negate with '!' inside branches)"));
        }
        if f.tags.is_some() && f.tags_ignore.is_some() {
            self.err(line, format!("on.{event}: use tags or tags-ignore, not both"));
        }
        if f.paths.is_some() && f.paths_ignore.is_some() {
            self.err(line, format!("on.{event}: use paths or paths-ignore, not both"));
        }
    }

    fn event(&mut self, name: &str, line: usize, cfg: Option<&Node>, t: &mut Triggers) {
        let cfg = cfg.filter(|n| !n.is_null());
        match name {
            "push" => {
                let mut f = RefFilter::default();
                if let Some(c) = cfg {
                    for (k, v) in self.map(c, "on.push") {
                        let key = k.key();
                        if !self.ref_filter(&key, v, &mut f) {
                            self.err(k.line, format!("unknown key on.push.{key} (allowed: branches, branches-ignore, tags, tags-ignore, paths, paths-ignore)"));
                        }
                    }
                }
                self.check_filter(line, name, &f);
                t.push = Some(f);
            }
            "pull_request" | "pull_request_target" => {
                let mut f = PrFilter::default();
                if let Some(c) = cfg {
                    for (k, v) in self.map(c, &format!("on.{name}")) {
                        let key = k.key();
                        if key == "types" {
                            f.types = Some(self.strings(v, &format!("on.{name}.types")));
                        } else if key.starts_with("tags") || !self.ref_filter(&key, v, &mut f.refs) {
                            self.err(k.line, format!("unknown key on.{name}.{key} (allowed: types, branches, branches-ignore, paths, paths-ignore)"));
                        }
                    }
                }
                self.check_filter(line, name, &f.refs);
                if name == "pull_request" {
                    t.pull_request = Some(f);
                } else {
                    t.pull_request_target = Some(f);
                }
            }
            "merge_group" => {
                let mut f = PrFilter::default();
                if let Some(c) = cfg {
                    for (k, v) in self.map(c, "on.merge_group") {
                        let key = k.key();
                        if key == "types" {
                            let ts = self.strings(v, "on.merge_group.types");
                            if let Some(bad) = ts.iter().find(|t| *t != "checks_requested") {
                                self.err(v.line, format!("on.merge_group.types: {bad:?} isn't a merge_group type that runs workflows (only checks_requested)"));
                            }
                            f.types = Some(ts);
                        } else if key.starts_with("tags") || key.starts_with("paths") || !self.ref_filter(&key, v, &mut f.refs) {
                            self.err(k.line, format!("unknown key on.merge_group.{key} (allowed: types, branches, branches-ignore)"));
                        }
                    }
                }
                self.check_filter(line, name, &f.refs);
                t.merge_group = Some(f);
            }
            "release" => {
                let mut types = None;
                if let Some(c) = cfg {
                    for (k, v) in self.map(c, "on.release") {
                        if k.key() != "types" {
                            self.err(k.line, format!("unknown key on.release.{} (allowed: types)", k.key()));
                            continue;
                        }
                        // Left empty (`types:`), it's GitHub's default: every type.
                        if v.is_null() {
                            continue;
                        }
                        let ts = self.strings(v, "on.release.types");
                        if ts.is_empty() {
                            self.err(v.line, "on.release.types: empty, so nothing would start it (leave types out for every type)");
                        }
                        if let Some(bad) = ts.iter().find(|t| !RELEASE_TYPES.contains(&t.as_str())) {
                            self.err(v.line, format!("on.release.types: {bad:?} isn't a release type (allowed: {})", RELEASE_TYPES.join(", ")));
                        }
                        types = Some(ts);
                    }
                }
                t.release = Some(types);
            }
            "workflow_dispatch" => {
                let mut d = Dispatch::default();
                if let Some(c) = cfg {
                    for (k, v) in self.map(c, "on.workflow_dispatch") {
                        if k.key() != "inputs" {
                            self.err(k.line, format!("unknown key on.workflow_dispatch.{} (allowed: inputs)", k.key()));
                            continue;
                        }
                        for (ik, iv) in self.map(v, "on.workflow_dispatch.inputs") {
                            if let Some(i) = self.input(ik, iv) {
                                d.inputs.push(i);
                            }
                        }
                    }
                }
                t.workflow_dispatch = Some(d);
            }
            other if GITHUB_EVENTS.contains(&other) => t.ignored.push(other.to_string()),
            other => self.err(line, format!("unknown event {other:?} in on: (githost runs push, pull_request, pull_request_target, merge_group, release and workflow_dispatch)")),
        }
    }

    fn input(&mut self, k: &Node, v: &Node) -> Option<Input> {
        let mut i = Input { name: k.key(), description: None, required: false, default: None, kind: "string".into(), options: vec![] };
        for (ak, av) in self.map(v, &format!("inputs.{}", i.name)) {
            match ak.key().as_str() {
                "description" => i.description = av.text(),
                "required" => match av.v {
                    N::Bool(b) => i.required = b,
                    _ => self.err(av.line, "inputs.*.required must be true or false"),
                },
                "default" => i.default = Some(av.to_json()),
                "type" => match av.text().as_deref() {
                    Some(t @ ("string" | "boolean" | "number" | "choice" | "environment")) => i.kind = t.into(),
                    _ => self.err(av.line, "inputs.*.type must be string, boolean, number, choice or environment"),
                },
                "options" => i.options = self.strings(av, "inputs.*.options"),
                "deprecationMessage" => {}
                other => self.err(ak.line, format!("unknown key inputs.{}.{other}", i.name)),
            }
        }
        if i.kind == "choice" && i.options.is_empty() {
            self.err(v.line, format!("input {} has type choice but no options", i.name));
        }
        Some(i)
    }

    fn on(&mut self, n: &Node) -> Triggers {
        let mut t = Triggers::default();
        match &n.v {
            N::Str(s) => self.event(s, n.line, None, &mut t),
            N::Seq(items) => {
                for i in items {
                    match i.text() {
                        Some(s) => self.event(&s, i.line, None, &mut t),
                        None => self.err(i.line, "on: each event must be a name"),
                    }
                }
            }
            N::Map(m) => {
                for (k, v) in m {
                    self.event(&k.key(), k.line, Some(v), &mut t);
                }
            }
            _ => self.err(n.line, "on: must be an event name, a list of them, or a mapping"),
        }
        t
    }

    fn step(&mut self, n: &Node, job: &str, index: usize) -> Option<Step> {
        let what = format!("jobs.{job}.steps[{index}]");
        let m = match &n.v {
            N::Map(m) => m,
            _ => {
                self.err(n.line, format!("{what} must be a mapping"));
                return None;
            }
        };
        let mut s = Step { line: n.line, id: None, name: None, kind: StepKind::Run { script: String::new(), shell: None, working_directory: None }, env: Map::new(), cond: None, continue_on_error: None, timeout_minutes: None };
        let (mut run, mut uses, mut shell, mut wd, mut with) = (None, None, None, None, Map::new());
        let mut with_line = 0;
        for (k, v) in m {
            let key = k.key();
            match key.as_str() {
                "id" => {
                    if let Some(id) = v.text() {
                        if !valid_id(&id) {
                            self.err(v.line, format!("step id {id:?} must start with a letter or '_' and hold only letters, digits, '-' and '_'"));
                        }
                        s.id = Some(id);
                    }
                }
                "name" => s.name = self.string(v, "name"),
                "run" => run = self.string(v, "run"),
                "uses" => uses = self.string(v, "uses"),
                "shell" => shell = self.shell(v),
                "working-directory" => wd = self.string(v, "working-directory"),
                "with" => {
                    with_line = k.line;
                    for (wk, wv) in self.map(v, "with") {
                        if let Some(t) = wv.text() {
                            self.check_template(wv.line, &t, "with");
                        }
                        with.insert(wk.key(), wv.to_json());
                    }
                }
                "env" => s.env = self.env(v, &format!("{what}.env")),
                "if" => {
                    let c = v.text().unwrap_or_default();
                    self.check_cond(v.line, &c, "if");
                    s.cond = Some(c);
                }
                "continue-on-error" => s.continue_on_error = self.scalar_value(v, "continue-on-error"),
                "timeout-minutes" => s.timeout_minutes = self.scalar_value(v, "timeout-minutes"),
                other => self.err(k.line, format!("unknown key {what}.{other} (allowed: id, name, run, uses, with, shell, working-directory, env, if, continue-on-error, timeout-minutes)")),
            }
        }
        s.kind = match (run, uses) {
            (Some(script), None) => {
                if with_line > 0 {
                    self.err(with_line, format!("{what}: 'with' goes with 'uses', not 'run'"));
                }
                StepKind::Run { script, shell, working_directory: wd }
            }
            (None, Some(action)) => {
                if shell.is_some() || wd.is_some() {
                    self.err(n.line, format!("{what}: shell and working-directory go with 'run', not 'uses'"));
                }
                StepKind::Uses { action, with }
            }
            (Some(_), Some(_)) => {
                self.err(n.line, format!("{what} has both run and uses; a step does one"));
                return None;
            }
            (None, None) => {
                self.err(n.line, format!("{what} needs run or uses"));
                return None;
            }
        };
        Some(s)
    }

    fn job(&mut self, k: &Node, n: &Node) -> Option<Job> {
        let id = k.key();
        if !valid_id(&id) {
            self.err(k.line, format!("job id {id:?} must start with a letter or '_' and hold only letters, digits, '-' and '_'"));
        }
        let mut j = Job { id: id.clone(), line: k.line, ..Default::default() };
        let m = match &n.v {
            N::Map(m) => m,
            _ => {
                self.err(n.line, format!("jobs.{id} must be a mapping"));
                return None;
            }
        };
        let mut have_runs_on = false;
        let mut steps_line = None;
        for (k, v) in m {
            let key = k.key();
            match key.as_str() {
                "name" => j.name = self.string(v, "name"),
                "runs-on" => {
                    have_runs_on = true;
                    j.runs_on = v.to_json();
                }
                "needs" => j.needs = self.strings(v, "needs"),
                "if" => {
                    let c = v.text().unwrap_or_default();
                    self.check_cond(v.line, &c, "if");
                    j.cond = Some(c);
                }
                "strategy" => {
                    let mut st = Strategy::default();
                    let mut have_matrix = false;
                    for (sk, sv) in self.map(v, "strategy") {
                        match sk.key().as_str() {
                            "matrix" => {
                                have_matrix = true;
                                match &sv.v {
                                    N::Map(_) => st.matrix = sv.to_json(),
                                    N::Str(s) if expr::has_template(s) => {
                                        self.check_template(sv.line, s, "strategy.matrix");
                                        st.matrix = Value::String(s.clone());
                                    }
                                    _ => self.err(sv.line, "strategy.matrix must be a mapping or a ${{ }} expression"),
                                }
                                if let Some(m) = sv.map() {
                                    for (mk, mv) in m {
                                        let key = mk.key();
                                        let ok = match key.as_str() {
                                            "include" | "exclude" => matches!(mv.v, N::Seq(_)) || matches!(&mv.v, N::Str(s) if expr::has_template(s)),
                                            _ => matches!(mv.v, N::Seq(_)) || matches!(&mv.v, N::Str(s) if expr::has_template(s)),
                                        };
                                        if !ok {
                                            self.err(mv.line, format!("strategy.matrix.{key} must be a list"));
                                        }
                                    }
                                }
                            }
                            "fail-fast" => st.fail_fast = self.scalar_value(sv, "fail-fast"),
                            "max-parallel" => st.max_parallel = self.scalar_value(sv, "max-parallel"),
                            other => self.err(sk.line, format!("unknown key strategy.{other} (allowed: matrix, fail-fast, max-parallel)")),
                        }
                    }
                    if !have_matrix {
                        self.err(v.line, "strategy needs a matrix");
                    }
                    j.strategy = Some(st);
                }
                "timeout-minutes" => j.timeout_minutes = self.scalar_value(v, "timeout-minutes"),
                "continue-on-error" => j.continue_on_error = self.scalar_value(v, "continue-on-error"),
                "outputs" => {
                    for (ok, ov) in self.map(v, "outputs") {
                        if let Some(s) = self.string(ov, "outputs") {
                            j.outputs.push((ok.key(), s));
                        }
                    }
                }
                "env" => j.env = self.env(v, &format!("jobs.{id}.env")),
                "defaults" => j.defaults = self.defaults(v, &format!("jobs.{id}.defaults")),
                "steps" => {
                    steps_line = Some(v.line);
                    match &v.v {
                        N::Seq(items) => {
                            for (i, s) in items.iter().enumerate() {
                                if let Some(s) = self.step(s, &id, i) {
                                    j.steps.push(s);
                                }
                            }
                        }
                        _ => self.err(v.line, format!("jobs.{id}.steps must be a list")),
                    }
                }
                "container" => j.container = self.container(v, &format!("jobs.{id}.container")),
                "services" => {
                    for (sk, sv) in self.map(v, &format!("jobs.{id}.services")) {
                        let name = sk.key();
                        if !valid_id(&name) {
                            self.err(sk.line, format!("jobs.{id}.services: {name:?} must be letters, digits, - and _, starting with a letter or _"));
                        }
                        let spec = self.container(sv, &format!("jobs.{id}.services.{name}"));
                        j.services.extend(spec.map(|s| (name, s)));
                    }
                }
                "uses" | "with" | "secrets" => j.unsupported = Some(format!("jobs.{id}.{key}: reusable workflows aren't supported by githost's runner yet; inline the called workflow's jobs")),
                "concurrency" => j.concurrency = self.concurrency(v, &format!("jobs.{id}.concurrency")),
                "permissions" => j.permissions = self.permissions(v, &format!("jobs.{id}.permissions")),
                "environment" => j.ignored.push(key),
                other => self.err(k.line, format!("unknown key jobs.{id}.{other} (allowed: name, runs-on, needs, if, strategy, timeout-minutes, continue-on-error, outputs, env, defaults, concurrency, permissions, container, services, steps)")),
            }
        }
        let reusable = j.unsupported.as_deref().is_some_and(|u| u.contains("reusable"));
        if !have_runs_on && !reusable {
            self.err(k.line, format!("jobs.{id} needs runs-on (ubuntu-latest, for githost's runner)"));
        }
        if j.steps.is_empty() && !reusable && self.errors.is_empty() {
            self.err(steps_line.unwrap_or(k.line), format!("jobs.{id} needs at least one step"));
        }
        let mut seen = BTreeSet::new();
        for s in &j.steps {
            if let Some(sid) = &s.id
                && !seen.insert(sid.clone())
            {
                self.err(s.line, format!("step id {sid:?} is used twice in jobs.{id}"));
            }
        }
        Some(j)
    }
}

fn valid_id(s: &str) -> bool {
    let mut c = s.chars();
    c.next().is_some_and(|f| f.is_ascii_alphabetic() || f == '_') && c.all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

/// Parse one workflow file. `path` is its path in the repository, used in errors.
pub fn parse(path: &str, src: &str) -> Result<Workflow, Errors> {
    let mut p = P { file: path.to_string(), errors: Vec::new() };
    let root = match yaml::load(src) {
        Ok(n) => n,
        Err((line, msg)) => {
            p.err(line, format!("invalid YAML: {msg}"));
            return Err(Errors(p.errors));
        }
    };
    let mut w = Workflow { path: path.to_string(), ..Default::default() };
    let top = match &root.v {
        N::Map(m) => m.clone(),
        _ => {
            p.err(root.line, "a workflow file is a mapping with on: and jobs:");
            return Err(Errors(p.errors));
        }
    };
    let (mut have_on, mut have_jobs) = (false, false);
    for (k, v) in &top {
        match k.key().as_str() {
            "name" => w.name = p.string(v, "name"),
            "run-name" => w.run_name = p.string(v, "run-name"),
            "on" => {
                have_on = true;
                w.on = p.on(v);
            }
            "env" => w.env = p.env(v, "env"),
            "defaults" => w.defaults = p.defaults(v, "defaults"),
            "jobs" => {
                have_jobs = true;
                for (jk, jv) in p.map(v, "jobs") {
                    if let Some(j) = p.job(jk, jv) {
                        w.jobs.push(j);
                    }
                }
                if w.jobs.is_empty() && p.errors.is_empty() {
                    p.err(v.line, "jobs: is empty; add at least one job");
                }
            }
            "concurrency" => w.concurrency = p.concurrency(v, "concurrency"),
            "permissions" => w.permissions = p.permissions(v, "permissions"),
            other => p.err(k.line, format!("unknown top-level key {other:?} (allowed: name, run-name, on, env, defaults, jobs, permissions, concurrency)")),
        }
    }
    if !have_on {
        p.err(1, "the workflow has no on: (add e.g. `on: push`)");
    }
    if !have_jobs {
        p.err(1, "the workflow has no jobs:");
    }
    // needs: known jobs, no cycles.
    let ids: HashMap<&str, usize> = w.jobs.iter().map(|j| (j.id.as_str(), j.line)).collect();
    for j in &w.jobs {
        for n in &j.needs {
            if !ids.contains_key(n.as_str()) {
                p.err(j.line, format!("jobs.{} needs {n:?}, which isn't a job in this workflow", j.id));
            }
        }
    }
    if let Some(cycle) = find_cycle(&w) {
        p.err(w.job(&cycle[0]).map_or(1, |j| j.line), format!("jobs depend on each other in a cycle: {}", cycle.join(" -> ")));
    }
    if p.errors.is_empty() { Ok(w) } else { Err(Errors(p.errors)) }
}

fn find_cycle(w: &Workflow) -> Option<Vec<String>> {
    // 0 = unvisited, 1 = on stack, 2 = done
    fn visit<'a>(w: &'a Workflow, id: &'a str, state: &mut HashMap<&'a str, u8>, stack: &mut Vec<&'a str>) -> Option<Vec<String>> {
        match state.get(id) {
            Some(1) => {
                let start = stack.iter().position(|s| *s == id).unwrap_or(0);
                let mut c: Vec<String> = stack[start..].iter().map(|s| s.to_string()).collect();
                c.push(id.to_string());
                return Some(c);
            }
            Some(2) => return None,
            _ => {}
        }
        state.insert(id, 1);
        stack.push(id);
        if let Some(j) = w.job(id) {
            for n in &j.needs {
                if let Some(c) = visit(w, n, state, stack) {
                    return Some(c);
                }
            }
        }
        stack.pop();
        state.insert(id, 2);
        None
    }
    let mut state = HashMap::new();
    for j in &w.jobs {
        if let Some(c) = visit(w, &j.id, &mut state, &mut Vec::new()) {
            return Some(c);
        }
    }
    None
}

/// The checkout builtin: `actions/checkout@<anything>`.
pub fn is_checkout(action: &str) -> bool {
    builtin(action) == Some(Builtin::Checkout)
}

/// The actions githost runs itself, whatever version a workflow names; every other is fetched (action.rs).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Builtin {
    Checkout,
    Upload,
    Download,
    /// actions/cache: restore now, save after the job if it succeeds.
    Cache,
    CacheRestore,
    CacheSave,
}

pub fn builtin(action: &str) -> Option<Builtin> {
    let a = action.split('@').next()?.to_ascii_lowercase();
    match a.as_str() {
        "actions/checkout" => Some(Builtin::Checkout),
        "actions/upload-artifact" => Some(Builtin::Upload),
        "actions/download-artifact" => Some(Builtin::Download),
        "actions/cache" => Some(Builtin::Cache),
        "actions/cache/restore" => Some(Builtin::CacheRestore),
        "actions/cache/save" => Some(Builtin::CacheSave),
        _ => None,
    }
}

#[cfg(test)]
mod tests;

#[cfg(target_arch = "wasm32")]
mod abi {
    //! `wf_alloc` a buffer, write the JSON, call `wf_start` or `wf_step`, read the JSON answer at
    //! `ptr = ret >> 32`, `len = ret & 0xffffffff`: `{"ok": …}` or `{"error": "…"}`. An instance
    //! plans once and is dropped, so nothing is freed and nothing of one repository's stays.
    use super::plan;
    use serde_json::{Value, json};

    #[unsafe(no_mangle)]
    pub extern "C" fn wf_alloc(len: usize) -> *mut u8 {
        leak(vec![0; len]).0
    }

    /// # Safety
    /// `ptr`/`len` must be a buffer from `wf_alloc`.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wf_start(ptr: *const u8, len: usize) -> u64 {
        let input = serde_json::from_slice(unsafe { std::slice::from_raw_parts(ptr, len) });
        answer(input.map_err(|e| e.to_string()).map(|i| json!(plan::start(&i))))
    }

    /// # Safety
    /// `ptr`/`len` must be a buffer from `wf_alloc`.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn wf_step(ptr: *const u8, len: usize) -> u64 {
        let input = serde_json::from_slice(unsafe { std::slice::from_raw_parts(ptr, len) });
        answer(input.map_err(|e| e.to_string()).and_then(|i| plan::step(&i)).map(|o| json!(o)))
    }

    fn answer(r: Result<Value, String>) -> u64 {
        let v = match r {
            Ok(v) => json!({"ok": v}),
            Err(e) => json!({"error": e}),
        };
        let (p, l) = leak(v.to_string().into_bytes());
        ((p as u64) << 32) | l as u64
    }

    fn leak(v: Vec<u8>) -> (*mut u8, usize) {
        let b = Box::leak(v.into_boxed_slice());
        (b.as_mut_ptr(), b.len())
    }
}
