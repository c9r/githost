//! Planning a run, as Repo drives it: `start` once, then `step` each time a job ends.
use githost_workflow::plan::{self, StartIn, StartOut, StepIn, StepOut};
use serde_json::{Value, json};

const PATH: &str = ".github/workflows/w.yml";

fn start_with(files: &[(&str, &str)], event: Value, rest: Value) -> StartOut {
    let files: Vec<Value> = files.iter().map(|(p, c)| json!({"path": p, "content": c})).collect();
    let mut i = json!({"files": files, "event": event});
    i.as_object_mut().unwrap().extend(rest.as_object().unwrap().clone());
    plan::start(&serde_json::from_value::<StartIn>(i).unwrap())
}

fn push() -> Value {
    json!({"repo": "acme/app", "event": "push", "sha": "a".repeat(40), "ref": "refs/heads/main", "actor": "ann", "vars": {"REGION": "eu"}})
}

/// A run driven as Repo would: what's ready is started, and `done` ends a job.
struct Run {
    source: String,
    github: Value,
    inputs: Value,
    jobs: Vec<Value>,
    cancelled: bool,
}

impl Run {
    fn new(jobs: &str) -> Run {
        let source = format!("on: push\njobs:\n{jobs}");
        let out = start_with(&[(PATH, &source)], push(), json!({}));
        let [r] = out.runs.as_slice() else { panic!("{out:?}") };
        assert_eq!(r.error, None);
        let jobs = json!(r.jobs).as_array().unwrap().clone();
        Run { source, github: r.github.clone(), inputs: r.inputs.clone(), jobs, cancelled: false }
    }
    fn step(&mut self) -> StepOut {
        let i = json!({"path": PATH, "source": self.source, "github": self.github, "inputs": self.inputs, "vars": {"REGION": "eu"}, "cancelled": self.cancelled, "jobs": self.jobs});
        let out = plan::step(&serde_json::from_value::<StepIn>(i).unwrap()).unwrap();
        for x in &out.expand {
            let at = self.at(&x.key);
            self.jobs.splice(at..=at, json!(x.jobs).as_array().unwrap().clone());
        }
        for e in &out.end {
            self.set(&e.key, json!({"state": "done", "conclusion": e.conclusion}));
        }
        for r in &out.ready {
            self.set(&r.key, json!({"state": "active", "continues": r.continues}));
        }
        out
    }
    fn at(&self, key: &str) -> usize {
        self.jobs.iter().position(|j| j["key"] == key).unwrap_or_else(|| panic!("no job {key}"))
    }
    fn set(&mut self, key: &str, to: Value) {
        let at = self.at(key);
        self.jobs[at].as_object_mut().unwrap().extend(to.as_object().unwrap().clone());
    }
    fn done(&mut self, key: &str, conclusion: &str, outputs: Value) -> StepOut {
        assert_eq!(self.jobs[self.at(key)]["state"], "active", "{key} isn't running");
        self.set(key, json!({"state": "done", "conclusion": conclusion, "outputs": outputs}));
        self.step()
    }
}

fn ready(o: &StepOut) -> Vec<&str> {
    o.ready.iter().map(|r| r.key.as_str()).collect()
}
fn ended(o: &StepOut) -> Vec<(&str, &str)> {
    o.end.iter().map(|e| (e.key.as_str(), e.conclusion)).collect()
}

