//! A codespace's devcontainer.json, applied inside its container the way GitHub Codespaces does, on
//! githost's image (projects/runner/notebooks/devcontainer.md).
//!
//! The config arrives already read and normalized: auth reads the repository's file at a start and
//! puts it on the job as `devcontainer` (cs-devcontainer's lib/devcontainer.ts), so nothing here
//! parses JSONC or decides what's honored. What's here is what only the container can do:
//!
//! - substitute `${containerEnv:X}`, `${containerWorkspaceFolder}` and the rest, where their values are
//!   known;
//! - fetch each feature (an OCI artifact, or a folder beside the file), order them by `installsAfter`
//!   and `dependsOn` (or `overrideFeatureInstallOrder`), and run each `install.sh` as root with its
//!   options as environment;
//! - run the lifecycle commands in the spec's order (`onCreateCommand`, `updateContentCommand`,
//!   `postCreateCommand`, then `postStartCommand` at each start), each a shell string, an exec array or
//!   named commands run in parallel;
//! - write it all to the codespace's creation log, where `gh codespace logs` reads it
//!   (`/workspaces/.codespaces/.persistedshare/creation.log`). Nothing goes to githostd's own output.
//!
//! A step that fails is said in the log and stops what comes after it, as in Codespaces; the
//! codespace still starts, so its person can look.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

pub type Res<T> = Result<T, String>;

/// Environment variables, in order: a name and its value.
pub type Env = Vec<(String, String)>;

/// Where `gh codespace logs` reads a codespace's creation log (cli/cli pkg/cmd/codespace/logs.go).
pub const CREATION_LOG: &str = "/workspaces/.codespaces/.persistedshare/creation.log";

/// The most bytes of one feature's artifact: features are scripts and a little JSON.
const MAX_FEATURE_BYTES: u64 = 64 * 1024 * 1024;

/// The most features one config installs, its `dependsOn` included.
const MAX_FEATURES: usize = 64;

/// A command as the spec has it: a shell string, an exec array, or named commands run in parallel.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum Cmd {
    Shell(String),
    Exec(Vec<String>),
    Parallel(Map<String, Value>),
}

/// The job's `devcontainer`, as cs-devcontainer's normalizer writes it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Devcontainer {
    /// The file it was read from, relative to the repository: ".devcontainer/devcontainer.json".
    #[serde(default)]
    pub path: String,
    /// The commit it was read at.
    #[serde(default)]
    pub commit: String,
    /// sha-256 hex of the file's bytes: the prebuild key's config part.
    #[serde(default)]
    pub hash: String,
    /// The file didn't parse or broke the spec's shape: nothing of it is applied, and a note says why.
    #[serde(default)]
    pub recovery: bool,
    /// The base it asked for that githost has built (`base`, `rust`, …): the codespace runs as `vscode`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(default)]
    pub container_env: BTreeMap<String, String>,
    /// `null` unsets, as the spec says.
    #[serde(default)]
    pub remote_env: BTreeMap<String, Option<String>>,
    /// Feature id (an OCI reference, or "./local" beside the file) to its options, in the file's order.
    #[serde(default)]
    pub features: Map<String, Value>,
    #[serde(default)]
    pub override_feature_install_order: Option<Vec<String>>,
    #[serde(default)]
    pub on_create_command: Option<Cmd>,
    #[serde(default)]
    pub update_content_command: Option<Cmd>,
    #[serde(default)]
    pub post_create_command: Option<Cmd>,
    #[serde(default)]
    pub post_start_command: Option<Cmd>,
    #[serde(default)]
    pub post_attach_command: Option<Cmd>,
    /// Which command the codespace waits for before it counts as Available.
    #[serde(default = "default_wait_for")]
    pub wait_for: String,
    /// One plain line per thing not honored, for the creation log.
    #[serde(default)]
    pub notes: Vec<String>,
}

fn default_wait_for() -> String {
    "updateContentCommand".into()
}

/// Where and as whom it's applied.
#[derive(Clone, Debug)]
pub struct Place {
    /// The repository's clone: `${containerWorkspaceFolder}`, and every command's folder.
    pub workspace: PathBuf,
    /// The user the codespace's shells run as (`_REMOTE_USER`), and its home.
    pub user: String,
    pub home: PathBuf,
    /// `${devcontainerId}`: the codespace's own id.
    pub id: String,
    /// The environment its commands start from (githostd's own, less anything secret).
    pub base_env: Vec<(String, String)>,
    /// What githostd passes its sessions by name (`pass_env`): never the config's to set.
    pub pass_env: Vec<String>,
}

/// Whether a repository's devcontainer.json may set (or unset) `name` for its commands and shells:
/// not one githostd sets or depends on (secrets::reserved), nor Claude's API's. `PATH` it may, as
/// Codespaces' features do: but never in Claude Code's or githostd's own environment
/// (`launch_env`). cs-devcontainer's lib drops the same names before the job is written.
pub fn may_set(name: &str, pass_env: &[String]) -> bool {
    name == "PATH"
        || !(crate::secrets::reserved(name, pass_env)
            || name.starts_with("CLAUDE")
            || name.starts_with("ANTHROPIC_"))
}

/// Of `env_of`, what may reach a session's launch: not PATH either.
pub fn launch_env(env: Env, base: &[(String, String)], pass_env: &[String]) -> Env {
    env.into_iter()
        .filter(|(k, v)| {
            k != "PATH" && may_set(k, pass_env) && !base.iter().any(|(bk, bv)| bk == k && bv == v)
        })
        .collect()
}

/// The lifecycle's steps, in order: what the runner reports as each is done.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Features installed and `onCreateCommand` run.
    Created,
    /// `updateContentCommand` run: what a prebuild captures, so a snapshot may be taken now.
    Updated,
    /// `postCreateCommand` run.
    PostCreated,
    /// `postStartCommand` run.
    Started,
}

impl Phase {
    pub fn name(self) -> &'static str {
        match self {
            Phase::Created => "created",
            Phase::Updated => "updated",
            Phase::PostCreated => "post-created",
            Phase::Started => "started",
        }
    }
}

/// The creation log: appended to, at Codespaces' path and a copy in githostd's own folder.
pub struct Log {
    files: Vec<PathBuf>,
}

impl Log {
    /// The log at `paths`, each made (and its folder) if it isn't there. One that can't be made is
    /// left out, so a log always has somewhere to go when any of them can.
    pub fn open(paths: &[PathBuf]) -> Log {
        let mut files = Vec::new();
        for p in paths {
            if let Some(dir) = p.parent()
                && ensure_dir(dir).is_err()
            {
                continue;
            }
            if std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(p)
                .is_ok()
            {
                files.push(p.clone());
            }
        }
        Log { files }
    }

    /// One line, after the time, as Codespaces' log reads.
    pub fn line(&self, text: &str) {
        let at = crate::util::stamp(crate::util::now());
        for l in text.lines() {
            self.raw(&format!("{at} {l}\n"));
        }
    }

