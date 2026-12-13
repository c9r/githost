---
title: CI
description: Run GitHub Actions workflows on GitHost's own runner, read the results, require checks, and report your own.
order: 5
---

# CI

GitHost runs the workflows in `.github/workflows/`, written in GitHub Actions syntax, on its own
runner, on pushes, pull requests, the merge queue and on request. Every job is a check run, so a
pull request shows what passed, and a branch can require it. GitHost keeps apart the checks it ran
itself from the ones someone reported.

## Add a workflow

Commit a file such as `.github/workflows/ci.yml`:

```yaml
name: ci
on:
  push:
    branches: [main]
  pull_request:
  merge_group:            # if main uses the merge queue
  workflow_dispatch:
jobs:
  test:
    runs-on: ubuntu-latest   # recorded; every job runs on GitHost's runner
    steps:
      - uses: actions/checkout@v4
      - run: ./scripts/test.sh
```

GitHost supports a subset of Actions: `run` steps, matrices, `needs`, `if`, concurrency, artifacts,
caches, secrets and variables, and the built-in `actions/checkout`, `upload-artifact`,
`download-artifact` and `cache`. Other `uses:` actions, containers and services are refused, with a
message saying what to do instead. A file that doesn't parse still makes a run: one failed job
whose log lists every error with its line. [The workflow reference](../CI.md) says exactly
what's supported.

Two differences matter most. A pull request's run tests **its head commit as pushed**, not a merge
with the base, so rebase onto the base and push if the base has moved. And a workflow whose checks
are required on a branch with a merge queue needs `merge_group` in its `on:`, or the queue waits for
checks that never come.

## Read the results

The repository's **Actions** tab lists runs. A run's page shows its jobs; a job's page, its steps
and log, live while it runs. **Re-run failed jobs** keeps the passing jobs' results.

![A failed run](../shots/run-failed.webp)

A pull request shows its checks in the merge panel, and a failed run notifies whoever started it
and the pull request's author.

From the API, GitHub's paths work under `/api/v3/repos/<owner>/<repo>/`, as do `gh run` and
Octokit:

```sh
A="$GITHOST/api/v3/repos/acme/notes"; H="Authorization: Bearer $TOKEN"
curl -sH "$H" -X POST "$A/actions/workflows/ci.yml/dispatches" -d '{"ref": "main"}'     # run it
curl -sH "$H" "$A/commits/main/check-runs" | jq '.check_runs[] | {name, status, conclusion}'
curl -sH "$H" "$A/actions/jobs/<job>/logs"                     # a finished job's whole log
curl -sH "$H" "$A/actions/jobs/<job>/logs/live?after=0" | jq -r .text   # while it runs; then after=.next
curl -sH "$H" -X POST "$A/actions/runs/<run>/rerun-failed-jobs"
```

Read only the failed job's log, not the whole run's.

## Require a check

On the branch's rule under **Settings › Branches**, add a required check by its name. A workflow
job's name starts as **githost runs it**: only GitHost's own run of that job counts, and a check run
or status anyone posts with the same name doesn't. That's what lets a person trust a green check
without asking who said so. Any other name is a **reported** check: shown with who reported it,
and satisfied by whoever posts it.

## Report your own check

An agent can post its own verdict, as a check run (`POST …/check-runs` with `name` and `head_sha`,
then `PATCH` with a `conclusion` and an `output` summary) or as a commit status
(`POST …/statuses/<sha>` with `state` and `context`). It shows on the pull request as reported by
that agent. Branch protection can require it by name, unless the name is one GitHost runs itself.

## Secrets and forks

Set secrets under GitHub's API (`gh secret set` works) or with
`PUT …/actions/secrets/<NAME>` `{"value": "…"}`. Nobody can read a value back, and logs mask it.

A pull request from a fork runs code its author controls, so its runs get no secrets and a
read-only token, and when its author can't write to the repository, the runs wait until someone
who can chooses **Approve and run**.

## Related

- [The workflow reference](../CI.md): every supported key, trigger and difference from
  GitHub.
- [Pull requests and review](pull-requests.md): required checks and the merge queue.
- [Actions, checks and statuses in the API](../API.md#actions-checks-and-statuses-ci)
