use super::*;
use serde_json::json;

fn ok(src: &str) -> Workflow {
    parse(".github/workflows/ci.yml", src).unwrap_or_else(|e| panic!("{e}"))
}

fn errs(src: &str) -> String {
    parse(".github/workflows/ci.yml", src).map(|_| ()).unwrap_err().to_string()
}

#[test]
fn full_workflow() {
    let w = ok(r#"
name: CI
on:
  push:
    branches: [main, 'releases/**']
    paths-ignore: ['docs/**']
  pull_request:
    types: [opened, synchronize]
    branches: main
  workflow_dispatch:
    inputs:
      level:
        description: Log level
        required: true
        default: warning
        type: choice
        options: [info, warning]
      dry:
        type: boolean
  schedule:
    - cron: '0 0 * * *'
env:
  GLOBAL: g
  NUM: 3
defaults:
  run:
    shell: bash
    working-directory: src
jobs:
  build:
    name: Build ${{ matrix.os }}
    runs-on: ubuntu-latest
    timeout-minutes: 10
    strategy:
      fail-fast: false
      max-parallel: 2
      matrix:
        os: [a, b]
        include:
          - os: c
    outputs:
      v: ${{ steps.s1.outputs.v }}
    env:
      JOB: j
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - id: s1
        name: Step one
        run: |
          echo "v=1" >> "$GITHUB_OUTPUT"
        env:
          STEP: s
        if: ${{ github.event_name == 'push' }}
        continue-on-error: true
        timeout-minutes: 1
        shell: sh
        working-directory: other
  test:
    needs: build
    if: always()
    runs-on: [self-hosted, linux]
    permissions:
      contents: read
    steps:
      - run: echo ${{ needs.build.outputs.v }}
"#);
    assert_eq!(w.name.as_deref(), Some("CI"));
    let push = w.on.push.as_ref().unwrap();
    assert_eq!(push.branches.as_ref().unwrap(), &vec!["main".to_string(), "releases/**".to_string()]);
    assert_eq!(push.paths_ignore.as_ref().unwrap(), &vec!["docs/**".to_string()]);
    let pr = w.on.pull_request.as_ref().unwrap();
    assert_eq!(pr.types.as_ref().unwrap().len(), 2);
    assert_eq!(pr.refs.branches.as_ref().unwrap(), &vec!["main".to_string()]);
    let d = w.on.workflow_dispatch.as_ref().unwrap();
    assert_eq!(d.inputs.len(), 2);
    assert_eq!(d.inputs[0].kind, "choice");
    assert!(d.inputs[0].required);
    assert_eq!(d.inputs[0].default, Some(json!("warning")));
    assert_eq!(d.inputs[1].kind, "boolean");
    assert_eq!(w.on.ignored, vec!["schedule".to_string()]);
    assert_eq!(w.env.get("NUM"), Some(&json!("3")));
    assert_eq!(w.defaults.shell.as_deref(), Some("bash"));
    assert_eq!(w.defaults.working_directory.as_deref(), Some("src"));
    assert_eq!(w.jobs.len(), 2);
    let b = &w.jobs[0];
    assert_eq!(b.id, "build");
    assert_eq!(b.name.as_deref(), Some("Build ${{ matrix.os }}"));
    assert_eq!(b.timeout_minutes, Some(json!(10)));
    let st = b.strategy.as_ref().unwrap();
    assert_eq!(st.fail_fast, Some(json!(false)));
    assert_eq!(st.max_parallel, Some(json!(2)));
    assert_eq!(st.matrix["os"], json!(["a", "b"]));
    assert_eq!(b.outputs, vec![("v".to_string(), "${{ steps.s1.outputs.v }}".to_string())]);
    assert_eq!(b.steps.len(), 2);
    match &b.steps[0].kind {
        StepKind::Uses { action, with } => {
            assert!(is_checkout(action));
            assert_eq!(with["fetch-depth"], json!(0));
        }
        _ => panic!(),
    }
    let s1 = &b.steps[1];
    assert_eq!(s1.id.as_deref(), Some("s1"));
    assert_eq!(s1.continue_on_error, Some(json!(true)));
    assert_eq!(s1.timeout_minutes, Some(json!(1)));
    assert_eq!(s1.cond.as_deref(), Some("${{ github.event_name == 'push' }}"));
    match &s1.kind {
        StepKind::Run { script, shell, working_directory } => {
            assert!(script.contains("GITHUB_OUTPUT"));
            assert_eq!(shell.as_deref(), Some("sh"));
            assert_eq!(working_directory.as_deref(), Some("other"));
        }
        _ => panic!(),
    }
    let t = &w.jobs[1];
    assert_eq!(t.needs, vec!["build".to_string()]);
    assert_eq!(t.cond.as_deref(), Some("always()"));
    assert_eq!(t.runs_on, json!(["self-hosted", "linux"]));
    assert!(t.ignored.is_empty());
    assert_eq!(job_permissions(&w, t), [("contents", "read"), ("metadata", "read")].map(|(k, v)| (k.to_string(), v.to_string())).into());
    assert_eq!(t.steps[0].default_name(), "Run echo ${{ needs.build.outputs.v }}");
}

#[test]
fn on_forms() {
    let w = ok("on: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert!(w.on.push.is_some() && w.on.pull_request.is_none());
    let w = ok("on: [push, pull_request]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert!(w.on.push.is_some() && w.on.pull_request.is_some());
    let w = ok("on:\n  push:\n  workflow_dispatch:\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert!(w.on.push.is_some() && w.on.workflow_dispatch.is_some());
    // A YAML 1.1 reader's `true:` key (from a quoted-less `on` in another tool) reads as on.
    let w = ok("true: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert!(w.on.push.is_some());
    let w = ok("'on': {push: {tags: ['v*']}}\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert_eq!(w.on.push.unwrap().tags.unwrap(), vec!["v*".to_string()]);
}

#[test]
fn errors_name_file_and_line() {
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    stepz: []\n");
    assert!(e.contains(".github/workflows/ci.yml:5: unknown key jobs.a.stepz"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo ${{ github.ref \n");
    assert!(e.contains(":6:") && e.contains("closing"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: x\n        uses: y\n");
    assert!(e.contains(":6:") && e.contains("both run and uses"), "{e}");
    let e = errs("on: pushh\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":1: unknown event \"pushh\""), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    steps: [{run: x}]\n");
    assert!(e.contains(":3:") && e.contains("runs-on"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    needs: b\n    steps: [{run: x}]\n");
    assert!(e.contains("needs \"b\""), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    needs: b\n    steps: [{run: x}]\n  b:\n    runs-on: x\n    needs: a\n    steps: [{run: x}]\n");
    assert!(e.contains("cycle: a -> b -> a"), "{e}");
    let e = errs("on:\n  push:\n    branches: [a]\n    branches-ignore: [b]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("not both"), "{e}");
    let e = errs("jobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("no on:"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    if: github.ref ==\n    steps: [{run: x}]\n");
    assert!(e.contains(":5:") && e.contains("invalid expression"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - id: s\n        run: x\n      - id: s\n        run: y\n");
    assert!(e.contains("used twice"), "{e}");
    let e = errs("on: push\njobs:\n  a b:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("job id"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n  a:\n    runs-on: y\n");
    assert!(e.contains("invalid YAML") && e.contains("duplicate"), "{e}");
    let e = errs("on: push\njobs: {}\n");
    assert!(e.contains("empty"), "{e}");
    let e = errs("on:\n  push:\n    branches: ['?bad']\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":3:") && e.contains("must follow a character"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    strategy:\n      matrix:\n        os: linux\n    steps: [{run: x}]\n");
    assert!(e.contains(":7:") && e.contains("must be a list"), "{e}");
}

#[test]
fn unsupported_and_ignored() {
    let w = ok("on: push\njobs:\n  a:\n    runs-on: x\n    container: node:20\n    services:\n      db: {image: 'postgres:${{ matrix.v }}', ports: [5432]}\n    steps: [{run: x}]\n  b:\n    uses: ./.github/workflows/other.yml\n");
    assert_eq!(w.jobs[0].unsupported, None);
    assert_eq!(w.jobs[0].container, Some(json!("node:20")));
    assert_eq!(w.jobs[0].services, [("db".to_string(), json!({"image": "postgres:${{ matrix.v }}", "ports": [5432]}))]);
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    services: {db: {ports: 5432, img: x}}\n    steps: [{run: x}]\n");
    assert!(e.contains("ports must be a list") && e.contains("unknown key jobs.a.services.db.img") && e.contains("needs an image"), "{e}");
    assert!(w.jobs[1].unsupported.as_ref().unwrap().contains("reusable"));
    let w = ok("on: push\npermissions: read-all\nconcurrency: x\njobs:\n  a:\n    runs-on: x\n    environment: prod\n    concurrency: y\n    steps: [{uses: actions/setup-node@v4}]\n");
    assert_eq!(w.jobs[0].ignored, vec!["environment".to_string()]);
    assert_eq!(w.concurrency, Some(Concurrency { group: "x".into(), cancel_in_progress: None }));
    assert_eq!(w.jobs[0].concurrency, Some(Concurrency { group: "y".into(), cancel_in_progress: None }));
    assert!(matches!(&w.jobs[0].steps[0].kind, StepKind::Uses { action, .. } if !is_checkout(action)));
    assert!(is_checkout("actions/checkout@v4") && is_checkout("actions/checkout@main") && is_checkout("Actions/Checkout"));
}

#[test]
fn concurrency_forms_and_evaluation() {
    let w = ok("on: push\nconcurrency:\n  group: ci-${{ github.ref }}\n  cancel-in-progress: true\njobs:\n  a:\n    runs-on: x\n    strategy:\n      matrix:\n        n: [1]\n    concurrency:\n      group: deploy-${{ matrix.n }}\n      cancel-in-progress: ${{ matrix.n == 1 }}\n    steps: [{run: x}]\n");
    let c = w.concurrency.clone().unwrap();
    assert_eq!(c.cancel_in_progress, Some(json!(true)));
    let mut s = expr::Scope::default();
    s.set("github", json!({"ref": "refs/heads/main"}));
    assert_eq!(c.eval(&s).unwrap(), Some(("ci-refs/heads/main".to_string(), true)));
    s.set("matrix", json!({"n": 1}));
    assert_eq!(w.jobs[0].concurrency.as_ref().unwrap().eval(&s).unwrap(), Some(("deploy-1".to_string(), true)));
    s.set("matrix", json!({"n": 2}));
    assert_eq!(w.jobs[0].concurrency.as_ref().unwrap().eval(&s).unwrap(), Some(("deploy-2".to_string(), false)));
    // An empty group means no concurrency; a bad one is an error.
    let empty = Concurrency { group: "  ${{ '' }} ".into(), cancel_in_progress: None };
    assert_eq!(empty.eval(&s).unwrap(), None);
    let long = Concurrency { group: "x".repeat(401), cancel_in_progress: None };
    assert!(long.eval(&s).unwrap_err().contains("400"));
    // Errors: no group, unknown keys, a list, a bad template.
    let e = errs("on: push\nconcurrency:\n  cancel-in-progress: true\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":3:") && e.contains("needs a group"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    concurrency:\n      group: g\n      queue: max\n    steps: [{run: x}]\n");
    assert!(e.contains(":7:") && e.contains("jobs.a.concurrency.queue"), "{e}");
    let e = errs("on: push\nconcurrency: [a]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":2:") && e.contains("group name or a mapping"), "{e}");
    let e = errs("on: push\nconcurrency: ${{ github.ref\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":2:"), "{e}");
}

#[test]
fn matrix_from_expression_and_env_expression() {
    let w = ok("on: push\njobs:\n  a:\n    runs-on: x\n    strategy:\n      matrix: ${{ fromJSON('{\"a\":[1]}') }}\n    env: ${{ fromJSON('{}') }}\n    steps: [{run: x}]\n");
    assert_eq!(w.jobs[0].strategy.as_ref().unwrap().matrix, json!("${{ fromJSON('{\"a\":[1]}') }}"));
}

#[test]
fn permissions_forms_and_defaults() {
    let perms = |pairs: &[(&str, &str)]| -> Permissions { pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect() };
    // None anywhere: GitHub's restricted default.
    let w = ok("on: push\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert_eq!(job_permissions(&w, &w.jobs[0]), perms(&[("contents", "read"), ("metadata", "read")]));
    // Workflow level applies to jobs without their own; a job's replaces it entirely.
    let w = ok("on: push\npermissions:\n  contents: write\n  statuses: write\n  checks: read\n  pull-requests: read\n  packages: write\n  id-token: write\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n  b:\n    runs-on: x\n    permissions: {}\n    steps: [{run: x}]\n");
    assert_eq!(job_permissions(&w, &w.jobs[0]), perms(&[("checks", "write"), ("contents", "write"), ("metadata", "read"), ("pull_requests", "read")]));
    assert_eq!(job_permissions(&w, &w.jobs[1]), perms(&[("metadata", "read")]));
    // write-all / read-all: githost's scopes only (no secrets, hooks or administration exist here).
    let w = ok("on: push\npermissions: write-all\njobs:\n  a:\n    runs-on: x\n    permissions: read-all\n    steps: [{run: x}]\n  b:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert_eq!(job_permissions(&w, &w.jobs[0]), perms(&[("actions", "read"), ("checks", "read"), ("contents", "read"), ("deployments", "read"), ("issues", "read"), ("metadata", "read"), ("pull_requests", "read")]));
    assert_eq!(job_permissions(&w, &w.jobs[1]), perms(&[("actions", "write"), ("checks", "write"), ("contents", "write"), ("deployments", "write"), ("issues", "write"), ("metadata", "write"), ("pull_requests", "write")]));
    // none drops a scope.
    let w = ok("on: push\npermissions:\n  contents: none\n  issues: write\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert_eq!(job_permissions(&w, &w.jobs[0]), perms(&[("issues", "write"), ("metadata", "read")]));
    // Errors, with lines.
    let e = errs("on: push\npermissions:\n  contnets: read\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":3:") && e.contains("unknown permission permissions.contnets"), "{e}");
    let e = errs("on: push\njobs:\n  a:\n    runs-on: x\n    permissions:\n      contents: admin\n    steps: [{run: x}]\n");
    assert!(e.contains(":6:") && e.contains("read, write or none"), "{e}");
    let e = errs("on: push\npermissions: all\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains(":2:") && e.contains("read-all, write-all"), "{e}");
}

#[test]
fn release_trigger() {
    assert_eq!(ok("on: release\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n").on.release, Some(None));
    let w = ok("on:\n  release:\n    types: [published, released]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    assert_eq!(w.on.release, Some(Some(vec!["published".to_string(), "released".to_string()])));
    assert!(w.on.ignored.is_empty());
    let e = errs("on:\n  release:\n    types: [shipped]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("isn't a release type"), "{e}");
    assert_eq!(ok("on:\n  release:\n    types:\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n").on.release, Some(None));
    let e = errs("on:\n  release:\n    types: []\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("on.release.types: empty"), "{e}");
    let e = errs("on:\n  release:\n    tags: [v*]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("unknown key on.release.tags"), "{e}");
}

#[test]
fn pull_request_target_trigger() {
    let w = ok("on:\n  pull_request_target:\n    types: [labeled]\n    branches: [main]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    let f = w.on.pull_request_target.unwrap();
    assert_eq!(f.types.unwrap(), vec!["labeled".to_string()]);
    assert_eq!(f.refs.branches.unwrap(), vec!["main".to_string()]);
    assert!(w.on.pull_request.is_none() && w.on.ignored.is_empty());
    let e = errs("on:\n  pull_request_target:\n    tags: [v*]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("unknown key on.pull_request_target.tags"), "{e}");
}

#[test]
fn merge_group_trigger() {
    let w = ok("on:\n  merge_group:\n    types: [checks_requested]\n    branches: [main]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n");
    let m = w.on.merge_group.unwrap();
    assert_eq!(m.types.unwrap(), vec!["checks_requested".to_string()]);
    assert_eq!(m.refs.branches.unwrap(), vec!["main".to_string()]);
    assert!(ok("on: [pull_request, merge_group]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: 'true'}]\n").on.merge_group.is_some());
    let e = errs("on:\n  merge_group:\n    types: [destroyed]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("only checks_requested"), "{e}");
    let e = errs("on:\n  merge_group:\n    paths: [src/**]\njobs:\n  a:\n    runs-on: x\n    steps: [{run: x}]\n");
    assert!(e.contains("unknown key on.merge_group.paths"), "{e}");
}