#[test]
fn starts_the_workflows_an_event_starts_and_shows_the_broken_ones() {
    let files = [
        ("a.yml", "name: A\non: push\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("b.yml", "on: pull_request\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("c.yml", "on: push\njobs: {j: {runs-on: ubuntu-latest}}"),
    ];
    let out = start_with(&files, push(), json!({"commit": {"message": "Fix it\n\nbody"}}));
    let seen: Vec<_> = out.runs.iter().map(|r| (r.path.as_str(), r.name.as_str(), r.error.is_some())).collect();
    assert_eq!(seen, [("a.yml", "A", false), ("c.yml", "c.yml", true)]);
    let others: Vec<_> = out.others.iter().map(|o| (o.path.as_str(), o.name.as_str())).collect();
    assert_eq!(others, [("b.yml", "b.yml")]);
    assert_eq!(out.runs[0].title.as_deref(), Some("Fix it"));
    assert_eq!(out.runs[0].github["event"]["head_commit"]["message"], "Fix it\n\nbody");
    assert_eq!(out.runs[0].github["event"]["repository"]["full_name"], "acme/app");
    // Named ones start whatever their `on:`, and no other does.
    let out = start_with(&files, push(), json!({"only": ["b.yml"]}));
    assert_eq!(out.runs.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(), ["b.yml"]);
    // An event Repo judged brings its own payload.
    let mut e = push();
    e["event"] = json!("issues");
    e["payload"] = json!({"action": "opened", "issue": {"number": 3}});
    let out = start_with(&files, e, json!({"only": ["a.yml"]}));
    assert_eq!(out.runs[0].github["event"]["issue"]["number"], 3);
    assert_eq!(out.runs[0].github["event"]["sender"]["login"], "ann");
}

#[test]
fn a_release_starts_the_workflows_whose_types_name_its_action_at_its_tag() {
    let files = [
        ("any.yml", "on: release\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("out.yml", "on:\n  release:\n    types: [released]\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("push.yml", "on: push\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
    ];
    let release = |action: &str| {
        json!({"repo": "acme/app", "event": "release", "sha": "b".repeat(40), "ref": "refs/tags/v1.0.0", "actor": "ann", "action": action,
            "payload": {"action": action, "release": {"tag_name": "v1.0.0", "prerelease": false}}})
    };
    let paths = |o: &StartOut| o.runs.iter().map(|r| r.path.clone()).collect::<Vec<_>>();
    let out = start_with(&files, release("published"), json!({}));
    assert_eq!(paths(&out), ["any.yml"]);
    let r = &out.runs[0];
    assert_eq!(r.github["event_name"], "release");
    assert_eq!(r.github["ref"], "refs/tags/v1.0.0");
    assert_eq!(r.github["ref_name"], "v1.0.0");
    assert_eq!(r.github["ref_type"], "tag");
    assert_eq!(r.github["sha"], "b".repeat(40));
    assert_eq!(r.github["event"]["action"], "published");
    assert_eq!(r.github["event"]["release"]["tag_name"], "v1.0.0");
    assert_eq!(paths(&start_with(&files, release("released"), json!({}))), ["any.yml", "out.yml"]);
    // Without an action, nothing: a release always has one.
    let mut none = release("published");
    none.as_object_mut().unwrap().remove("action");
    assert!(start_with(&files, none, json!({})).runs.is_empty());
}

#[test]
fn pull_request_target_runs_at_the_default_branch_with_a_read_only_token_unless_it_asks() {
    let files = [
        ("target.yml", "on: {pull_request_target: {branches: [main]}}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("writes.yml", "on: pull_request_target\npermissions: {pull-requests: write}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
        ("pull.yml", "on: pull_request\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}"),
    ];
    let event = |base: &str| {
        json!({"repo": "acme/app", "event": "pull_request_target", "sha": "a".repeat(40), "ref": "refs/heads/main", "actor": "ann",
            "pr": {"number": 7, "baseRef": base, "baseSha": "a".repeat(40), "headRef": "fix", "action": "opened", "fork": true}})
    };
    let out = start_with(&files, event("main"), json!({}));
    let paths: Vec<_> = out.runs.iter().map(|r| r.path.clone()).collect();
    assert_eq!(paths, ["target.yml", "writes.yml"]);
    let r = &out.runs[0];
    assert_eq!(r.github["event_name"], "pull_request_target");
    assert_eq!(r.github["ref"], "refs/heads/main");
    assert_eq!(r.github["sha"], "a".repeat(40));
    assert_eq!(r.github["head_ref"], "fix");
    assert_eq!(r.github["base_ref"], "main");
    assert_eq!(r.github["event"]["pull_request"]["head"]["repo"]["fork"], true);
    // No `permissions:`, read-only; what it asks for, it has.
    assert_eq!(json!(r.jobs[0].permissions), json!({"contents": "read", "metadata": "read"}));
    assert_eq!(json!(out.runs[1].jobs[0].permissions), json!({"pull_requests": "write", "metadata": "read"}));
    // Its branches are the pull's base.
    assert_eq!(start_with(&files, event("dev"), json!({})).runs.len(), 1);
}

#[test]
fn asks_for_the_changed_files_only_when_they_decide() {
    let docs = "on: {push: {branches: [main], paths: ['docs/**']}}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}";
    let of = |rest: Value| start_with(&[("a.yml", docs)], push(), rest);
    assert!(of(json!({})).needs_changed);
    assert_eq!(of(json!({"changedRead": true, "changed": ["docs/a.md"]})).runs.len(), 1);
    assert_eq!(of(json!({"changedRead": true, "changed": ["src/a.rs"]})).runs.len(), 0);
    // Not known: it runs, rather than being missed.
    assert_eq!(of(json!({"changedRead": true, "changed": null})).runs.len(), 1);
    // Its branches rule it out already.
    let mut e = push();
    e["ref"] = json!("refs/heads/topic");
    let out = start_with(&[("a.yml", docs)], e, json!({}));
    assert!(!out.needs_changed && out.runs.is_empty());
}

#[test]
fn goes_in_needs_order_and_carries_outputs() {
    let mut r = Run::new(
        "  build: {runs-on: ubuntu-latest, outputs: {v: 1}, steps: [{run: x}]}\n  test: {needs: build, runs-on: ubuntu-latest, steps: [{run: x}]}\n  no: {needs: build, if: \"needs.build.outputs.v == '2'\", runs-on: ubuntu-latest, steps: [{run: x}]}\n  after: {needs: [test, no], runs-on: ubuntu-latest, steps: [{run: x}]}\n  always: {needs: [no], if: always(), runs-on: ubuntu-latest, steps: [{run: x}]}\n",
    );
    assert_eq!(ready(&r.step()), ["build"]);
    // Asked again with nothing new, it says nothing new.
    assert_eq!(r.step(), StepOut::default());
    let o = r.done("build", "success", json!({"v": "1"}));
    assert_eq!(ready(&o), ["test", "always"]);
    assert_eq!(o.ready[0].needs, json!({"build": {"result": "success", "outputs": {"v": "1"}}}));
    // A skipped job skips what needs it, at once or once the rest it needs is done.
    assert_eq!(ended(&o), [("no", "skipped")]);
    assert_eq!(ended(&r.done("test", "success", json!({}))), [("after", "skipped")]);
}

#[test]
fn names_each_job_and_says_what_it_may_do() {
    let r = Run::new(
        "  build:\n    runs-on: ubuntu-latest\n    strategy: {matrix: {os: [linux, mac], v: [1]}}\n    steps: [{run: x}]\n  named: {name: \"Test ${{ matrix.n }}\", runs-on: ubuntu-latest, strategy: {matrix: {n: [1, 2]}}, steps: [{run: x}]}\n  fixed: {name: Lint, runs-on: ubuntu-latest, strategy: {matrix: {n: [1, 2]}}, permissions: {}, steps: [{run: x}]}\n",
    );
    let all = |k: &str| r.jobs.iter().map(|j| j[k].as_str().unwrap()).collect::<Vec<_>>();
    assert_eq!(all("key"), ["build (linux, 1)", "build (mac, 1)", "named (1)", "named (2)", "fixed (1)", "fixed (2)"]);
    assert_eq!(all("name"), ["build (linux, 1)", "build (mac, 1)", "Test 1", "Test 2", "Lint (1)", "Lint (2)"]);
    assert_eq!((&r.jobs[1]["strategy"]["job-index"], &r.jobs[1]["strategy"]["job-total"]), (&json!(1), &json!(2)));
    assert_eq!(r.jobs[4]["permissions"], json!({"metadata": "read"}));
}

#[test]
fn says_the_group_a_job_waits_in() {
    let mut r = Run::new("  a: {runs-on: ubuntu-latest, concurrency: {group: \"deploy-${{ github.ref_name }}\", cancel-in-progress: true}, steps: [{run: x}]}\n");
    assert_eq!(json!(r.step().ready[0].concurrency), json!({"group": "deploy-main", "cancelInProgress": true}));
}

#[test]
fn a_failure_stops_its_matrix_and_what_needs_it() {
    let matrix = "  m:\n    runs-on: ubuntu-latest\n    strategy: {max-parallel: 2, matrix: {n: [1, 2, 3]}}\n    steps: [{run: x}]\n  after: {needs: m, runs-on: ubuntu-latest, steps: [{run: x}]}\n  onfail: {needs: m, if: failure(), runs-on: ubuntu-latest, steps: [{run: x}]}\n";
    let mut r = Run::new(matrix);
    assert_eq!(ready(&r.step()), ["m (1)", "m (2)"]);
    let o = r.done("m (1)", "failure", json!({}));
    assert_eq!(o.cancel, ["m (2)"]);
    assert_eq!(ended(&o), [("m (3)", "cancelled")]);
    let o = r.done("m (2)", "cancelled", json!({}));
    assert_eq!((ready(&o), ended(&o)), (vec!["onfail"], vec![("after", "skipped")]));

    // Not fail-fast: the rest go on, max-parallel at a time.
    let mut r = Run::new(&matrix.replace("{max-parallel: 2", "{fail-fast: false, max-parallel: 2"));
    r.step();
    let o = r.done("m (1)", "failure", json!({}));
    assert_eq!((ready(&o), o.cancel.len()), (vec!["m (3)"], 0));

    // One allowed to fail stops nothing, and counts as success.
    let mut r = Run::new("  m:\n    runs-on: ubuntu-latest\n    continue-on-error: ${{ matrix.n == 1 }}\n    strategy: {matrix: {n: [1, 2]}}\n    steps: [{run: x}]\n  after: {needs: m, runs-on: ubuntu-latest, steps: [{run: x}]}\n");
    assert_eq!(r.step().ready.iter().map(|x| x.continues).collect::<Vec<_>>(), [true, false]);
    assert_eq!(r.done("m (1)", "failure", json!({})), StepOut::default());
    assert_eq!(ready(&r.done("m (2)", "success", json!({}))), ["after"]);
}

#[test]
fn a_matrix_from_an_earlier_jobs_outputs_is_filled_in_when_it_ends() {
    let late = "  list: {runs-on: ubuntu-latest, steps: [{run: x}]}\n  each:\n    needs: list\n    runs-on: ubuntu-latest\n    permissions: {contents: read}\n    strategy: {matrix: {n: \"${{ fromJSON(needs.list.outputs.ns) }}\"}}\n    steps: [{run: x}]\n  after: {needs: each, runs-on: ubuntu-latest, steps: [{run: x}]}\n";
    let mut r = Run::new(late);
    assert_eq!(r.jobs.iter().map(|j| j["late"].as_bool().unwrap()).collect::<Vec<_>>(), [false, true, false]);
    assert_eq!(ready(&r.step()), ["list"]);
    let o = r.done("list", "success", json!({"ns": "[\"a\",\"b\"]"}));
    assert_eq!(o.expand[0].key, "each");
    assert_eq!(ready(&o), ["each (a)", "each (b)"]);
    assert_eq!(json!(o.expand[0].jobs[0].permissions), json!({"contents": "read", "metadata": "read"}));
    r.done("each (a)", "success", json!({}));
    assert_eq!(ready(&r.done("each (b)", "success", json!({}))), ["after"]);

    // Skipped before its matrix is looked at, and failed with a reason when the matrix is wrong.
    let mut r = Run::new(late);
    r.step();
    assert_eq!(ended(&r.done("list", "failure", json!({}))), [("each", "skipped"), ("after", "skipped")]);
    let mut r = Run::new(late);
    r.step();
    let o = r.done("list", "success", json!({"ns": "oops"}));
    assert_eq!(ended(&o), [("each", "failure"), ("after", "skipped")]);
    assert!(o.end[0].error.as_ref().unwrap().contains("jobs.each"), "{:?}", o.end[0].error);
    // More jobs than a run may have.
    let mut r = Run::new(late);
    r.step();
    let many: Vec<u32> = (0..255).collect();
    let o = r.done("list", "success", json!({"ns": json!(many).to_string()}));
    assert!(o.end[0].error.as_ref().unwrap().contains("at most 256"), "{:?}", o.end[0].error);
}

#[test]
fn a_cancelled_run_starts_nothing_more() {
    let mut r = Run::new("  a: {runs-on: ubuntu-latest, steps: [{run: x}]}\n  b: {needs: a, if: always(), runs-on: ubuntu-latest, steps: [{run: x}]}\n");
    r.step();
    r.cancelled = true;
    assert_eq!(ended(&r.step()), [("b", "cancelled")]);
}

#[test]
fn a_job_that_cannot_run_ends_failed_and_its_matrix_with_it() {
    let mut r = Run::new("  a: {if: \"fromJSON('x')\", runs-on: ubuntu-latest, steps: [{run: x}]}\n  s: {uses: ./.github/workflows/other.yml}\n  m:\n    runs-on: ubuntu-latest\n    concurrency: \"${{ matrix.n == 2 && fromJSON('x') || 'g' }}\"\n    strategy: {matrix: {n: [1, 2]}}\n    steps: [{run: x}]\n");
    let o = r.step();
    assert_eq!(ready(&o), Vec::<&str>::new());
    assert_eq!(ended(&o), [("a", "failure"), ("s", "failure"), ("m (2)", "failure"), ("m (1)", "cancelled")]);
    assert!(o.end[1].error.as_ref().unwrap().contains("uses"), "{:?}", o.end[1].error);
}

#[test]
fn names_the_secrets_a_job_reads() {
    let of = |job: &str, top: &str| {
        let source = format!("on: push\n{top}jobs:\n{job}");
        let out = start_with(&[(PATH, &source)], push(), json!({}));
        let r = &out.runs[0];
        assert_eq!(r.error, None);
        let i = json!({"path": PATH, "source": source, "github": r.github, "vars": {"REGION": "eu"}, "jobs": r.jobs});
        let o = plan::step(&serde_json::from_value::<StepIn>(i).unwrap()).unwrap();
        let names = |r: &plan::Ready| r.secrets.iter().filter(|s| !s.starts_with("ACTIONS_")).cloned().collect::<Vec<_>>().join(" ");
        o.ready.iter().map(|r| (names(r), r.all_secrets)).collect::<Vec<_>>()
    };
    let one = |step: &str| of(&format!("  j: {{runs-on: ubuntu-latest, steps: [{step}]}}\n"), "").remove(0);
    let s = |names: &str, all: bool| (names.to_string(), all);

    assert_eq!(one("{run: echo hi}"), s("", false));
    assert_eq!(one("{run: 'echo ${{ secrets.npm_token }} ${{ secrets.GITHUB_TOKEN }}'}"), s("NPM_TOKEN", false));
    assert_eq!(one("{run: x, env: {A: \"${{ secrets['B'] || secrets.C }}\"}}"), s("B C", false));
    assert_eq!(one("{uses: a/b@v1, with: {t: \"${{ format('{0}', secrets.T) }}\"}, if: \"secrets.COND != ''\"}"), s("COND T", false));
    assert_eq!(one("{run: \"${{ secrets[format('{0}_KEY', vars.REGION)] }}\"}"), s("EU_KEY", false));
    // What names none gives them all, and says so.
    assert_eq!(one("{run: \"${{ toJSON(secrets) }}\"}"), s("", true));
    assert_eq!(one("{run: \"${{ join(secrets.*, ',') }}\"}"), s("", true));
    assert_eq!(one("{run: \"${{ secrets[env.WHICH] }}\"}"), s("", true));
    assert_eq!(one("{run: \"${{ secrets[secrets.WHICH] }}\"}"), s("WHICH", true));
    // What its containers sign in and start with.
    let c = "  j:\n    runs-on: ubuntu-latest\n    container: {image: a/b, credentials: {username: u, password: '${{ secrets.HUB }}'}}\n    services: {db: {image: pg, env: {P: '${{ secrets.DB }}'}}}\n    steps: [{run: x}]\n";
    assert_eq!(of(c, ""), [s("DB HUB", false)]);
    // Another job's aren't this one's; the workflow's own env is every job's.
    let two = "  a: {runs-on: ubuntu-latest, steps: [{run: \"${{ secrets.A }}\"}]}\n  b: {runs-on: ubuntu-latest, steps: [{run: \"${{ secrets.B }}\"}]}\n";
    assert_eq!(of(two, ""), [s("A", false), s("B", false)]);
    assert_eq!(of(two, "env: {E: \"${{ secrets.E }}\"}\n"), [s("A E", false), s("B E", false)]);
    // A matrix's value is known by the time each starts.
    let m = "  m:\n    runs-on: ubuntu-latest\n    strategy: {matrix: {k: [ONE, TWO]}}\n    steps: [{run: \"${{ secrets[matrix.k] }}\"}]\n";
    assert_eq!(of(m, ""), [s("ONE", false), s("TWO", false)]);
}

#[test]
fn a_run_past_the_most_jobs_says_so() {
    let n: Vec<u32> = (0..200).collect();
    let j = |id: &str| format!("  {id}: {{runs-on: ubuntu-latest, strategy: {{matrix: {{n: {}}}}}, steps: [{{run: x}}]}}\n", json!(n));
    let out = start_with(&[(PATH, &format!("on: push\njobs:\n{}{}", j("a"), j("b")))], push(), json!({}));
    assert!(out.runs[0].error.as_ref().unwrap().contains("at most 256"));
}

#[test]
fn a_run_without_its_id_yet_says_where_it_goes() {
    let file = "on: push\nconcurrency: \"${{ github.head_ref || github.run_id }}\"\njobs:\n  j:\n    name: \"${{ toJSON(github.run_number) }} at ${{ github.server_url }}\"\n    runs-on: ubuntu-latest\n    strategy: {matrix: {id: [\"${{ github.run_id }}\"], again: [\"${{ github.run_attempt > 1 }}\"]}}\n    steps: [{run: x}]\n";
    let mut e = push();
    e["serverUrl"] = json!("https://git.example");
    e["runAttempt"] = json!(2);
    let out = start_with(&[(PATH, file)], e, json!({}));
    // As Repo does: in the answer's text, once the run has them.
    let r: Value = serde_json::from_str(&json!(out.runs[0]).to_string().replace(plan::RUN_ID, "71").replace(plan::RUN_NUMBER, "8")).unwrap();
    assert_eq!(r["concurrency"]["group"], "71");
    assert_eq!((&r["jobs"][0]["name"], &r["jobs"][0]["key"]), (&json!("\"8\" at https://git.example"), &json!("j (71, true)")));
    assert_eq!((&r["github"]["run_id"], &r["github"]["run_number"], &r["github"]["run_attempt"]), (&json!("71"), &json!("8"), &json!("2")));
    assert_eq!(r["github"]["api_url"], "https://git.example/api/v3");
}

#[test]
fn says_where_the_repository_is_and_its_default_branch() {
    let file = "on: push\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}\n";
    let mut e = push();
    e["serverUrl"] = json!("https://githost.example");
    e["defaultBranch"] = json!("trunk");
    let r = start_with(&[(PATH, file)], e, json!({})).runs.remove(0);
    let repo = &r.github["event"]["repository"];
    assert_eq!(repo["default_branch"], "trunk");
    assert_eq!(repo["html_url"], "https://githost.example/acme/app");
    assert_eq!(repo["clone_url"], "https://githost.example/acme/app.git");
    // Without them, it says only what it knows.
    let r = start_with(&[(PATH, file)], push(), json!({})).runs.remove(0);
    assert!(r.github["event"]["repository"].get("default_branch").is_none());
}

#[test]
fn a_run_is_titled_by_its_run_name() {
    let file = "run-name: ${{ inputs.title || github.event.head_commit.message }}\non:\n  push:\n  workflow_dispatch:\n    inputs:\n      title: {}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}\n";
    let commit = json!({"commit": {"message": "Fix it\n\nbody"}});
    let mut e = push();
    e["event"] = json!("workflow_dispatch");
    e["inputs"] = json!({"title": "ann: tries a thing"});
    assert_eq!(start_with(&[(PATH, file)], e, commit.clone()).runs[0].title.as_deref(), Some("ann: tries a thing"));
    // A push has no inputs, so it takes the commit's message.
    let pushed = start_with(&[(PATH, file)], push(), commit.clone());
    assert_eq!(pushed.runs[0].title.as_deref(), Some("Fix it\n\nbody"));
    // Empty, or failing, it leaves the usual title: the commit's subject.
    for name in ["${{ inputs.nothing }}", "${{ fromJSON('nope') }}"] {
        let file = format!("run-name: {name}\non: push\njobs: {{j: {{runs-on: ubuntu-latest, steps: [{{run: x}}]}}}}\n");
        assert_eq!(start_with(&[(PATH, &file)], push(), commit.clone()).runs[0].title.as_deref(), Some("Fix it"), "{name}");
    }
}

#[test]
fn types_a_dispatchs_inputs() {
    let file = "on:\n  workflow_dispatch:\n    inputs:\n      a: {required: true}\n      b: {type: boolean, default: true}\n      c: {type: choice, options: [x, y], default: x}\n      n: {type: number}\njobs: {j: {runs-on: ubuntu-latest, steps: [{run: x}]}}\n";
    let of = |inputs: Value| {
        let mut e = push();
        e["event"] = json!("workflow_dispatch");
        e["inputs"] = inputs;
        start_with(&[(PATH, file)], e, json!({})).runs.remove(0)
    };
    let r = of(json!({"a": "hi", "n": "4"}));
    assert_eq!(r.inputs, json!({"a": "hi", "b": true, "c": "x", "n": 4}));
    assert_eq!(r.github["event"]["inputs"]["b"], "true");
    for (inputs, why) in [(json!({}), "'a' is required"), (json!({"a": "1", "c": "z"}), "one of"), (json!({"a": "1", "zz": 1}), "Unexpected input")] {
        let r = of(inputs);
        assert!(r.error.as_ref().unwrap().contains(why), "{:?}", r.error);
    }
}

#[test]
fn a_job_githost_has_no_machine_for_ends_without_running() {
    let matrix = |more: &str| format!("  t:\n    strategy:\n{more}      matrix: {{os: [macos-latest, ubuntu-latest]}}\n    runs-on: ${{{{ matrix.os }}}}\n    steps: [{{run: x}}]\n  after: {{needs: t, runs-on: ubuntu-latest, steps: [{{run: x}}]}}\n");
    let mut r = Run::new(&matrix(""));
    let o = r.step();
    assert_eq!(ready(&o), ["t (ubuntu-latest)"], "the other combination still runs");
    assert_eq!(ended(&o), [("t (macos-latest)", "failure")]);
    assert!(o.end[0].error.as_ref().unwrap().starts_with("jobs.t.runs-on: macos-latest asks for macOS"), "{o:?}");
    assert!(o.cancel.is_empty());
    let o = r.done("t (ubuntu-latest)", "success", json!({}));
    assert_eq!(ended(&o), [("after", "skipped")], "the run doesn't pass without it");

    let o = Run::new(&matrix("      fail-fast: true\n")).step();
    assert_eq!(ready(&o), Vec::<&str>::new());
    assert_eq!(ended(&o), [("t (macos-latest)", "failure"), ("t (ubuntu-latest)", "cancelled"), ("after", "skipped")]);

    // What it asks for may come from an earlier job.
    let mut r = Run::new("  a: {runs-on: ubuntu-latest, outputs: {os: x}, steps: [{run: x}]}\n  b: {needs: a, runs-on: '${{ needs.a.outputs.os }}', steps: [{run: x}]}\n");
    r.step();
    let o = r.done("a", "success", json!({"os": "windows-2025"}));
    assert!(o.end[0].error.as_ref().unwrap().contains("Windows"), "{o:?}");
}