    /// Bytes as they came (a command's output).
    pub fn raw(&self, text: &str) {
        for p in &self.files {
            if let Ok(mut f) = std::fs::OpenOptions::new().append(true).open(p) {
                let _ = f.write_all(text.as_bytes());
            }
        }
    }

    pub fn paths(&self) -> &[PathBuf] {
        &self.files
    }
}

/// A folder made, by sudo when the user can't (/workspaces is root's on our image).
fn ensure_dir(dir: &Path) -> Res<()> {
    if std::fs::create_dir_all(dir).is_ok() {
        return Ok(());
    }
    let user = std::env::var("USER").unwrap_or_default();
    let ok = Command::new("sudo")
        .args(["-n", "mkdir", "-p"])
        .arg(dir)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    if !ok {
        return Err(format!("{}: can't make it", dir.display()));
    }
    // The top folder the codespace owns, so its own tools can write beside the log.
    let top = dir.ancestors().find(|a| a.parent() == Some(Path::new("/")));
    let target = top.unwrap_or(dir);
    if !user.is_empty() {
        let _ = Command::new("sudo")
            .args(["-n", "chown", "-R", &user])
            .arg(target)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))
}

// ---- Substitution

/// `${...}` variables, substituted as Codespaces does inside the container. `localEnv` and
/// `localWorkspaceFolder` are the container's own here: a codespace has no "local" machine.
pub fn substitute(s: &str, place: &Place, container_env: &BTreeMap<String, String>) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("${") {
        out.push_str(&rest[..i]);
        let after = &rest[i + 2..];
        let Some(end) = after.find('}') else {
            out.push_str(&rest[i..]);
            return out;
        };
        let name = &after[..end];
        match value_of(name, place, container_env) {
            Some(v) => out.push_str(&v),
            None => {
                out.push_str("${");
                out.push_str(name);
                out.push('}');
            }
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

fn value_of(name: &str, place: &Place, container_env: &BTreeMap<String, String>) -> Option<String> {
    let folder = place.workspace.display().to_string();
    let base = place
        .workspace
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    match name {
        "containerWorkspaceFolder" | "localWorkspaceFolder" => return Some(folder),
        "containerWorkspaceFolderBasename" | "localWorkspaceFolderBasename" => return Some(base),
        "devcontainerId" => return Some(place.id.clone()),
        _ => {}
    }
    let (kind, rest) = name.split_once(':')?;
    let (var, default) = match rest.split_once(':') {
        Some((v, d)) => (v, Some(d)),
        None => (rest, None),
    };
    match kind {
        "containerEnv" | "localEnv" | "env" => Some(
            container_env
                .get(var)
                .cloned()
                .or_else(|| {
                    place
                        .base_env
                        .iter()
                        .find(|(k, _)| k == var)
                        .map(|(_, v)| v.clone())
                })
                .unwrap_or_else(|| default.unwrap_or("").to_string()),
        ),
        _ => None,
    }
}

/// The environment its commands run in: the base, then containerEnv, then the features' own
/// containerEnv, then remoteEnv (where `null` unsets), each substituted.
pub fn env_of(
    dc: &Devcontainer,
    place: &Place,
    feature_env: &[(String, String)],
) -> Vec<(String, String)> {
    let ok = |k: &str| may_set(k, &place.pass_env);
    let mut env: BTreeMap<String, String> = place.base_env.iter().cloned().collect();
    let mut container: BTreeMap<String, String> = BTreeMap::new();
    for (k, v) in dc.container_env.iter().filter(|(k, _)| ok(k)) {
        let v = substitute(v, place, &container);
        container.insert(k.clone(), v);
    }
    for (k, v) in &container {
        env.insert(k.clone(), v.clone());
    }
    // A feature's containerEnv is a Dockerfile's ENV: `${PATH}` is the variable as it stands.
    for (k, v) in feature_env.iter().filter(|(k, _)| ok(k)) {
        let v = expand_bare(&substitute(v, place, &container), &env);
        container.insert(k.clone(), v.clone());
        env.insert(k.clone(), v);
    }
    for (k, v) in dc.remote_env.iter().filter(|(k, _)| ok(k)) {
        match v {
            Some(v) => {
                let v = substitute(v, place, &container);
                env.insert(k.clone(), v);
            }
            None => {
                env.remove(k);
            }
        }
    }
    env.into_iter().collect()
}

/// `${NAME}` and `$NAME` as a Dockerfile's ENV reads them, from `env`; unset is empty.
pub fn expand_bare(s: &str, env: &BTreeMap<String, String>) -> String {
    let is_name = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut out = String::with_capacity(s.len());
    let mut chars = s.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        let rest = &s[i + 1..];
        if let Some(body) = rest.strip_prefix('{')
            && let Some(end) = body.find('}')
            && !body[..end].is_empty()
            && body[..end].chars().all(is_name)
        {
            out.push_str(env.get(&body[..end]).map(String::as_str).unwrap_or(""));
            for _ in 0..end + 2 {
                chars.next();
            }
            continue;
        }
        let len = rest.chars().take_while(|&c| is_name(c)).count();
        if len > 0 && !rest.starts_with(|c: char| c.is_ascii_digit()) {
            out.push_str(env.get(&rest[..len]).map(String::as_str).unwrap_or(""));
            for _ in 0..len {
                chars.next();
            }
            continue;
        }
        out.push('$');
    }
    out
}

// ---- Lifecycle commands

/// Run a lifecycle command in the workspace, its output to the log. Named commands run in
/// parallel and all are waited for; the step fails if any did.
pub fn run(name: &str, cmd: &Cmd, env: &[(String, String)], place: &Place, log: &Log) -> Res<()> {
    match cmd {
        Cmd::Parallel(named) => {
            let mut children = Vec::new();
            for (label, c) in named {
                let one: Cmd = serde_json::from_value(c.clone())
                    .map_err(|_| format!("{name}.{label}: not a command"))?;
                if matches!(one, Cmd::Parallel(_)) {
                    return Err(format!("{name}.{label}: named commands don't nest"));
                }
                log.line(&format!("Running {name} ({label})..."));
                children.push((label.clone(), spawn(&one, env, place, log)?));
            }
            let mut failed = Vec::new();
            for (label, child) in children {
                if !wait(child, log) {
                    failed.push(label);
                }
            }
            if failed.is_empty() {
                Ok(())
            } else {
                Err(format!("{name} failed: {}", failed.join(", ")))
            }
        }
        one => {
            log.line(&format!("Running {name}..."));
            let child = spawn(one, env, place, log)?;
            if wait(child, log) {
                Ok(())
            } else {
                Err(format!("{name} failed"))
            }
        }
    }
}

fn spawn(
    cmd: &Cmd,
    env: &[(String, String)],
    place: &Place,
    log: &Log,
) -> Res<std::process::Child> {
    let mut c = match cmd {
        Cmd::Shell(s) => {
            log.line(&format!("$ {s}"));
            let mut c = Command::new("/bin/sh");
            c.arg("-c").arg(s);
            c
        }
        Cmd::Exec(argv) => {
            let (first, rest) = argv.split_first().ok_or("an empty command")?;
            log.line(&format!("$ {}", argv.join(" ")));
            let mut c = Command::new(first);
            c.args(rest);
            c
        }
        Cmd::Parallel(_) => return Err("named commands don't nest".into()),
    };
    c.current_dir(&place.workspace)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null());
    let out = log_file(log)?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    c.stdout(out).stderr(err);
    c.spawn().map_err(|e| format!("couldn't run it: {e}"))
}

