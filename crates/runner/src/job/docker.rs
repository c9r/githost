//! What a job runs in Docker: the services beside it, a container its steps run in, and actions that
//! are images. Only where the job's own container is its alone (exec::Kind::Own): Docker is root.
//!
//! The job's folder is mounted at its own path in every one of them, so the paths a step is told are
//! true wherever it runs. Docker actions also find the workspace where GitHub puts it.

use super::{Proc, Runner, base64};
use crate::exec::{self, Kind};
use crate::workflow::action::DockerRuns;
use crate::workflow::expr::{self, Status};
use serde_json::{Map, Value, json};
use std::path::Path;
use std::time::{Duration, Instant};

/// How much of each service's log goes into the job's, from its end.
const SERVICE_LOG_LINES: &str = "1000";
/// Where GitHub mounts the workspace and the home for a Docker action. Many name these paths.
const ACTION_WORKSPACE: &str = "/github/workspace";
const ACTION_HOME: &str = "/github/home";
/// Where a job's container finds the runner's Node, which isn't the container's own: JavaScript actions
/// run with it. Alpine can't run the usual build, so the image has one for its C library too.
const NODE: &str = "/opt/githost/node";
const MUSL_NODE: &str = "/opt/githost/node-musl";

/// A container as a workflow describes it, its expressions already worked out.
#[derive(Debug, Default, PartialEq)]
struct Spec {
    image: String,
    env: Vec<(String, String)>,
    ports: Vec<String>,
    volumes: Vec<String>,
    options: Vec<String>,
    credentials: Option<(String, String)>,
    entrypoint: Option<String>,
    command: Vec<String>,
}

impl Spec {
    /// None when it names no image: a matrix leaves a container out that way.
    fn of(v: &Value) -> Result<Option<Spec>, String> {
        let m = match v {
            Value::Object(m) => m,
            v => {
                return Ok(Some(expr::to_string(v))
                    .filter(|s| !s.is_empty())
                    .map(|image| Spec {
                        image: plain(&image),
                        ..Spec::default()
                    }));
            }
        };
        let text = |k: &str| m.get(k).filter(|v| !v.is_null()).map(expr::to_string);
        let list = |k: &str| {
            m.get(k)
                .and_then(Value::as_array)
                .map(|a| a.iter().map(expr::to_string).collect::<Vec<_>>())
                .unwrap_or_default()
        };
        let words = |k: &str| {
            shlex::split(&text(k).unwrap_or_default())
                .ok_or_else(|| format!("{k} has a quote that isn't closed"))
        };
        let Some(image) = text("image").filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let cred = |k: &str| {
            m.get("credentials")
                .and_then(|c| c.get(k))
                .map(expr::to_string)
                .unwrap_or_default()
        };
        Ok(Some(Spec {
            image: plain(&image),
            env: m
                .get("env")
                .and_then(Value::as_object)
                .map(|e| {
                    e.iter()
                        .map(|(k, v)| (k.clone(), expr::to_string(v)))
                        .collect()
                })
                .unwrap_or_default(),
            ports: list("ports"),
            volumes: list("volumes"),
            options: words("options")?,
            credentials: Some((cred("username"), cred("password")))
                .filter(|c| !c.0.is_empty() && !c.1.is_empty()),
            entrypoint: text("entrypoint"),
            command: words("command")?,
        }))
    }
}

fn plain(image: &str) -> String {
    image.strip_prefix("docker://").unwrap_or(image).to_string()
}

/// The registry an image comes from, as Docker's own configuration names it.
fn registry(image: &str) -> &str {
    match image.split_once('/') {
        Some((host, _)) if host.contains(['.', ':']) || host == "localhost" => host,
        _ => "https://index.docker.io/v1/",
    }
}

/// The job's own container (`container:`), once it runs.
pub(super) struct JobContainer {
    id: String,
    /// Its image's PATH, for what a step adds to it.
    path: String,
    /// Alpine, or another with musl for its C library.
    musl: bool,
}

