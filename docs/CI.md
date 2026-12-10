# CI on githost

Workflows are `.github/workflows/*.yml` in GitHub Actions syntax. A run's jobs execute in
the runner (`crates/runner`): a Container per dispatch in production, a native process
locally. The gateway (`apps/gateway/src/ci/`) keeps the state and serves GitHub's REST
shapes (API reference: [API.md](API.md#actions-checks-and-statuses-ci); for agents:
[AGENTS.md](AGENTS.md)).

## What starts a run

| Event | When | `sha` / `ref` the run sees |
|---|---|---|
| `push` | a branch or tag is created or moved (not deleted; not `refs/reviews/*`, `refs/for/*`) | the new tip / that ref |
| `pull_request` | the PR is `opened`, `synchronize`d (new head) or `reopened` | the PR's **head commit** / `refs/pull/<n>/head` |
| `workflow_dispatch` | `POST …/actions/workflows/<file>/dispatches` | the tip of the `ref` asked for |

The runner reads every workflow file at that commit and runs the ones whose `on:` filters
match (branches, tags, paths, PR `types`).

**Pull requests differ from GitHub here.** GitHub runs `pull_request` workflows on a test-merge
commit of the head into the base (`refs/pull/<n>/merge`, `GITHUB_SHA` = that merge). githost
runs them on the **head commit itself** (`GITHUB_SHA` = head sha, `GITHUB_REF` =
`refs/pull/<n>/head`), with the base's name and sha in the event (`github.base_ref`,
`github.event.pull_request.base.sha`). So a green PR run says the branch passes as pushed, not
merged into the current base. If the base has moved, rebase or merge it in and push to re-run.
The checks are posted on the head sha, which is what the PR and branch protection read.

Each event dispatches once, even when the event queue delivers it twice.

## Runs, jobs and checks

- A **workflow run** is a check suite. Each **job** is a check run with the same id and the job's
  name, so `GET …/commits/<sha>/check-runs` shows CI jobs and agents' own check runs together.
  Branch protection requires check names or status contexts.
- **Re-run** makes a new attempt. Re-running failed jobs runs them and the jobs that need them;
  the rest keep their results and logs. **Cancel** tells the runner at once, and again in reply to its
  next report.
- A run whose runner stops reporting for 10 minutes is ended: its unfinished jobs fail with
  "Runner stopped reporting", or end `cancelled` if a cancel was pending.

## Logs

The runner masks every secret value (and `::add-mask::` values) before log bytes leave it.
While a job runs, its log arrives in parts: read them with `…/actions/jobs/<id>/logs/live?after=`.
Once the job is done, `…/actions/jobs/<id>/logs` is the whole log, up to 64 MiB, with a line saying
so if the runner cut it. `…/actions/runs/<id>/logs` is a ZIP of a run's job logs, for runs of up
to 8 jobs.

## Secrets

Write-only, per repository: GitHub's sealed-box protocol (`actions/secrets/public-key`, then
`encrypted_value`), or a plain `value` over HTTPS. Values go only to the runner for the run.

## Limits

At most 256 jobs a run, 1000 steps a job, 100 secrets (48 KiB each) a repository, and 1000
statuses and 1000 check runs a commit. Lists page at 100. Every request does a fixed amount of
work, whatever the history.