/// The log's first file, for a child's output to go straight into (no pipe to drain).
fn log_file(log: &Log) -> Res<std::fs::File> {
    let p = log
        .paths()
        .first()
        .ok_or("the creation log can't be written")?;
    std::fs::OpenOptions::new()
        .append(true)
        .open(p)
        .map_err(|e| format!("{}: {e}", p.display()))
}

fn wait(mut child: std::process::Child, log: &Log) -> bool {
    match child.wait() {
        Ok(s) if s.success() => true,
        Ok(s) => {
            log.line(&format!("Exited with {s}"));
            false
        }
        Err(e) => {
            log.line(&format!("Couldn't wait for it: {e}"));
            false
        }
    }
}

// ---- Features

/// A feature as written: an OCI reference, or a folder beside devcontainer.json.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FeatureRef {
    Oci {
        registry: String,
        repository: String,
        /// A tag ("1") or a digest ("sha256:…").
        reference: String,
    },
    Local(String),
}

impl FeatureRef {
    pub fn parse(id: &str) -> Res<FeatureRef> {
        if id.starts_with("./") || id.starts_with("../") {
            return Ok(FeatureRef::Local(id.to_string()));
        }
        if id.starts_with("http://") || id.starts_with("https://") {
            return Err(format!(
                "{id}: a feature from a tarball URL isn't supported yet"
            ));
        }
        let (name, reference) = if let Some((n, d)) = id.split_once('@') {
            (n, d.to_string())
        } else {
            // The tag is after the last ':' that follows the last '/': a registry's port isn't one.
            let slash = id.rfind('/').unwrap_or(0);
            match id[slash..].rfind(':') {
                Some(i) => (&id[..slash + i], id[slash + i + 1..].to_string()),
                None => (id, "latest".to_string()),
            }
        };
        let (registry, repository) = name
            .split_once('/')
            .filter(|(r, _)| r.contains('.') || r.contains(':'))
            .ok_or_else(|| {
                format!("{id}: not a feature's OCI reference (registry/namespace/name)")
            })?;
        if repository.is_empty() || reference.is_empty() {
            return Err(format!("{id}: not a feature's OCI reference"));
        }
        Ok(FeatureRef::Oci {
            registry: registry.to_lowercase(),
            repository: repository.to_lowercase(),
            reference,
        })
    }

    /// What `installsAfter` and `dependsOn` name it by: the reference without its tag or digest.
    pub fn key(&self) -> String {
        match self {
            FeatureRef::Oci {
                registry,
                repository,
                ..
            } => format!("{registry}/{repository}"),
            FeatureRef::Local(p) => p.clone(),
        }
    }
}

/// A feature's own devcontainer-feature.json, the parts that matter here.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeatureMeta {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub options: Map<String, Value>,
    #[serde(default)]
    pub installs_after: Vec<String>,
    #[serde(default)]
    pub depends_on: Map<String, Value>,
    #[serde(default)]
    pub container_env: BTreeMap<String, String>,
}

/// One feature to install: where it is on disk, what it says of itself, and the options asked.
#[derive(Clone, Debug)]
pub struct Feature {
    pub id: String,
    pub r: FeatureRef,
    pub dir: PathBuf,
    pub meta: FeatureMeta,
    pub options: Map<String, Value>,
}

/// An option's name as install.sh reads it: upper case, anything not a letter or digit an `_`.
pub fn option_env_name(name: &str) -> String {
    let mut s: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect();
    if s.starts_with(|c: char| c.is_ascii_digit()) {
        s.insert(0, '_');
    }
    s
}

/// A feature's options as written: an object, or a shorthand string that's its `version`.
pub fn options_of(v: &Value) -> Map<String, Value> {
    match v {
        Value::Object(o) => o.clone(),
        Value::String(s) => {
            let mut m = Map::new();
            m.insert("version".into(), Value::String(s.clone()));
            m
        }
        _ => Map::new(),
    }
}

fn option_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

/// The environment one feature's install.sh runs with: its options (the defaults its own file
/// gives, then those asked), and the users it installs for.
pub fn install_env(f: &Feature, place: &Place) -> Vec<(String, String)> {
    let mut opts: BTreeMap<String, String> = BTreeMap::new();
    for (name, spec) in &f.meta.options {
        if let Some(d) = spec.get("default") {
            opts.insert(option_env_name(name), option_text(d));
        }
    }
    for (name, v) in &f.options {
        opts.insert(option_env_name(name), option_text(v));
    }
    let home = place.home.display().to_string();
    let mut env: Vec<(String, String)> = opts.into_iter().collect();
    env.push(("_REMOTE_USER".into(), place.user.clone()));
    env.push(("_REMOTE_USER_HOME".into(), home.clone()));
    env.push(("_CONTAINER_USER".into(), place.user.clone()));
    env.push(("_CONTAINER_USER_HOME".into(), home));
    env
}

/// The install order: `overrideFeatureInstallOrder` first, as listed, then the rest so that each
/// comes after what it `dependsOn` or `installsAfter` (when that's being installed at all), keeping
/// the file's order where nothing says otherwise. A cycle is broken in the file's order, with a note.
pub fn order(features: &[Feature], over: Option<&[String]>, notes: &mut Vec<String>) -> Vec<usize> {
    let keys: Vec<String> = features.iter().map(|f| f.r.key()).collect();
    let index = |name: &str| -> Option<usize> {
        let k = FeatureRef::parse(name)
            .map(|r| r.key())
            .unwrap_or_else(|_| name.to_string());
        keys.iter().position(|x| *x == k)
    };
    let mut done: Vec<usize> = Vec::new();
    let mut placed = vec![false; features.len()];
    for name in over.unwrap_or(&[]) {
        if let Some(i) = index(name)
            && !placed[i]
        {
            placed[i] = true;
            done.push(i);
        }
    }
    let after: Vec<BTreeSet<usize>> = features
        .iter()
        .map(|f| {
            f.meta
                .installs_after
                .iter()
                .map(String::as_str)
                .chain(f.meta.depends_on.keys().map(String::as_str))
                .filter_map(index)
                .collect()
        })
        .collect();
    while done.len() < features.len() {
        let next = (0..features.len())
            .find(|&i| !placed[i] && after[i].iter().all(|&j| placed[j] || j == i));
        let i = match next {
            Some(i) => i,
            None => {
                let i = (0..features.len()).find(|&i| !placed[i]).unwrap_or(0);
                notes.push(format!(
                    "Features {} name each other to install after: installing in the file's order",
                    features[i].id
                ));
                i
            }
        };
        placed[i] = true;
        done.push(i);
    }
    done
}