/// The containers a job started, and what `job.services` and `job.container` say of them.
#[derive(Default)]
pub(super) struct Containers {
    network: Option<String>,
    pub(super) own: Option<JobContainer>,
    services: Vec<(String, String)>,
    pub(super) context: Map<String, Value>,
}

/// `docker port`'s lines (`6379/tcp -> 0.0.0.0:49153`) as `job.services.<id>.ports`.
fn ports_of(out: &str) -> Map<String, Value> {
    let mut m = Map::new();
    for l in out.lines() {
        if let Some((inner, outer)) = l.split_once(" -> ")
            && let Some((_, port)) = outer.rsplit_once(':')
        {
            m.insert(
                inner.trim().trim_end_matches("/tcp").to_string(),
                json!(port.trim()),
            );
        }
    }
    m
}

impl Runner<'_> {
    /// Start what the job's `services` and `container` ask for, and wait until those that say how
    /// to tell are healthy.
    pub(super) fn start_containers(
        &mut self,
        needs: &Value,
        deadline: Instant,
    ) -> Result<(), String> {
        let job = self.job;
        if job.container.is_none() && job.services.is_empty() {
            return Ok(());
        }
        let scope = self.scope(&Map::new(), needs, Status::default());
        let spec = |what: &str, v: &Value| {
            expr::eval_deep(v, &scope)
                .map_err(|e| e.to_string())
                .and_then(|v| Spec::of(&v))
                .map_err(|e| format!("{what}: {e}"))
        };
        let own = job
            .container
            .as_ref()
            .map(|v| spec("container", v))
            .transpose()?
            .flatten();
        let mut services = Vec::new();
        for (id, v) in &job.services {
            services.extend(spec(&format!("services.{id}"), v)?.map(|s| (id.clone(), s)));
        }
        if own.is_none() && services.is_empty() {
            return Ok(());
        }
        self.can_use_docker(&format!("jobs.{}", job.id))?;
        self.line("##[group]Initialize containers");
        let r = self.start_all(own, services, deadline);
        self.line("##[endgroup]");
        r
    }

    fn start_all(
        &mut self,
        own: Option<Spec>,
        services: Vec<(String, Spec)>,
        deadline: Instant,
    ) -> Result<(), String> {
        let network = format!("githost_{}", self.job_id);
        self.docker(&["network", "create", &network])?;
        self.containers.network = Some(network.clone());
        let mut context = Map::new();
        for (id, s) in services {
            let c = self.create(
                &id,
                &s,
                &["--network-alias", &id],
                s.entrypoint.as_deref(),
                &s.command,
                deadline,
            )?;
            self.containers.services.push((id.clone(), c.clone()));
            self.docker(&["start", &c])
                .map_err(|e| format!("services.{id} ({}) didn't start: {e}", s.image))?;
            let ports = ports_of(&self.docker(&["port", &c])?);
            context.insert(id, json!({"id": c, "network": network, "ports": ports}));
        }
        self.containers
            .context
            .insert("services".into(), Value::Object(context));
        if let Some(s) = own {
            let root = self.root.to_string_lossy().into_owned();
            let (files, tools) = (
                format!("{root}:{root}"),
                format!("{0}:{0}", self.tools.display()),
            );
            let node = self
                .find("node")
                .ok_or("this runner has no Node.js, which JavaScript actions need")?;
            let (node, musl) = (
                format!("{node}:{NODE}:ro"),
                format!("{MUSL_NODE}:{MUSL_NODE}:ro"),
            );
            let workspace = self.workspace.to_string_lossy().into_owned();
            let extra = [
                "-v",
                &files,
                "-v",
                &tools,
                "-v",
                &node,
                "-v",
                &musl,
                "-v",
                "/var/run/docker.sock:/var/run/docker.sock",
                "-w",
                &workspace,
            ];
            // Steps run in it one by one, so what it runs itself only keeps it open.
            let c = self.create(
                "container",
                &s,
                &extra,
                Some("tail"),
                &["-f".into(), "/dev/null".into()],
                deadline,
            )?;
            self.docker(&["start", &c])
                .map_err(|e| format!("container ({}) didn't start: {e}", s.image))?;
            let env = self.docker(&[
                "inspect",
                "--format",
                "{{range .Config.Env}}{{println .}}{{end}}",
                &c,
            ])?;
            let path = env
                .lines()
                .find_map(|l| l.strip_prefix("PATH="))
                .unwrap_or("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
                .to_string();
            let musl = self
                .docker(&[
                    "exec",
                    &c,
                    "sh",
                    "-c",
                    "ls /lib/ld-musl-* 2>/dev/null || true",
                ])?
                .contains("ld-musl");
            self.containers
                .context
                .insert("container".into(), json!({"id": c, "network": network}));
            self.containers.own = Some(JobContainer { id: c, path, musl });
            // The checkout is the runner's user's and the container's user is often root, which git won't trust.
            std::fs::write(
                self.root.join("home/.gitconfig"),
                "[safe]\n\tdirectory = *\n",
            )
            .map_err(|e| e.to_string())?;
        }
        for (id, c) in self.containers.services.clone() {
            self.healthy(&id, &c, deadline)?;
        }
        Ok(())
    }

    /// Pull `s`'s image and make its container: its id.
    fn create(
        &mut self,
        name: &str,
        s: &Spec,
        extra: &[&str],
        entrypoint: Option<&str>,
        command: &[String],
        deadline: Instant,
    ) -> Result<String, String> {
        // Its own sign-in to the registry, apart from any other's and from what steps do.
        let config = self.root.join("files").join(format!("docker-{name}"));
        let mut signed_in: Vec<String> = Vec::new();
        if let Some((user, password)) = &s.credentials {
            std::fs::create_dir_all(&config).map_err(|e| e.to_string())?;
            let auth = json!({"auths": {registry(&s.image): {"auth": base64(format!("{user}:{password}").as_bytes())}}});
            std::fs::write(config.join("config.json"), auth.to_string())
                .map_err(|e| e.to_string())?;
            signed_in = vec!["--config".into(), config.to_string_lossy().into()];
        }
        let mut pull = vec!["docker".to_string()];
        pull.extend(signed_in);
        pull.extend(["pull".into(), s.image.clone()]);
        let pulled = self.pull(&s.image, &pull, deadline);
        std::fs::remove_dir_all(&config).ok();
        pulled?;

        let network = self.containers.network.clone().unwrap_or_default();
        let mut argv: Vec<String> = ["create", "--network", &network].map(String::from).to_vec();
        argv.extend(extra.iter().map(|s| s.to_string()));
        argv.extend(s.ports.iter().flat_map(|p| ["-p".into(), p.clone()]));
        argv.extend(s.volumes.iter().flat_map(|v| ["-v".into(), v.clone()]));
        for (k, v) in &s.env {
            argv.extend(["-e".into(), format!("{k}={v}")]);
        }
        argv.extend(s.options.iter().cloned());
        if let Some(e) = entrypoint {
            argv.extend(["--entrypoint".into(), e.into()]);
        }
        argv.push(s.image.clone());
        argv.extend(command.iter().cloned());
        let out = self
            .docker(&argv.iter().map(String::as_str).collect::<Vec<_>>())
            .map_err(|e| format!("{name}: docker create: {e}"))?;
        Ok(out.lines().last().unwrap_or_default().trim().to_string())
    }

    /// Pull an image, showing how it goes; again if the registry stumbles, as GitHub does.
    fn pull(&mut self, image: &str, argv: &[String], deadline: Instant) -> Result<(), String> {
        for wait in [2, 8, 0] {
            match self.docker_shown(argv, deadline)? {
                Proc::Exited(0) => return Ok(()),
                Proc::Exited(_) if wait > 0 => std::thread::sleep(Duration::from_secs(wait)),
                Proc::Exited(_) => break,
                _ => return Err(format!("stopped while pulling {image}")),
            }
        }
        Err(format!(
            "could not pull the image {image}. The lines above say why"
        ))
    }

    /// Wait for a service whose image or options say how to tell that it's ready.
    fn healthy(&mut self, id: &str, container: &str, deadline: Instant) -> Result<(), String> {
        let mut told = false;
        loop {
            let s = self.docker(&[
                "inspect",
                "--format",
                "{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}}",
                container,
            ])?;
            let (running, health) = s.trim().split_once(' ').unwrap_or((s.trim(), ""));
            let wrong = match health {
                _ if running != "true" => "has stopped",
                "unhealthy" => "isn't healthy",
                "starting" => "",
                _ => return Ok(()),
            };
            if !wrong.is_empty() || Instant::now() >= deadline || self.cancelled() {
                return Err(format!(
                    "services.{id} {}. Its log follows.",
                    if wrong.is_empty() {
                        "wasn't ready in time"
                    } else {
                        wrong
                    }
                ));
            }
            if !told {
                self.line(&format!("Waiting for {id} to be healthy"));
                told = true;
            }
            std::thread::sleep(Duration::from_millis(500));
            self.log.tick();
            self.heartbeat();
        }
    }

    /// Put each service's log in the job's, and stop everything. The machine's end would do as much,
    /// but not the job's log.
    pub(super) fn stop_containers(&mut self) {
        let c = std::mem::take(&mut self.containers);
        for (id, container) in &c.services {
            self.line(&format!("##[group]Log of the service {id}"));
            let log = self.docker_both(&["logs", "--tail", SERVICE_LOG_LINES, container]);
            for l in log.unwrap_or_else(|e| e).lines() {
                self.line(l);
            }
            self.line("##[endgroup]");
        }
        let ids: Vec<&str> = c
            .services
            .iter()
            .map(|s| s.1.as_str())
            .chain(c.own.iter().map(|o| o.id.as_str()))
            .collect();
        if !ids.is_empty() {
            self.docker(&[&["rm", "-f", "-v"], &ids[..]].concat()).ok();
        }
        if let Some(n) = &c.network {
            self.docker(&["network", "rm", n]).ok();
        }
    }

    /// How a step's program starts: in the job's container where it has one, else in the sandbox.
    pub(super) fn enter(
        &self,
        argv: Vec<String>,
        wd: &Path,
        env: &[(String, String)],
    ) -> Vec<String> {
        let Some(c) = &self.containers.own else {
            return self.env.cfg.sandbox.wrap(argv, &self.root);
        };
        let mut v: Vec<String> = ["docker", "exec", "-w", &wd.to_string_lossy()]
            .map(String::from)
            .to_vec();
        v.extend(named(env));
        let path: Vec<&str> = self
            .added_path
            .iter()
            .map(String::as_str)
            .chain([c.path.as_str()])
            .collect();
        v.extend([
            "-e".into(),
            format!("PATH={}", path.join(":")),
            c.id.clone(),
        ]);
        v.extend(argv);
        v
    }

    /// Node for an action's script: the runner's own, built for the container it runs in.
    pub(super) fn node_path(&self) -> Option<String> {
        match &self.containers.own {
            Some(c) => Some(if c.musl {
                format!("{MUSL_NODE}/node")
            } else {
                NODE.into()
            }),
            None => self.find("node"),
        }
    }

    /// Run a Docker action: its image, with the step's environment and the job's files.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn docker_action(
        &mut self,
        uses: &str,
        dir: &Path,
        runs: &DockerRuns,
        entrypoint: Option<String>,
        args: &[String],
        number: usize,
        env_ctx: &Map<String, Value>,
        own: Vec<(String, String)>,
        deadline: Instant,
    ) -> Result<Proc, String> {
        self.can_use_docker(&format!("uses: {uses}"))?;
        let image = match runs.image.strip_prefix("docker://") {
            Some(i) => {
                if !self.images.contains(i) {
                    self.pull(i, &["docker", "pull", i].map(String::from), deadline)?;
                    self.images.insert(i.to_string());
                }
                i.to_string()
            }
            None => self.build(uses, dir, &runs.image, deadline)?,
        };
        self.reset_files()?;
        let mut env = self.process_env(number, None, env_ctx, own);
        self.offer_caches(&mut env, true);
        let root = self.root.to_string_lossy().into_owned();
        let mut argv: Vec<String> = ["docker", "run", "--rm", "-w", ACTION_WORKSPACE]
            .map(String::from)
            .to_vec();
        for v in [
            format!("{root}:{root}"),
            format!("{}:{ACTION_WORKSPACE}", self.workspace.display()),
            format!("{root}/home:{ACTION_HOME}"),
            "/var/run/docker.sock:/var/run/docker.sock".into(),
        ] {
            argv.extend(["-v".into(), v]);
        }
        if let Some(n) = &self.containers.network {
            argv.extend(["--network".into(), n.clone()]);
        }
        argv.extend(named(&env));
        argv.extend([
            "-e".into(),
            format!("GITHUB_WORKSPACE={ACTION_WORKSPACE}"),
            "-e".into(),
            format!("HOME={ACTION_HOME}"),
        ]);
        if let Some(e) = entrypoint.or_else(|| runs.entrypoint.clone()) {
            argv.extend(["--entrypoint".into(), e]);
        }
        argv.push(image);
        argv.extend(args.iter().cloned());
        let res = self.process(&argv, &self.workspace.clone(), &env, deadline);
        self.read_files();
        res
    }

    /// What an action's process reaches this machine as: its own, or the near end of its network.
    pub(super) fn host_for(&self, in_container: bool) -> Result<String, String> {
        let network = match &self.containers.network {
            Some(n) => n,
            None if in_container => "bridge",
            None => return Ok("127.0.0.1".into()),
        };
        self.docker(&[
            "network",
            "inspect",
            "--format",
            "{{(index .IPAM.Config 0).Gateway}}",
            network,
        ])
        .map(|a| a.trim().to_string())
    }

    /// Build the Dockerfile an action comes with, once in a job.
    fn build(
        &mut self,
        uses: &str,
        dir: &Path,
        dockerfile: &str,
        deadline: Instant,
    ) -> Result<String, String> {
        let file = super::actions::inside(dockerfile)
            .map(|p| dir.join(p))
            .ok_or_else(|| format!("uses: {uses}: {dockerfile} is outside the action"))?;
        // An action in the workspace may have changed since; its layers are kept, so asking again is cheap.
        let tag = format!("githost-action:{}", self.images.len());
        let context = file.parent().unwrap_or(dir).to_string_lossy().into_owned();
        self.line(&format!("##[group]Build {uses}"));
        let done = self.docker_shown(
            &[
                "docker",
                "build",
                "-t",
                &tag,
                "-f",
                &file.to_string_lossy(),
                &context,
            ]
            .map(String::from),
            deadline,
        );
        self.line("##[endgroup]");
        match done? {
            Proc::Exited(0) => {
                self.images.insert(tag.clone());
                Ok(tag)
            }
            Proc::Exited(_) => Err(format!(
                "uses: {uses}: its image didn't build. The lines above say why"
            )),
            _ => Err(format!(
                "uses: {uses}: stopped while its image was building"
            )),
        }
    }

    fn can_use_docker(&self, what: &str) -> Result<(), String> {
        match self.env.cfg.sandbox.kind {
            Kind::Own => Ok(()),
            _ => Err(format!(
                "{what} needs Docker, which a job can't have while it shares its machine with others. Until each job has its own, install what this one needs in a step."
            )),
        }
    }

    /// The environment Docker's own command runs with.
    fn docker_env(&self) -> Vec<(String, String)> {
        vec![
            ("PATH".into(), self.env.cfg.path.clone()),
            (
                "HOME".into(),
                self.root.join("home").to_string_lossy().into(),
            ),
        ]
    }

    fn docker_shown(&mut self, argv: &[String], deadline: Instant) -> Result<Proc, String> {
        let env = self.docker_env();
        self.process(argv, &self.root.clone(), &env, deadline)
    }

    /// What a `docker` command prints, or why it failed.
    fn docker(&self, args: &[&str]) -> Result<String, String> {
        self.docker_run(args).map(|(out, _)| out)
    }

    /// The same, with what it printed as errors too: a container's log has both.
    fn docker_both(&self, args: &[&str]) -> Result<String, String> {
        self.docker_run(args).map(|(out, err)| out + &err)
    }

    fn docker_run(&self, args: &[&str]) -> Result<(String, String), String> {
        let argv: Vec<String> = ["docker"]
            .iter()
            .chain(args)
            .map(|s| s.to_string())
            .collect();
        let out = exec::spawn(
            &argv,
            &self.root,
            &self.docker_env(),
            self.env.cfg.limits,
            self.uid,
        )
        .and_then(|c| c.wait_with_output())
        .map_err(|e| format!("could not run docker: {e}"))?;
        let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
        if !out.status.success() {
            return Err(text(&out.stderr).trim().to_string());
        }
        Ok((text(&out.stdout), text(&out.stderr)))
    }
}