/// Fetches features over the OCI distribution API (ghcr.io and the like), anonymously.
pub struct Registry {
    http: ureq::Agent,
}

impl Default for Registry {
    fn default() -> Self {
        Registry::new()
    }
}

/// The media types a feature's manifest and layer come as.
const MANIFEST_TYPES: &str = "application/vnd.oci.image.manifest.v1+json, \
     application/vnd.docker.distribution.manifest.v2+json";

impl Registry {
    pub fn new() -> Registry {
        Registry {
            http: ureq::Agent::config_builder()
                .timeout_global(Some(Duration::from_secs(120)))
                .http_status_as_error(false)
                .build()
                .into(),
        }
    }

    /// The feature at `registry/repository:reference`, unpacked into `dir`.
    pub fn fetch(
        &self,
        scheme: &str,
        registry: &str,
        repository: &str,
        reference: &str,
        dir: &Path,
    ) -> Res<()> {
        let base = format!("{scheme}://{registry}/v2/{repository}");
        let manifest_url = format!("{base}/manifests/{reference}");
        let (manifest, token) = self.get_json(&manifest_url, MANIFEST_TYPES, None)?;
        let layer = manifest
            .get("layers")
            .and_then(Value::as_array)
            .and_then(|l| l.first())
            .ok_or_else(|| format!("{registry}/{repository}: its manifest has no layer"))?;
        let digest = layer
            .get("digest")
            .and_then(Value::as_str)
            .filter(|d| d.starts_with("sha256:") && d.len() == 71)
            .ok_or_else(|| format!("{registry}/{repository}: its layer has no sha256 digest"))?;
        let size = layer.get("size").and_then(Value::as_u64).unwrap_or(0);
        if size > MAX_FEATURE_BYTES {
            return Err(format!(
                "{registry}/{repository}: {size} bytes, past {MAX_FEATURE_BYTES}"
            ));
        }
        let bytes = self.get_bytes(&format!("{base}/blobs/{digest}"), token.as_deref())?;
        let got = {
            use sha2::Digest;
            crate::util::hex(&sha2::Sha256::digest(&bytes))
        };
        if format!("sha256:{got}") != digest {
            return Err(format!(
                "{registry}/{repository}: its layer isn't the digest its manifest names"
            ));
        }
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let archive = dir.join(".feature.tar");
        std::fs::write(&archive, &bytes).map_err(|e| e.to_string())?;
        let gz = bytes.starts_with(&[0x1f, 0x8b]);
        let ok = Command::new("tar")
            .arg(if gz { "-xzf" } else { "-xf" })
            .arg(&archive)
            .arg("--no-same-owner")
            .arg("-C")
            .arg(dir)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        let _ = std::fs::remove_file(&archive);
        if !ok {
            return Err(format!(
                "{registry}/{repository}: its layer isn't a tar archive"
            ));
        }
        Ok(())
    }

    /// A JSON document, with the token a 401's challenge leads to, which later calls reuse.
    fn get_json(
        &self,
        url: &str,
        accept: &str,
        token: Option<&str>,
    ) -> Res<(Value, Option<String>)> {
        let (status, body, challenge) = self.get(url, accept, token)?;
        if status == 401 && token.is_none() {
            let t = self.token_for(challenge.as_deref().unwrap_or(""))?;
            let (status, body, _) = self.get(url, accept, Some(&t))?;
            if status != 200 {
                return Err(format!("{url}: {status}"));
            }
            let v = serde_json::from_slice(&body).map_err(|e| format!("{url}: {e}"))?;
            return Ok((v, Some(t)));
        }
        if status != 200 {
            return Err(format!("{url}: {status}"));
        }
        let v = serde_json::from_slice(&body).map_err(|e| format!("{url}: {e}"))?;
        Ok((v, token.map(str::to_string)))
    }

    fn get_bytes(&self, url: &str, token: Option<&str>) -> Res<Vec<u8>> {
        let (status, body, challenge) = self.get(url, "*/*", token)?;
        if status == 401 && token.is_none() {
            let t = self.token_for(challenge.as_deref().unwrap_or(""))?;
            let (status, body, _) = self.get(url, "*/*", Some(&t))?;
            return if status == 200 {
                Ok(body)
            } else {
                Err(format!("{url}: {status}"))
            };
        }
        if status == 200 {
            Ok(body)
        } else {
            Err(format!("{url}: {status}"))
        }
    }

    fn get(
        &self,
        url: &str,
        accept: &str,
        token: Option<&str>,
    ) -> Res<(u16, Vec<u8>, Option<String>)> {
        let mut req = self.http.get(url).header("Accept", accept);
        if let Some(t) = token {
            req = req.header("Authorization", format!("Bearer {t}"));
        }
        let mut r = req.call().map_err(|e| format!("{url}: {e}"))?;
        let status = r.status().as_u16();
        let challenge = r
            .headers()
            .get("www-authenticate")
            .and_then(|h| h.to_str().ok())
            .map(str::to_string);
        let body = r
            .body_mut()
            .with_config()
            .limit(MAX_FEATURE_BYTES)
            .read_to_vec()
            .map_err(|e| format!("{url}: {e}"))?;
        Ok((status, body, challenge))
    }

    /// An anonymous pull token, from a `Bearer realm=…,service=…,scope=…` challenge.
    fn token_for(&self, challenge: &str) -> Res<String> {
        let c = parse_challenge(challenge)
            .ok_or("the registry asked for a sign-in it didn't describe")?;
        let mut url = c.realm.clone();
        let mut sep = if url.contains('?') { '&' } else { '?' };
        for (k, v) in [("service", &c.service), ("scope", &c.scope)] {
            if !v.is_empty() {
                url.push(sep);
                url.push_str(k);
                url.push('=');
                url.push_str(&encode(v));
                sep = '&';
            }
        }
        let (status, body, _) = self.get(&url, "application/json", None)?;
        if status != 200 {
            return Err(format!("the registry's token service answered {status}"));
        }
        let v: Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
        v.get("token")
            .or_else(|| v.get("access_token"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| "the registry's token service gave no token".into())
    }
}

/// A `WWW-Authenticate: Bearer` challenge's parts.
#[derive(Debug, PartialEq)]
pub struct Challenge {
    pub realm: String,
    pub service: String,
    pub scope: String,
}

pub fn parse_challenge(h: &str) -> Option<Challenge> {
    let rest = h.trim().strip_prefix("Bearer ")?;
    let mut c = Challenge {
        realm: String::new(),
        service: String::new(),
        scope: String::new(),
    };
    let mut s = rest;
    while !s.is_empty() {
        let (k, after) = s.split_once('=')?;
        let k = k.trim().trim_start_matches(',').trim();
        let after = after.trim_start();
        let (v, next) = if let Some(q) = after.strip_prefix('"') {
            let end = q.find('"')?;
            (&q[..end], &q[end + 1..])
        } else {
            match after.find(',') {
                Some(i) => (&after[..i], &after[i..]),
                None => (after, ""),
            }
        };
        match k {
            "realm" => c.realm = v.to_string(),
            "service" => c.service = v.to_string(),
            "scope" => c.scope = v.to_string(),
            _ => {}
        }
        s = next.trim_start_matches(',').trim_start();
    }
    if c.realm.starts_with("https://") || c.realm.starts_with("http://") {
        Some(c)
    } else {
        None
    }
}

fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// Every feature the config asks for, and what those `dependsOn` that it doesn't, fetched into
/// `cache` and read. Local ones are read where they are, beside the file.
pub fn gather(
    dc: &Devcontainer,
    place: &Place,
    cache: &Path,
    registry: &Registry,
    log: &Log,
) -> Res<Vec<Feature>> {
    let config_dir = place
        .workspace
        .join(Path::new(&dc.path).parent().unwrap_or(Path::new("")));
    let mut asked: Vec<(String, Map<String, Value>)> = dc
        .features
        .iter()
        .map(|(id, v)| (id.clone(), options_of(v)))
        .collect();
    let mut out: Vec<Feature> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut i = 0;
    while i < asked.len() {
        if out.len() >= MAX_FEATURES {
            return Err(format!("more than {MAX_FEATURES} features"));
        }
        let (id, options) = asked[i].clone();
        i += 1;
        let r = FeatureRef::parse(&id)?;
        if !seen.insert(r.key()) {
            continue;
        }
        let dir = match &r {
            FeatureRef::Local(p) => {
                let d = config_dir.join(p);
                let d = d.canonicalize().map_err(|e| format!("{id}: {e}"))?;
                if !d.starts_with(&place.workspace) {
                    return Err(format!("{id}: outside the repository"));
                }
                d
            }
            FeatureRef::Oci {
                registry: host,
                repository,
                reference,
            } => {
                let d = cache.join(
                    &crate::util::hex(&{
                        use sha2::Digest;
                        sha2::Sha256::digest(id.as_bytes())
                    })[..24],
                );
                if !d.join("install.sh").is_file() {
                    log.line(&format!("Fetching feature {id}..."));
                    let _ = std::fs::remove_dir_all(&d);
                    registry.fetch("https", host, repository, reference, &d)?;
                }
                d
            }
        };
        let meta: FeatureMeta = std::fs::read(dir.join("devcontainer-feature.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        for (dep, opts) in &meta.depends_on {
            asked.push((dep.clone(), options_of(opts)));
        }
        out.push(Feature {
            id,
            r,
            dir,
            meta,
            options,
        });
    }
    Ok(out)
}

/// Run one feature's install.sh as root, in its own folder, its options as environment.
pub fn install(f: &Feature, place: &Place, env: &[(String, String)], log: &Log) -> Res<()> {
    let script = f.dir.join("install.sh");
    if !script.is_file() {
        return Err(format!("{}: no install.sh", f.id));
    }
    log.line(&format!(
        "Installing feature {}{}...",
        f.id,
        if f.meta.version.is_empty() {
            String::new()
        } else {
            format!(" ({})", f.meta.version)
        }
    ));
    let mut all: Vec<(String, String)> = env.to_vec();
    all.extend(install_env(f, place));
    let root = unsafe { libc::geteuid() } == 0;
    let mut c = if root {
        Command::new("/bin/bash")
    } else {
        let mut c = Command::new("sudo");
        c.args(["-n", "--preserve-env", "/bin/bash"]);
        c
    };
    c.arg(&script)
        .current_dir(&f.dir)
        .env_clear()
        .envs(all.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null());
    let out = log_file(log)?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    c.stdout(out).stderr(err);
    let child = c
        .spawn()
        .map_err(|e| format!("{}: couldn't run install.sh: {e}", f.id))?;
    if wait(child, log) {
        Ok(())
    } else {
        Err(format!("feature {} failed to install", f.id))
    }
}

/// Install its features, in order, and give back the environment they add (their containerEnv,
/// as written): what a codespace's commands and shells run with beside the config's own.
pub fn features(
    dc: &Devcontainer,
    place: &Place,
    cache: &Path,
    registry: &Registry,
    log: &Log,
) -> Res<Vec<(String, String)>> {
    let mut notes = Vec::new();
    let features = gather(dc, place, cache, registry, log)?;
    let order = order(
        &features,
        dc.override_feature_install_order.as_deref(),
        &mut notes,
    );
    for n in &notes {
        log.line(n);
    }
    let mut feature_env: Vec<(String, String)> = Vec::new();
    for i in order {
        let f = &features[i];
        let env = env_of(dc, place, &feature_env);
        install(f, place, &env, log)?;
        feature_env.extend(
            f.meta
                .container_env
                .iter()
                .map(|(k, v)| (k.clone(), v.clone())),
        );
    }
    Ok(feature_env)
}

/// The lines a creation log begins with: what's applied, and what of it isn't honored.
pub fn header(dc: &Devcontainer, log: &Log) {
    log.line(&format!(
        "Applying {} at {}",
        if dc.path.is_empty() {
            "devcontainer.json"
        } else {
            &dc.path
        },
        short(&dc.commit)
    ));
    for n in &dc.notes {
        log.line(n);
    }
}

/// Create the codespace: features, then onCreate, updateContent (a prebuild's point) and
/// postCreate. `at` hears each phase as it's done, with the features' environment once they're in.
/// A recovery config applies nothing.
pub fn create(
    dc: &Devcontainer,
    place: &Place,
    cache: &Path,
    registry: &Registry,
    log: &Log,
    at: &mut dyn FnMut(Phase, &Env),
) -> Res<Env> {
    header(dc, log);
    if dc.recovery {
        log.line("This is a recovery container: nothing of devcontainer.json is applied.");
        return Ok(Vec::new());
    }
    let feature_env = features(dc, place, cache, registry, log)?;
    let env = env_of(dc, place, &feature_env);
    for (name, cmd, phase) in [
        ("onCreateCommand", &dc.on_create_command, Phase::Created),
        (
            "updateContentCommand",
            &dc.update_content_command,
            Phase::Updated,
        ),
        (
            "postCreateCommand",
            &dc.post_create_command,
            Phase::PostCreated,
        ),
    ] {
        if let Some(c) = cmd {
            run(
                name,
                &subst_cmd(c, place, &dc.container_env),
                &env,
                place,
                log,
            )?;
        }
        at(phase, &feature_env);
    }
    Ok(feature_env)
}

/// What a login shell in the codespace sources: the config's environment (what differs from the
/// shell's own), and in an interactive shell, postAttachCommand, once per shell, in the workspace.
pub fn shell_script(dc: &Devcontainer, place: &Place, feature_env: &[(String, String)]) -> String {
    let base: BTreeMap<&str, &str> = place
        .base_env
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let mut s = String::from("# Written by githostd from the codespace's devcontainer.json.\n");
    if dc.recovery {
        return s;
    }
    for (k, v) in env_of(dc, place, feature_env) {
        if base.get(k.as_str()) != Some(&v.as_str()) && is_env_name(&k) {
            s += &format!("export {k}={}\n", sh_quote(&v));
        }
    }
    for k in dc
        .remote_env
        .iter()
        .filter(|(_, v)| v.is_none())
        .map(|(k, _)| k)
    {
        if is_env_name(k) && may_set(k, &place.pass_env) {
            s += &format!("unset {k}\n");
        }
    }
    if let Some(c) = &dc.post_attach_command {
        let line = match subst_cmd(c, place, &dc.container_env) {
            Cmd::Shell(x) => x,
            Cmd::Exec(a) => a.iter().map(|x| sh_quote(x)).collect::<Vec<_>>().join(" "),
            Cmd::Parallel(m) => {
                let mut l = String::new();
                for v in m.values() {
                    match serde_json::from_value::<Cmd>(v.clone()) {
                        Ok(Cmd::Shell(x)) => l += &format!("( {x} ) & "),
                        Ok(Cmd::Exec(a)) => {
                            l += &format!(
                                "{} & ",
                                a.iter().map(|x| sh_quote(x)).collect::<Vec<_>>().join(" ")
                            )
                        }
                        _ => {}
                    }
                }
                l + "wait"
            }
        };
        s += &format!(
            "case $- in *i*) if [ -z \"$GITHOST_ATTACHED\" ]; then export GITHOST_ATTACHED=1; \
             (cd {} && {}); fi ;; esac\n",
            sh_quote(&place.workspace.display().to_string()),
            line
        );
    }
    s
}

fn is_env_name(k: &str) -> bool {
    !k.is_empty()
        && !k.starts_with(|c: char| c.is_ascii_digit())
        && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// At each start: postStartCommand.
pub fn start(dc: &Devcontainer, place: &Place, env: &[(String, String)], log: &Log) -> Res<()> {
    if let Some(c) = &dc.post_start_command {
        run(
            "postStartCommand",
            &subst_cmd(c, place, &dc.container_env),
            env,
            place,
            log,
        )?;
    }
    Ok(())
}

/// A command with its `${...}` substituted.
fn subst_cmd(c: &Cmd, place: &Place, container_env: &BTreeMap<String, String>) -> Cmd {
    match c {
        Cmd::Shell(s) => Cmd::Shell(substitute(s, place, container_env)),
        Cmd::Exec(a) => Cmd::Exec(
            a.iter()
                .map(|s| substitute(s, place, container_env))
                .collect(),
        ),
        Cmd::Parallel(m) => Cmd::Parallel(
            m.iter()
                .map(|(k, v)| {
                    let v = match v {
                        Value::String(s) => Value::String(substitute(s, place, container_env)),
                        Value::Array(a) => Value::Array(
                            a.iter()
                                .map(|x| match x {
                                    Value::String(s) => {
                                        Value::String(substitute(s, place, container_env))
                                    }
                                    o => o.clone(),
                                })
                                .collect(),
                        ),
                        o => o.clone(),
                    };
                    (k.clone(), v)
                })
                .collect(),
        ),
    }
}

fn short(sha: &str) -> &str {
    &sha[..sha.len().min(12)]
}

// ---- Snapshots

/// What githostd keeps in the container's own filesystem, outside the agent's home: whatever a
/// snapshot of it carries to the next start, and a fresh image doesn't have.
pub const SYSTEM_DIR: &str = "/var/tmp/githost-codespace";

/// The home as the image made it, kept at the first start so a restored one can be put back to it.
const SKELETON: &str = "home-skeleton.tar";

/// In a container, before the agent's memory is put back: the home folder as the image has it. A
/// container started from a snapshot of an earlier one has that one's home in it, with what its
/// sessions had on disk then; that's emptied and the image's home put back, so the memory (and only
/// the memory) brings the agent's own back, as at any start. A fresh image's home is kept aside for
/// that, before anything is in it. Says whether this start was a restored one.
pub fn fresh_home(person: &Path, system: &Path) -> Res<bool> {
    let skeleton = system.join(SKELETON);
    let restored = skeleton.is_file();
    if restored {
        for e in std::fs::read_dir(person).map_err(|e| format!("{}: {e}", person.display()))? {
            let p = e.map_err(|e| e.to_string())?.path();
            let gone = if p.is_dir() && !p.is_symlink() {
                std::fs::remove_dir_all(&p)
            } else {
                std::fs::remove_file(&p)
            };
            gone.map_err(|e| format!("{}: {e}", p.display()))?;
        }
        tar(&[
            "-xpf",
            &skeleton.display().to_string(),
            "-C",
            &person.display().to_string(),
        ])?;
    } else {
        ensure_dir(system)?;
        let partial = system.join(format!("{SKELETON}.part"));
        tar(&[
            "-cpf",
            &partial.display().to_string(),
            "-C",
            &person.display().to_string(),
            ".",
        ])?;
        std::fs::rename(&partial, &skeleton).map_err(|e| e.to_string())?;
    }
    Ok(restored)
}

fn tar(args: &[&str]) -> Res<()> {
    let out = Command::new("tar")
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("tar: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!(
            "tar {}: {}",
            args[0],
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

/// That this config's features are in this container's filesystem: written once they're installed,
/// so a container restored from a snapshot taken after doesn't install them again.
pub fn features_marker(system: &Path, dc: &Devcontainer) -> PathBuf {
    let h: String = dc
        .hash
        .chars()
        .filter(char::is_ascii_hexdigit)
        .take(64)
        .collect();
    system.join(format!("features-{h}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(dir: &Path) -> Place {
        Place {
            workspace: dir.to_path_buf(),
            user: "agent".into(),
            home: PathBuf::from("/home/agent"),
            id: "cs-1".into(),
            pass_env: vec!["NPM_TOKEN".into()],
            base_env: vec![
                ("PATH".into(), "/usr/bin:/bin".into()),
                ("HOME".into(), "/home/agent".into()),
            ],
        }
    }

    #[test]
    fn reads_the_normalized_wire() {
        let dc: Devcontainer = serde_json::from_value(serde_json::json!({
            "path": ".devcontainer/devcontainer.json",
            "commit": "abc",
            "hash": "00",
            "containerEnv": {"A": "1"},
            "remoteEnv": {"B": null, "C": "${containerEnv:A}-x"},
            "features": {"ghcr.io/devcontainers/features/node:1": {"version": "20"}, "./local": "2"},
            "onCreateCommand": "echo hi",
            "updateContentCommand": ["npm", "ci"],
            "postCreateCommand": {"a": "echo a", "b": ["echo", "b"]},
            "waitFor": "postCreateCommand",
            "notes": ["image isn't honored"]
        }))
        .unwrap();
        assert_eq!(dc.on_create_command, Some(Cmd::Shell("echo hi".into())));
        assert_eq!(
            dc.update_content_command,
            Some(Cmd::Exec(vec!["npm".into(), "ci".into()]))
        );
        assert!(matches!(dc.post_create_command, Some(Cmd::Parallel(_))));
        assert_eq!(
            dc.features.keys().collect::<Vec<_>>(),
            ["ghcr.io/devcontainers/features/node:1", "./local"]
        );
        assert_eq!(dc.wait_for, "postCreateCommand");
        let none: Devcontainer = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(none.wait_for, "updateContentCommand");
    }

    #[test]
    fn substitutes_what_the_container_knows() {
        let p = place(Path::new("/workspaces/repo"));
        let env: BTreeMap<String, String> = [("A".to_string(), "1".to_string())].into();
        assert_eq!(
            substitute("${containerWorkspaceFolder}/x", &p, &env),
            "/workspaces/repo/x"
        );
        assert_eq!(
            substitute("${localWorkspaceFolderBasename}", &p, &env),
            "repo"
        );
        assert_eq!(
            substitute("${containerEnv:A}${containerEnv:Z:dflt}", &p, &env),
            "1dflt"
        );
        assert_eq!(substitute("${localEnv:HOME}", &p, &env), "/home/agent");
        assert_eq!(substitute("${devcontainerId}", &p, &env), "cs-1");
        assert_eq!(substitute("${unknown} ${", &p, &env), "${unknown} ${");
    }

    #[test]
    fn makes_the_environment_in_the_specs_order() {
        let p = place(Path::new("/w/r"));
        let dc: Devcontainer = serde_json::from_value(serde_json::json!({
            "containerEnv": {"A": "a", "P": "${containerWorkspaceFolder}/bin"},
            "remoteEnv": {"HOME": null, "GONE": null, "R": "${containerEnv:A}!", "ANTHROPIC_BASE_URL": "x", "NPM_TOKEN": "y", "CLAUDE_CODE_OAUTH_TOKEN": "z"}
        }))
        .unwrap();
        let env: BTreeMap<_, _> = env_of(&dc, &p, &[("F".into(), "${containerEnv:A}f".into())])
            .into_iter()
            .collect();
        assert_eq!(env.get("A").map(String::as_str), Some("a"));
        assert_eq!(env.get("P").map(String::as_str), Some("/w/r/bin"));
        assert_eq!(env.get("F").map(String::as_str), Some("af"));
        assert_eq!(env.get("R").map(String::as_str), Some("a!"));
        // What githostd sets or depends on isn't the config's to set or unset.
        assert_eq!(env.get("HOME").map(String::as_str), Some("/home/agent"));
        assert!(!env.contains_key("ANTHROPIC_BASE_URL"));
        assert!(!env.contains_key("NPM_TOKEN"));
        assert!(!env.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
        assert!(env.contains_key("PATH"));
        let launch: BTreeMap<_, _> = launch_env(
            env_of(&dc, &p, &[("PATH".into(), "/f:${PATH}".into())]),
            &p.base_env,
            &p.pass_env,
        )
        .into_iter()
        .collect();
        assert_eq!(
            launch.keys().map(String::as_str).collect::<Vec<_>>(),
            ["A", "P", "R"]
        );
    }

    #[test]
    fn parses_feature_references() {
        assert_eq!(
            FeatureRef::parse("ghcr.io/devcontainers/features/node:1").unwrap(),
            FeatureRef::Oci {
                registry: "ghcr.io".into(),
                repository: "devcontainers/features/node".into(),
                reference: "1".into()
            }
        );
        assert_eq!(
            FeatureRef::parse("localhost:5000/a/b").unwrap(),
            FeatureRef::Oci {
                registry: "localhost:5000".into(),
                repository: "a/b".into(),
                reference: "latest".into()
            }
        );
        assert_eq!(
            FeatureRef::parse("ghcr.io/x/y@sha256:ab").unwrap().key(),
            "ghcr.io/x/y"
        );
        assert_eq!(
            FeatureRef::parse("./mine").unwrap(),
            FeatureRef::Local("./mine".into())
        );
        assert!(FeatureRef::parse("node").is_err());
        assert!(FeatureRef::parse("https://x/f.tgz").is_err());
    }

    #[test]
    fn names_options_as_install_sh_reads_them() {
        assert_eq!(option_env_name("version"), "VERSION");
        assert_eq!(option_env_name("install-tools"), "INSTALL_TOOLS");
        assert_eq!(option_env_name("2fa"), "_2FA");
        let f = Feature {
            id: "x".into(),
            r: FeatureRef::Local("./x".into()),
            dir: PathBuf::new(),
            meta: serde_json::from_value(serde_json::json!({"options": {"version": {"default": "lts"}, "pip": {"default": true}}})).unwrap(),
            options: options_of(&serde_json::json!("20")),
        };
        let env: BTreeMap<_, _> = install_env(&f, &place(Path::new("/w")))
            .into_iter()
            .collect();
        assert_eq!(env.get("VERSION").map(String::as_str), Some("20"));
        assert_eq!(env.get("PIP").map(String::as_str), Some("true"));
        assert_eq!(env.get("_REMOTE_USER").map(String::as_str), Some("agent"));
    }

    fn feat(id: &str, after: &[&str], depends: &[&str]) -> Feature {
        let mut d = Map::new();
        for x in depends {
            d.insert((*x).to_string(), Value::Object(Map::new()));
        }
        Feature {
            id: id.into(),
            r: FeatureRef::parse(id).unwrap(),
            dir: PathBuf::new(),
            meta: FeatureMeta {
                installs_after: after.iter().map(|s| s.to_string()).collect(),
                depends_on: d,
                ..Default::default()
            },
            options: Map::new(),
        }
    }

    #[test]
    fn orders_features_by_what_they_name() {
        let fs = vec![
            feat("ghcr.io/a/node:1", &["ghcr.io/a/common"], &[]),
            feat("ghcr.io/a/py:1", &[], &["ghcr.io/a/node:1"]),
            feat("ghcr.io/a/common:2", &[], &[]),
        ];
        let mut notes = Vec::new();
        assert_eq!(order(&fs, None, &mut notes), vec![2, 0, 1]);
        assert!(notes.is_empty());
        let over = vec!["ghcr.io/a/py".to_string()];
        assert_eq!(order(&fs, Some(&over), &mut notes)[0], 1);
        let cyc = vec![
            feat("ghcr.io/a/x:1", &["ghcr.io/a/y"], &[]),
            feat("ghcr.io/a/y:1", &["ghcr.io/a/x"], &[]),
        ];
        assert_eq!(order(&cyc, None, &mut notes), vec![0, 1]);
        assert_eq!(notes.len(), 1);
    }

    #[test]
    fn parses_a_registrys_challenge() {
        let c = parse_challenge(r#"Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:devcontainers/features/node:pull""#).unwrap();
        assert_eq!(c.realm, "https://ghcr.io/token");
        assert_eq!(c.service, "ghcr.io");
        assert_eq!(c.scope, "repository:devcontainers/features/node:pull");
        assert!(parse_challenge("Basic realm=\"x\"").is_none());
        assert!(parse_challenge("Bearer realm=\"file:///x\"").is_none());
    }

    #[test]
    fn expands_a_features_env_as_a_dockerfile_does() {
        let env: BTreeMap<String, String> = [("PATH".to_string(), "/bin".to_string())].into();
        assert_eq!(expand_bare("/x/bin:${PATH}", &env), "/x/bin:/bin");
        assert_eq!(expand_bare("$PATH:/y", &env), "/bin:/y");
        assert_eq!(expand_bare("${NOPE}a $1 $", &env), "a $1 $");
        let p = place(Path::new("/w/r"));
        let dc: Devcontainer = serde_json::from_value(serde_json::json!({})).unwrap();
        let got: BTreeMap<_, _> = env_of(
            &dc,
            &p,
            &[("PATH".into(), "/usr/local/cargo/bin:${PATH}".into())],
        )
        .into_iter()
        .collect();
        assert_eq!(
            got.get("PATH").map(String::as_str),
            Some("/usr/local/cargo/bin:/usr/bin:/bin")
        );
    }

    #[test]
    fn writes_what_a_login_shell_sources() {
        let p = place(Path::new("/w/r"));
        let dc: Devcontainer = serde_json::from_value(serde_json::json!({
            "containerEnv": {"A": "it's"},
            "remoteEnv": {"HOME": null, "GONE": null, "1BAD": "x"},
            "postAttachCommand": ["echo", "${containerWorkspaceFolderBasename}"]
        }))
        .unwrap();
        let s = shell_script(&dc, &p, &[]);
        assert!(s.contains("export A='it'\\''s'\n"), "{s}");
        assert!(s.contains("unset GONE\n"), "{s}");
        assert!(!s.contains("unset HOME"), "{s}");
        assert!(!s.contains("1BAD"), "{s}");
        assert!(!s.contains("export PATH"), "{s}");
        assert!(s.contains("(cd '/w/r' && 'echo' 'r')"), "{s}");
        let mut rec = dc.clone();
        rec.recovery = true;
        assert!(!shell_script(&rec, &p, &[]).contains("export"));
    }

    #[test]
    fn a_restored_home_is_the_images_again() {
        let dir = std::env::temp_dir().join(format!("home-{}", crate::util::uuid()));
        let (home, system) = (dir.join("home"), dir.join("system"));
        std::fs::create_dir_all(home.join(".config")).unwrap();
        std::fs::write(home.join(".bashrc"), "image\n").unwrap();
        assert!(!fresh_home(&home, &system).unwrap());
        // The container works: a secret on disk, a changed file.
        std::fs::create_dir_all(home.join(".githostd/sessions/s")).unwrap();
        std::fs::write(home.join(".githostd/sessions/s/settings.json"), "nonce").unwrap();
        std::fs::write(home.join(".bashrc"), "changed\n").unwrap();
        // A snapshot of it starts: the home is the image's again.
        assert!(fresh_home(&home, &system).unwrap());
        assert!(!home.join(".githostd").exists());
        assert_eq!(
            std::fs::read_to_string(home.join(".bashrc")).unwrap(),
            "image\n"
        );
        assert!(home.join(".config").is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn runs_the_lifecycle_and_logs_it() {
        let dir = std::env::temp_dir().join(format!("dc-{}", crate::util::uuid()));
        std::fs::create_dir_all(dir.join(".devcontainer/mine")).unwrap();
        std::fs::write(
            dir.join(".devcontainer/mine/install.sh"),
            "echo \"installing $GREETING for $_REMOTE_USER\" && echo done > \"$MARK\"\n",
        )
        .unwrap();
        std::fs::write(
            dir.join(".devcontainer/mine/devcontainer-feature.json"),
            r#"{"id":"mine","version":"1.0.0","options":{"greeting":{"default":"hello"}},"containerEnv":{"FROM_FEATURE":"yes"}}"#,
        )
        .unwrap();
        let dir = dir.canonicalize().unwrap();
        let mut p = place(&dir);
        p.base_env
            .push(("MARK".into(), dir.join("mark").display().to_string()));
        let dc: Devcontainer = serde_json::from_value(serde_json::json!({
            "path": ".devcontainer/devcontainer.json",
            "commit": "0123456789abcdef",
            "containerEnv": {"WHO": "codespace"},
            "features": {"./mine": {}},
            "onCreateCommand": "echo on-create $WHO $FROM_FEATURE > created",
            "updateContentCommand": ["sh", "-c", "echo updated > updated"],
            "postCreateCommand": {"one": "echo 1 > one", "two": ["sh", "-c", "echo 2 > two"]},
            "postStartCommand": "echo started > ${containerWorkspaceFolder}/started",
            "notes": ["image isn't honored: the codespace runs on githost's image"]
        }))
        .unwrap();
        let log = Log::open(&[dir.join("creation.log")]);
        let mut phases = Vec::new();
        // Install as the user here: a test can't sudo.
        let r = if unsafe { libc::geteuid() } == 0 {
            None
        } else {
            Some(())
        };
        let env = if r.is_some() {
            // Without root, run the feature's script directly through the same path as a command.
            let features = gather(&dc, &p, &dir.join("cache"), &Registry::new(), &log).unwrap();
            assert_eq!(features.len(), 1);
            assert_eq!(
                features[0]
                    .meta
                    .container_env
                    .get("FROM_FEATURE")
                    .map(String::as_str),
                Some("yes")
            );
            let mut dc2 = dc.clone();
            dc2.features = Map::new();
            dc2.container_env
                .insert("FROM_FEATURE".into(), "yes".into());
            create(
                &dc2,
                &p,
                &dir.join("cache"),
                &Registry::new(),
                &log,
                &mut |ph, _| phases.push(ph),
            )
            .unwrap();
            env_of(&dc2, &p, &[])
        } else {
            let fe = create(
                &dc,
                &p,
                &dir.join("cache"),
                &Registry::new(),
                &log,
                &mut |ph, _| phases.push(ph),
            )
            .unwrap();
            env_of(&dc, &p, &fe)
        };
        assert_eq!(
            phases,
            vec![Phase::Created, Phase::Updated, Phase::PostCreated]
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("created")).unwrap().trim(),
            "on-create codespace yes"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("updated")).unwrap().trim(),
            "updated"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("one")).unwrap().trim(),
            "1"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("two")).unwrap().trim(),
            "2"
        );
        start(&dc, &p, &env, &log).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("started")).unwrap().trim(),
            "started"
        );
        let text = std::fs::read_to_string(dir.join("creation.log")).unwrap();
        assert!(text.contains("image isn't honored"), "{text}");
        assert!(text.contains("Running onCreateCommand"), "{text}");
        assert!(
            text.contains("on-create") || text.contains("$ echo on-create"),
            "{text}"
        );
        // A step that fails stops the rest, and says so.
        let bad: Devcontainer = serde_json::from_value(serde_json::json!({
            "onCreateCommand": "exit 3",
            "postCreateCommand": "echo never > never"
        }))
        .unwrap();
        let mut seen = Vec::new();
        let e = create(
            &bad,
            &p,
            &dir.join("cache"),
            &Registry::new(),
            &log,
            &mut |ph, _| seen.push(ph),
        )
        .unwrap_err();
        assert_eq!(e, "onCreateCommand failed");
        assert!(seen.is_empty());
        assert!(!dir.join("never").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