/// `-e NAME` for each variable a container is to have: Docker's command takes the value from its own
/// environment, so no value is an argument. What describes this machine isn't passed on.
fn named(env: &[(String, String)]) -> Vec<String> {
    env.iter()
        .filter(|(k, _)| !matches!(k.as_str(), "PATH" | "USER" | "LOGNAME" | "ImageOS"))
        .flat_map(|(k, _)| ["-e".to_string(), k.clone()])
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_container_from_a_workflow() {
        assert_eq!(
            Spec::of(&json!("node:24")).unwrap().unwrap().image,
            "node:24"
        );
        assert_eq!(Spec::of(&json!("")).unwrap(), None);
        assert_eq!(
            Spec::of(&json!({"image": "", "ports": [80]})).unwrap(),
            None
        );
        let s = Spec::of(&json!({
            "image": "postgres:17", "env": {"A": 1}, "ports": [5432, "8080:80"], "volumes": ["/a:/b"],
            "options": "--health-cmd \"pg_isready -U x\" --health-interval 10s", "credentials": {"username": "u", "password": "p"},
        }))
        .unwrap()
        .unwrap();
        assert_eq!(s.env, [("A".to_string(), "1".to_string())]);
        assert_eq!(s.ports, ["5432", "8080:80"]);
        assert_eq!(
            s.options,
            [
                "--health-cmd",
                "pg_isready -U x",
                "--health-interval",
                "10s"
            ]
        );
        assert_eq!(s.credentials, Some(("u".into(), "p".into())));
        assert!(
            Spec::of(&json!({"image": "x", "options": "--a \"b"}))
                .unwrap_err()
                .contains("quote")
        );
    }

    #[test]
    fn registries_and_ports() {
        assert_eq!(registry("redis:7"), "https://index.docker.io/v1/");
        assert_eq!(registry("acme/app"), "https://index.docker.io/v1/");
        assert_eq!(registry("ghcr.io/acme/app:1"), "ghcr.io");
        assert_eq!(registry("localhost:5000/app"), "localhost:5000");
        let p =
            ports_of("6379/tcp -> 0.0.0.0:49153\n6379/tcp -> [::]:49153\n53/udp -> 0.0.0.0:53\n");
        assert_eq!(Value::Object(p), json!({"6379": "49153", "53/udp": "53"}));
    }
}
