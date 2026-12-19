---
title: Actions
description: Run GitHub Actions workflows on githost's own runner, read the results, require checks, and report your own.
order: 50
---

# Actions

githost runs the workflows in `.github/workflows/`, written in GitHub Actions syntax, on its own
runner, on pushes, pull requests, the merge queue and on request. Every job is a check run, so a
pull request shows what passed, and a branch can require it. githost keeps apart the checks it ran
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
    runs-on: ubuntu-latest   # githost's runner is x86 Linux; anything else is refused
    steps:
      - uses: actions/checkout@v4
      - run: ./scripts/test.sh
```

A workflow you have on GitHub usually runs here as it is: `run` steps, matrices, `needs`, `if`,
concurrency, artifacts, caches, secrets and variables, and published actions such as
`actions/setup-node`, `sudo`, and Docker (`container:`, `services:` and actions that are images).
Reusable workflows aren't built yet. A file that doesn't parse
still makes a run: one failed job whose log lists every error with its line.
[The workflow reference](#workflow-files-the-supported-subset) says exactly what's supported.

Two differences matter most. A pull request's run tests **its head commit as pushed**, not a merge
with the base, so rebase onto the base and push if the base has moved. And a workflow whose checks
are required on a branch with a merge queue needs `merge_group` in its `on:`, or the queue waits for
checks that never come.

## Read the results

The repository's **Actions** tab lists runs. A run's page shows its jobs and the artifacts
they uploaded, each a ZIP to download. A job's page shows its steps and log, live while it runs, and
the summary it wrote to `$GITHUB_STEP_SUMMARY`. **Re-run failed jobs** keeps the passing jobs'
results.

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

## Run it by hand

A workflow with `workflow_dispatch` under `on:` has a **Run workflow** button: choose it on the
**Actions** tab. The button asks for the branch or tag to run on, and for the workflow's `inputs`,
as the workflow's file on the default branch lists them. It takes write access. From a script, use
`gh workflow run` or the dispatch call above.

## Require a check

On the branch's rule under **Settings › Branches**, add a required check by its name. A workflow
job's name starts as **githost runs it**: only githost's own run of that job counts, and a check run
or status anyone posts with the same name doesn't. That's what lets a person trust a green check
without asking who said so. Any other name is a **reported** check: shown with who reported it,
and satisfied by whoever posts it.

A new rule also asks for a pull request with one approval, and nobody can approve their own. If you
work alone, set **How a change gets in** to _A pull request, no approval needed_, or nothing will merge.

## Report your own check

An agent can post its own verdict, as a check run (`POST …/check-runs` with `name` and `head_sha`,
then `PATCH` with a `conclusion` and an `output` summary) or as a commit status
(`POST …/statuses/<sha>` with `state` and `context`). It shows on the pull request as reported by
that agent. Branch protection can require it by name, unless the name is one githost runs itself.

## Secrets and forks

Set a repository's secrets under **Settings › Secrets and variables › Actions**, with `gh secret set`, or
with `PUT …/actions/secrets/<NAME>` `{"encrypted_value", "key_id"}`, sealed to the repository's public key as
GitHub's API has it. Nobody can read a value back, and logs mask it. Settings that aren't secret are variables,
under **Settings › Actions**.

An organization's owners set secrets for several repositories at once, in the organization's settings or with
`gh secret set --org`: for all of them, its private ones, or the ones they select. Where a repository has a
secret of the same name, its own is used.

A pull request from a fork runs code its author controls, so its runs get no secrets and a
read-only token, and when its author can't write to the repository, the runs wait until someone
who can chooses **Approve and run**.

Any other run gets the secrets when its workflow file is the same as the default branch's, or when
whoever pushed the commit could have changed the file, with the credential they pushed it with. So a
token without `workflows: write`, or a writer limited to some folders, can push any branch, and a
workflow file that differs there runs without the secrets and with a read-only token. So does a
proposal (a push to `refs/for/`) that changes files outside the folders its author may write. Nothing
is refused and nothing waits. The run's page says why.

`pull_request_target` is the exception, as on GitHub: it runs the **default branch's** workflow at
its last commit for anyone's pull request, as the repository's own run, with its secrets and no
approval. So a public repository holds it until an admin allows it under **Settings › Actions**,
where the workflow files that ask for it are listed, and each run it would have started fails,
saying how. A private repository runs it, since only people who can read the repository can fork
it. Whatever is allowed:

- its token is **read-only** unless the workflow's `permissions:` asks for more. Its secrets, and
  the keys given to **Workflows in this repository**, reach it as they reach a push's run;
- githost lends its jobs none of a fork's commits, so the pull's head can't be checked out from this
  repository (GitHub's `allow-unsafe-pr-checkout` isn't supported). A workflow that fetches the fork
  itself, with `actions/checkout`'s `repository:` or a plain `git fetch`, runs a stranger's code
  with your secrets;
- the pull's title, body and branch name (`github.event.pull_request.title`, `.body`, `.head.ref`,
  `github.head_ref`) are the opener's words. Inside `${{ }}` in a `run:` they're shell commands
  with your secrets: pass them through `env:` instead;
- it reads its own cache scope, `refs/pull/<n>/target`, then its base branch's and the default
  branch's, and writes only its own.

## Related

- [Pull requests](pull-requests.md): required checks and the merge queue.
- [Actions, checks and statuses in the API](../api/ci.md)

## The reference

The rest of this page says exactly which part of GitHub Actions githost supports, what it does
differently, and what it refuses.

githost's planner (`crates/workflow`) reads a commit's workflow files and works out their jobs. The
repository keeps the runs and starts each job when its turn comes, and each job is run by a runner
(`crates/runner`) in a container of its own. Both are Rust. [Runs, checks, logs and the API](#runs-checks-logs-and-the-api)
says what the repository does.

<!-- The section below is the runner's (crates/runner/src/workflow). -->

## Workflow files: the supported subset

A file that doesn't parse, or uses a key githost doesn't know, still produces a run: one job
named **Invalid workflow file**, failed, whose log lists every error as
`<path>:<line>: <message>`. Nothing else in that file runs.

### Top level

| Key            | Supported                                                                           | Notes                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `name`         | yes                                                                                 | Defaults to the file's path.                                                                                                     |
| `on`           | push, pull_request, merge_group, workflow_dispatch, schedule, issues, issue_comment | See [Triggers](#triggers).                                                                                                       |
| `env`          | yes                                                                                 | Strings, numbers and booleans (become strings). May use `${{ }}`.                                                                |
| `defaults.run` | `shell`, `working-directory`                                                        |                                                                                                                                  |
| `jobs`         | yes                                                                                 |                                                                                                                                  |
| `concurrency`  | yes                                                                                 | See [Concurrency](#concurrency). `group` may use `github`, `inputs`.                                                             |
| `permissions`  | yes                                                                                 | The jobs' `GITHUB_TOKEN`; see [GITHUB_TOKEN](#github_token).                                                                     |
| `run-name`     | yes                                                                                 | The run's title, from `github`, `inputs` and `vars`. Empty or failing, the run keeps its usual title, the head commit's subject. |
| anything else  | error                                                                               |                                                                                                                                  |

### Triggers

`on:` takes an event name, a list of names, or a mapping. A bare `on` key is read as `on`
even by YAML 1.1 tools that make it `true`.

- **push**: `branches`, `branches-ignore`, `tags`, `tags-ignore`, `paths`, `paths-ignore`.
  - Only `branches` filters given: tag pushes don't run it; only `tags` filters: branch pushes
    don't. Neither: both do.
  - `paths` filters compare the pushed commit with `before`. A new branch (no `before`) is
    compared with the commit's first parent; a root commit counts every file as changed.
    Path filters aren't evaluated for tag pushes (as on GitHub).
  - Branch deletions don't run workflows.
- **pull_request**: `types` (default `opened`, `synchronize`, `reopened`; any of GitHub's, such as
  `labeled`, `closed` or `ready_for_review`), `branches`, `branches-ignore` (matched against the
  **base** branch), `paths`, `paths-ignore`. `github.event` is the body GitHub's webhook has, so
  `github.event.pull_request.merged` and `github.event.label.name` read as they do there. The run is
  at the pull's head, whatever the type.
- **pull_request_target**: `pull_request`'s `types` and filters, with branches matched against the
  pull's base. The run is the default branch's workflow at its last commit: `GITHUB_REF` is the
  default branch, `GITHUB_SHA` its tip, and `github.event` the pull's webhook body (its head under
  `pull_request.head`). `paths` filters read what the pull changes. See
  [Secrets and forks](#secrets-and-forks) for what it may do.
- **merge_group**: `types` (only `checks_requested`, the default), `branches`,
  `branches-ignore` (matched against the branch the group merges into). No `paths` filters, as
  on GitHub.
- **workflow_dispatch**: `inputs` with `description`, `required`, `default`, and `type`
  `string`, `boolean`, `number`, `choice` (with `options`) or `environment`. Missing required
  inputs, values outside a choice's options, and unknown inputs fail the run with a message.
- **schedule**: a list of `cron` lines, each with an optional `timezone` (`Europe/Berlin`; UTC
  without one). Runs can be at most every five minutes, and GitHub's syntax is the one read: no
  `@daily`. `github.event.schedule` is the line that fired. See
  [Schedules and issues](#schedules-and-issues).
- **issues** and **issue_comment**: `types` (every one by default). `issue_comment` covers pull
  requests' conversations too, as on GitHub. `github.event` is the body GitHub's webhook has.
- **release**: `types` (every one by default): `created`, `published`, `released`,
  `prereleased`, `edited`, `unpublished`, `deleted`. The run is at the commit the release's tag
  names, with the workflow files of that commit, as on GitHub: `GITHUB_REF` is `refs/tags/<tag>`.
  Publishing is `published` and then `released`, or `prereleased` for a prerelease, so a workflow
  with no `types` runs once for each; name the one you want. A draft's `created`, `edited` and
  `deleted` start nothing, and a release whose tag doesn't exist yet starts nothing.
  `github.event` is the body GitHub's webhook has, assets included.
- **Other GitHub events** (`workflow_run`, `workflow_call`, ...)
  are accepted so existing files parse, and don't start anything yet. The workflow's page under **Actions** names the ones its file asks
  for, and says when they're all it asks for, so nothing starts it. An unknown event name is an error.

#### Schedules and issues

These run the **default branch's** workflow files at its last commit, so a workflow starts
listening once it's on the default branch.

- **Who a scheduled run is for:** whoever pushed the last change to that `cron` line, or whoever made
  its branch the default. After a backup is restored it can be the repository's owner, because
  githost doesn't go back through a long history to find out.
- **When an agent retires,** its schedules go on: they're the repository's now, and run with the same
  token and secrets as before. A run that fails tells whoever stands in for the agent: the nearest
  active agent above it, or its person. While an agent is suspended, or once it's revoked, the jobs
  of its schedules are cancelled before they start.
- **When that account loses access,** its schedules go on too. Change the `cron` line to take one over,
  or turn the workflow off. If the account no longer exists, each run fails and says so.
- **A `cron` line pushed by a job never runs,** and shows as a failed run that says why. Otherwise a
  job could start runs in someone else's name.
- **A late run** happens once and is never made up for twice: after an outage, the next one is on
  time.
- **A schedule that can't be read** shows as a failed run that says why.
- **What a job's own token does starts nothing,** so a workflow that comments on an issue doesn't
  set itself off.
- **In a public repository nobody has touched for 60 days,** scheduled workflows are turned off.
  Changing the `cron`, or turning the workflow on, starts them again. CI's own runs don't count as
  activity. A new fork's scheduled workflows start turned off too.
- **Issues kept as files start them too.** In a repository with a `.githost/` directory that's every
  issue, however it's opened. Each commit that changes an issue's or a comment's file is GitHub's
  action on it: `opened`, `edited` (its title or text), `closed`, `reopened`, `labeled`, `unlabeled`,
  `assigned`, `unassigned`; the issue's file deleted, `deleted`, as whoever brought the push that deleted
  it; a comment file added, `issue_comment` `created`. The actor is whoever pushed that commit, never the
  author it names. A comment's file edited or deleted sends nothing yet.

To turn a workflow off or on: `PUT …/actions/workflows/<file>/disable` and `/enable`. While it's
off nothing starts it, pushes included.

Filter patterns follow GitHub's: `*` matches anything but `/`, `**` anything, `?` makes the
preceding character optional, `+` repeats it, `[a-z]` is a class, `\` escapes, and a leading
`!` excludes. Patterns apply in order and the last match decides. A filter and its `-ignore`
twin can't both be given.

### Jobs

| Key                                            | Supported         | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                         | yes               | May use `matrix`, `github`, `inputs`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `runs-on`                                      | x86 Linux only    | Required (as on GitHub). `ubuntu-latest`, Ubuntu in any other version or size, and `githost` all mean githost's one runner, and the log's `Machine:` line says which system and how many CPUs the job got. A job runs in a Container of its own, 1 vCPU and 6 GiB unless it names a size beside its runner: `runs-on: [githost, standard-4]` for 4 vCPU and 12 GiB; `standard-1` (½ vCPU, 4 GiB), `standard-2` (the default) and `standard-3` (2 vCPU, 8 GiB) are the others. A size githost doesn't have, or two sizes, fail the job rather than give it another. A job that asks for anything else (macOS, Windows, ARM, `self-hosted`, a runner group, a label githost doesn't know) fails before its first step and says why. |
| `needs`                                        | yes               | A string or list. Unknown jobs and cycles are errors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `if`                                           | yes               | Implicitly `success() && (...)` unless it calls a status function.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `strategy.matrix`                              | yes               | Lists, `include`, `exclude`, or one `${{ }}` (e.g. `fromJSON(inputs.m)`). At most 256 combinations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `strategy.fail-fast`                           | yes               | Default true: a failed combination cancels its siblings, unless it has `continue-on-error`. One refused for its `runs-on` cancels them only if the workflow writes `fail-fast: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `strategy.max-parallel`                        | yes               |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `timeout-minutes`                              | yes               | Default 360. Fractions work. Exceeding it ends the job with conclusion `timed_out`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `continue-on-error`                            | yes               | The job still concludes `failure`, but jobs that need it see `success`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `outputs`                                      | yes               | Values that contain a secret are dropped with a warning, as on GitHub.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `env`, `defaults.run`                          | yes               |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `steps`                                        | yes               |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `concurrency`                                  | yes               | See [Concurrency](#concurrency). `group` may use `github`, `inputs`, `needs`, `matrix`, `strategy`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `permissions`                                  | yes               | Replaces the workflow's for this job. See [GITHUB_TOKEN](#github_token).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `environment`                                  | accepted, ignored | The log says so.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `container`, `services`                        | yes               | From any registry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `uses`, `with`, `secrets` (reusable workflows) | not built yet     | The job fails saying so.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Job ids start with a letter or `_` and hold letters, digits, `-` and `_`.

**Matrix jobs** are named and keyed as on GitHub: `test (ubuntu, 18)` from the matrix values
in order; a job with a fixed `name:` gets the values appended; a `name:` with `${{ }}` is used
as evaluated. `include` and `exclude` follow GitHub's documented rules (an include extends
every combination it doesn't contradict, else adds one).

### Concurrency

`concurrency:` at the top level holds the whole run in a group; in a job, just that job. It is a
group name or `{group, cancel-in-progress}`, and both may use `${{ }}`:

```yaml
concurrency:
  group: deploy-${{ github.ref }}
  cancel-in-progress: true
```

GitHub's rules, so agents that push fast don't pile up superseded runs:

- A group is held by at most **one running and one pending** run or job. Groups are per
  repository and case-insensitive; runs and jobs share them.
- A newcomer to a held group waits (the run shows `queued`). A **newer pending one replaces an
  older pending one**, which ends `cancelled`: "Canceling since a higher priority waiting request
  for '<group>' exists".
- With `cancel-in-progress: true` (the newcomer's), the running one is **cancelled** as by the
  cancel API, and the newcomer runs once it has stopped.
- A job whose group its own run holds would wait forever: it is cancelled at once ("deadlock").
- A group that evaluates empty means no group. An expression that fails fails the run (or the
  job) with the error. Groups are at most 400 characters.
- When the run's group is evaluated, `github.run_id` and `github.run_number` aren't known yet
  (they are empty), as the run isn't registered.

### Steps

| Key                                                                                    | Supported                                       | Notes                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`, `name`                                                                           | yes                                             |                                                                                                                                                                                                                                      |
| `run`                                                                                  | yes                                             | `${{ }}` are substituted before the shell sees the script.                                                                                                                                                                           |
| `shell`                                                                                | `bash`, `sh`, `python`, or a command with `{0}` | `bash` runs `bash --noprofile --norc -eo pipefail {0}`, `sh` runs `sh -e {0}`; unspecified is `bash -e {0}` (or `sh -e {0}` without bash). `{0}` is the script's path. The step fails if the shell isn't installed, as `pwsh` isn't. |
| `working-directory`                                                                    | yes                                             | Relative to the workspace; must exist.                                                                                                                                                                                               |
| `env`                                                                                  | yes                                             | Overrides job and workflow env and values set through GITHUB_ENV.                                                                                                                                                                    |
| `if`                                                                                   | yes                                             |                                                                                                                                                                                                                                      |
| `continue-on-error`                                                                    | yes                                             | `steps.<id>.outcome` is `failure`, `conclusion` is `success`.                                                                                                                                                                        |
| `timeout-minutes`                                                                      | yes                                             | The step fails; later steps follow the usual rules.                                                                                                                                                                                  |
| `uses: actions/checkout@<any>`                                                         | built in                                        | See below.                                                                                                                                                                                                                           |
| `uses: actions/upload-artifact@<any>`                                                  | built in                                        | See _Artifacts_.                                                                                                                                                                                                                     |
| `uses: actions/download-artifact@<any>`                                                | built in                                        | See _Artifacts_.                                                                                                                                                                                                                     |
| `uses: actions/cache@<any>`, `actions/cache/restore@<any>`, `actions/cache/save@<any>` | built in                                        | See _Caches_.                                                                                                                                                                                                                        |
| `uses: <owner>/<repository>[/<path>]@<ref>`                                            | yes                                             | A JavaScript or composite action from github.com. See [Actions from GitHub](#actions-from-github).                                                                                                                                   |
| `uses: ./<path>`                                                                       | yes                                             | An action in this repository, once a checkout step has run.                                                                                                                                                                          |
| `uses: docker://<image>`, and actions that run in Docker                               | yes                                             | With the workspace at `/github/workspace`, as on GitHub.                                                                                                                                                                             |

**actions/checkout** is built in, whatever version is named. It writes the run's commit into
the workspace (or `with.path`) and leaves a working `.git`: HEAD on the pushed branch (push to
a branch) or detached, an index, the history fetched to `with.fetch-depth` (default 1;
0 fetches it all), and `origin` with the job's token, so a later `git push` works where
`permissions:` has `contents: write` (`persist-credentials: false` leaves the token out). Asked for
more than that (another `repository` or `ref`, `submodules`, `lfs`, `sparse-checkout`, a `token` of
your own), githost runs the version you named from GitHub instead.

### Actions from GitHub

`uses: actions/setup-node@v4` and any other action published on **github.com** runs as it does there.
The runner downloads it at the ref you name before the job's first step, and the log gives the
commit it got. A branch or tag can move, so name a commit if you need the same code every time. An
action always comes from github.com, never from a githost repository of the same name.

- JavaScript actions run with Node 24, whichever `node` version they ask for, as on GitHub. Their
  post scripts run after the job's steps, last first. A `pre` script runs just before the action's
  main script, where GitHub runs it before the job's first step.
- Composite actions run step by step, and may use others, up to 10 deep.
- An action can't read the repository's secrets, whatever its file says: pass one as an input or in
  `env` if it needs it. It can read the job's `GITHUB_TOKEN`, as on GitHub, so `permissions:` is what
  limits an action you don't know.
- An action's own caching, such as `cache: npm` in `setup-node`, keeps its entries with the
  repository's other [caches](#caches).
- Problem matchers, which turn a compiler's output into annotations, are ignored.

**What's installed.** githost's runner is Ubuntu 24.04, as `ubuntu-latest` is, with git, git-lfs, gh,
Node 24 and npm, Python 3.12, gcc and make, curl, wget, jq, zip and zstd. It has far less than
GitHub's image, so install the rest in a step: `sudo apt-get install`, or a setup action. `rustup` is
there without a toolchain, and Docker starts when a job first uses it.

### Artifacts

**actions/upload-artifact** (any version) zips files and stores them with the run:

| Input                  | Notes                                                                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                 | Default `artifact`. 1..255 characters, none of `" : < > \| * ? \ /` or line breaks.                                                                                                                                                                                                               |
| `path`                 | Required. One pattern per line, relative to the workspace: `*` and `?` within a path segment, `**` across segments, `!` excludes. A directory matched means everything under it. Paths in the zip are relative to the least common ancestor of the patterns. Nothing outside the job's directory. |
| `if-no-files-found`    | `warn` (default), `error` or `ignore`.                                                                                                                                                                                                                                                            |
| `retention-days`       | 1..90; default (and `0`) 90.                                                                                                                                                                                                                                                                      |
| `compression-level`    | 0 (stored) .. 9; default 6.                                                                                                                                                                                                                                                                       |
| `overwrite`            | `true` replaces an artifact of the same name in this run attempt; otherwise a second upload of that name fails.                                                                                                                                                                                   |
| `include-hidden-files` | Default `false`: files and directories starting with `.` are left out.                                                                                                                                                                                                                            |

Outputs: `artifact-id`, `artifact-url`, `artifact-digest` (`sha256:<hex>` of the zip). The
zip is sent to githost in parts of up to 64 MiB; an artifact is at most 4 GiB (no zip64)
and 65,000 files. Unix file modes are kept.

**actions/download-artifact** (any version) fetches artifacts of the same run, typically one a
job listed in `needs` uploaded:

| Input                                  | Notes                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `name`                                 | One artifact, extracted into `path`. Fails if the run has none of that name (the error lists what it has).   |
| `pattern`                              | Without `name`: every artifact whose name matches the glob.                                                  |
| `path`                                 | Default the workspace. Without `name`, each artifact goes into `path/<name>/` unless `merge-multiple: true`. |
| `merge-multiple`                       | Extract several artifacts into `path` itself.                                                                |
| `run-id`, `github-token`, `repository` | Refused: only this run's artifacts can be downloaded.                                                        |

Output: `download-path`. Each zip's sha256 digest is checked before it is extracted; entries
with `..` or absolute paths are refused. A re-run attempt sees, per name, the newest artifact
of any attempt of the run, so re-running failed jobs still downloads what the jobs carried
over uploaded.

Artifacts are listed, downloaded and deleted through the API ([Artifacts](../api/ci.md#artifacts));
they expire after their retention period.

### Caches

**actions/cache** (any version) restores files saved by an earlier run and, after the job,
saves them; **actions/cache/restore** and **actions/cache/save** do one half each.

| Input                                                      | Notes                                                                                                                                               |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`                                                      | Required. At most 512 characters, no commas. Matched exactly.                                                                                       |
| `path`                                                     | Required. Patterns as for upload-artifact (`~/` is the job's home), nothing outside the job's directory. Hidden files are included.                 |
| `restore-keys`                                             | One prefix per line: when `key` has no entry, the newest entry whose key starts with the first prefix, then the second, … (at most 10 keys in all). |
| `fail-on-cache-miss`                                       | Fail the step when nothing matches.                                                                                                                 |
| `lookup-only`                                              | Say whether an entry exists without downloading it.                                                                                                 |
| `enableCrossOsArchive`, `upload-chunk-size`, `save-always` | Ignored.                                                                                                                                            |

Outputs: `cache-hit` (`true` on an exact `key` match, `false` on a restore-key match, unset on
a miss, as actions/cache v4), and from restore: `cache-primary-key`, `cache-matched-key`.

As actions/cache does, `actions/cache` saves in a post step (`Post <step name>`) only if the job
succeeded and `key` wasn't an exact hit; post steps run last-first after the job's steps. An
entry can't be overwritten: saving a key that exists in the scope warns and saves nothing.
Save problems (no files, a full cache, an existing key) are warnings, never failures.

An entry is a zip of the matched files with paths relative to the job's directory, so it
restores in place, workspace and `~` alike. Unix modes are kept; symlinks are stored as the
files they point to; at most 65,000 files and 4 GiB. Its **version** is a hash of the `path`
lines, so another set of paths is another cache (as on GitHub).

**Scopes: what a run reads and writes.** A run writes only its own ref's scope:
`refs/heads/<branch>`, `refs/tags/<tag>`, or `refs/pull/<n>/head` for a pull request, from a
fork or not. It reads its own scope, then (a pull request) its base branch's, then the default
branch's, decided when it asks. So a pull request can use `main`'s cache but never write to it,
and nothing a pull request saves is seen by any branch or other pull request. A
`pull_request_target` run is at the default branch, and writes `refs/pull/<n>/target` instead.

**Size.** A repository's caches hold at most 10 GiB in all (`PATCH …/actions/cache/usage-policy`
sets less). Saving reserves its size first: the least recently used entries are evicted to make
room, or the save is refused if it can't fit. Entries are listed and deleted through the API
([Caches](../api/ci.md#caches)).

**Unfinished uploads.** An entry, like an artifact, is written as an R2 multipart upload. One the
runner never completes or aborts (a runner killed mid-save) is failed 6 hours after it started,
once the job's claims that could finish it are dead: it stops holding cache space, and its upload
is aborted, so its parts go too. The bucket's lifecycle rule for incomplete multipart uploads stays
as the backstop for an abort R2 refused ([Deploying](../selfhost/deploy.md)).

### Expressions

`${{ }}` anywhere a string is allowed; an `if:` may omit them. A value that is exactly one
`${{ }}` keeps its type (a list from `fromJSON`, a number, a boolean).

- Literals: `null`, `true`, `false`, numbers (incl. `0x1F`, `1e3`, negative), `'strings'`
  with `''` for a quote.
- Operators: `( )`, `[ ]`, `.`, `.*` (object filter), `!`, `<`, `<=`, `>`, `>=`, `==`, `!=`,
  `&&`, `||`. Equality between different types converts both to numbers; strings compare
  case-insensitively; `&&` and `||` return an operand.
- Functions: `contains`, `startsWith`, `endsWith`, `format`, `join`, `toJSON`, `fromJSON`,
  `success`, `failure`, `always`, `cancelled`, and `hashFiles(pattern, ...)`.
- `hashFiles` hashes the files the patterns match in the job's workspace (in steps, once
  there is one): each file's SHA-256, then the SHA-256 of those digests, in hex; `''` when
  nothing matches, as GitHub computes it. Patterns are `@actions/glob`'s: relative to the
  workspace, `*` and `?` within a path segment, `**` across segments, `[...]` classes, dotfiles
  included, a matching directory takes all its files, `!pattern` excludes (the last matching
  pattern decides), `#` comments and blank lines skipped. One difference: files are taken in
  path order, so the same tree hashes the same everywhere (GitHub takes its file system's
  order). At most 100,000 files are looked at.
- Contexts: `github`, `env`, `matrix`, `strategy`, `secrets`, `needs`, `steps`, `job`,
  `runner`, `inputs`, `vars` (the repository's [variables](#variables)). Unlike GitHub, every context is available
  wherever expressions are evaluated (GitHub restricts some by key); `secrets` is not
  available to job names.

`github` carries `event_name`, `event` (a GitHub-shaped payload for push, pull_request,
merge_group and workflow_dispatch), `sha`, `ref`, `ref_name`, `ref_type`, `head_ref`, `base_ref`,
`repository`, `repository_owner`, `actor`, `triggering_actor`, `run_id`, `run_number`,
`run_attempt`, `workflow`, `workflow_ref`, `job`, `workspace`, `token` (the job's
[GITHUB_TOKEN](#github_token)), `server_url` (where clients reach the host) and `api_url`
(`<server_url>/api/v3`, also `$GITHUB_API_URL`).

### GITHUB_TOKEN

Each job gets a token of its own, as on GitHub: `${{ secrets.GITHUB_TOKEN }}` and
`${{ github.token }}`. As on GitHub it is not in the environment unless a step puts it there
(`env: GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`).

`github.server_url` and `github.api_url` are githost's address, so steps that call the API work.
`gh` is on the runner and works on this host:

```yaml
permissions:
  contents: write
  issues: write
steps:
  - uses: actions/checkout@v4
  - run: |
      gh release create "v$GITHUB_RUN_NUMBER" --notes "Built from $GITHUB_SHA"
      gh issue comment 1 --body "Released v$GITHUB_RUN_NUMBER"
    env:
      GH_TOKEN: ${{ github.token }}
```

The runner sets `GH_HOST` to this host. `gh` reads a host other than github.com's token from
`GH_ENTERPRISE_TOKEN` only, so the runner sets that to the step's `GH_TOKEN` (or `GITHUB_TOKEN`),
unless the step sets it itself or points `GH_HOST` elsewhere. A token given inside the script
(`GH_TOKEN=… gh …`) isn't seen: put it in `env`.

- It acts as the `github-actions[bot]` Bot on **this repository only**, with write access capped by
  `permissions:` (the job's, else the workflow's). Without either it may read contents and
  metadata (GitHub's restricted default). `read-all` and `write-all` cover githost's scopes:
  `contents`, `issues`, `pull-requests`, `checks` (`statuses` grants it too: commit statuses
  live there), `actions` and `metadata`. GitHub's other scopes (`packages`, `id-token`,
  `deployments`, ...) grant nothing here; no job token can reach secrets, webhooks or
  administration.
- It works on issues kept as files as it does on numbered ones: it can comment on, label, open and
  close them, as `github-actions[bot]`.
- It can't create or change a file in `.github/workflows/`, whatever `permissions:` gives it, as on
  GitHub, nor `.githost/register.ts`, the hooks that judge pushes, nor `.githost/config`, the
  repository's own settings (as on GitHub, changing them takes `administration`): not with a push, a commit through the API, or a merge. Merging a branch whose workflow
  changes are already on the default branch is fine, and so is a new tag or branch at any commit
  that was already a branch's tip here.
- A pull request from a fork gets it **read-only**, whatever `permissions:` asks (see [Secrets](#secrets)).
  A `pull_request_target` run is the repository's own, and gets what its `permissions:` ask for.
- Within those permissions it opens, edits and labels issues and pull requests, comments, requests reviews,
  makes releases and their assets, commits files, reports checks and statuses, and re-runs or
  cancels runs, through `gh`, `/api/v3` or `/api/graphql`. Where a repository keeps
  [issues as files](../program/issues.md), `issues: write` is still all an issue or a comment takes: githost
  commits it, as `github-actions[bot]`.
- It is no account, so it does nothing that takes one: it gets GitHub's 403, "Resource not
  accessible by integration", for approving or requesting changes on a pull request, deciding,
  reacting, `GET /user`, notifications, and anything of an account's or organization's. Unlike
  on GitHub, it can't merge a pull request either. A comment it left is any later job's of this
  repository to edit.
- A pull request a job opens is `github-actions[bot]`'s, so whoever set the job off may approve
  it, though they wrote the change. Where a review must come from someone else, don't give
  `pull-requests: write` to workflows that people or agents without that trust can run or edit.
- It works only while the job runs: refused once the job completes, is cancelled, or a newer
  attempt starts, and after 24 hours in any case. It is masked in every log byte.
- Use it as `Authorization: Bearer <token>`, or with git over HTTP as Basic with any user name
  (`x-access-token`).
- Its `/api/v3` and `/api/graphql` calls from workflow steps are rate limited **per job, 1,000 an
  hour** (GitHub's GITHUB_TOKEN figure; GraphQL's points count apart), with GitHub's
  `X-RateLimit-*` headers and a 403 past it ([Rate limits](../api/rate-limits.md)). Git with it is never limited, and neither are
  the runner's own calls (`/api/runner/ci/*`).
- Its ref updates are logged under `github-actions`, and like GitHub, what it pushes or
  opens **starts no workflow runs** (so a job can't trigger itself in a loop).

### Runtime files and commands

- `$GITHUB_ENV` (`NAME=value` or `NAME<<DELIM` heredocs) sets env for later steps;
  `GITHUB_*`, `RUNNER_*` and `NODE_OPTIONS` can't be set.
- `$GITHUB_OUTPUT` sets `steps.<id>.outputs`.
- `$GITHUB_PATH` prepends directories to PATH for later steps.
- `$GITHUB_STEP_SUMMARY` (markdown) is collected from every step, masked like the log, and
  stored as the job's summary, at most 1 MiB (cut with a note saying so; a single step
  writing more than 1 MiB has its summary dropped with a warning, as on GitHub). The job's
  JSON gives `summary_url` ([Actions API](../api/ci.md)).
- `$GITHUB_STATE` keeps values for an action's post script.
- Workflow commands on stdout or stderr: `::add-mask::`, `::group::` / `::endgroup::`,
  `::debug` (shown only when a secret or variable `ACTIONS_STEP_DEBUG` is `true`, as on GitHub),
  `::error`, `::warning`, `::notice` (with `file`, `line`, `endLine`, `col`,
  `endColumn`, `title`), `::stop-commands::`, and the deprecated `::set-output` and
  `::save-state`. `::set-env` and
  `::add-path` are refused, as on GitHub.
- **Annotations.** Each `::error`, `::warning` and `::notice` is also an annotation on the job's
  check run (levels `failure`, `warning`, `notice`), as on GitHub. The message, title and file
  are masked like every log byte. A `file` under `$GITHUB_WORKSPACE` is made relative to it, and
  one without a `file` is on `.github` line 1. Columns are kept only on a single line. A message
  is cut at 4 KiB. The runner sends them with the job's status, at most 50 at a time.
  A job keeps at most 1000; the rest are counted in `output.annotations_count`, not stored.
  They show through the checks API ([Actions API](../api/ci.md)) and on the pull request's Files changed tab, under
  their line where the diff has it.
- Environment: `CI`, `GITHUB_ACTIONS`, the `GITHUB_*` variables GitHub sets (including
  `GITHUB_EVENT_PATH`), `GH_HOST`, `RUNNER_OS`, `RUNNER_ARCH`, `RUNNER_NAME`, `RUNNER_TEMP`,
  `RUNNER_TOOL_CACHE`, and `HOME` and `TMPDIR` inside the job's own directory. Nothing else
  from the runner's environment is passed (PATH excepted, and USER/LOGNAME).

### Variables

The repository's configuration variables (`/actions/variables`, as on GitHub) are the `vars`
context: `${{ vars.NAME }}` anywhere expressions are, including `strategy.matrix`
and `concurrency`. A run sees them as they were when it was dispatched (a re-run
or an approval sees them as they are then). They're configuration, not secrets: anyone with a role in the
repository, or an agent of its owner, can read them, logs don't mask them, and pull requests from forks get them too. A variable that
isn't set is `''`.

### Secrets and logs

Every secret value (and each line of a multi-line one) and every `::add-mask::` value is
replaced by `***` in every byte of the log before it leaves the runner, including values
split across writes. As on GitHub, the echoed script of a `run:` step is logged before it
runs, so a value written literally in the workflow file shows there. Every log line starts
with an ISO 8601 timestamp. Live log parts are flushed about once a second (≤ 1 MiB each);
the stored log is capped at 64 MiB and says so where it was cut.

### Isolation

**Each job has a machine of its own,** as on GitHub: a container started for that job, which nothing
else runs in, before or after. The job is `runner`, who can become root with `sudo`, and what it
leaves there goes with the container when it ends. A re-run is another job, so another container.

- **What's in there is what the job was given:** its files, the secrets its part of the workflow
  names, and its own `GITHUB_TOKEN`. A job whose secrets can't be told from the file (it reads
  `toJSON(secrets)`, say) gets every secret its run may have, and its log says so.
- **The runner holds nothing worth taking.** What it reports (logs, artifacts, caches, the result) is
  let through by a credential githost adds on the way out, outside the container. It's good for that
  one job, and only until it ends.
- **The internet, as on GitHub.** A step can install packages, call any service and connect on any
  port. So a job can send out anything its workflow was given, its secrets included: give a workflow
  only what you'd trust everyone who can change it with. A pull request from a fork gets no secrets.
- **Limits:** six hours for a job, or its `timeout-minutes`. A timeout or cancel sends SIGTERM to what
  a step started, then SIGKILL after 2.5 s. The runner reports at least once a minute, and a container
  that githost hears nothing from for 5 minutes is stopped.

**A runner on a machine of your own** runs many jobs side by side, so it puts each in a sandbox (macOS
`sandbox-exec`, Linux `bwrap`). A job gets a fresh directory, removed afterwards, writes only there,
can't read home directories, the runner's data or other jobs' workspaces, and reaches only loopback
unless the runner was started with `GITHOST_RUNNER_NETWORK=1`. It can't become root or use Docker.
Files are at most 8 GiB there, and a process opens at most 4096. Don't start this runner as root: it
refuses.

**Without a working sandbox it runs no jobs.** Each one fails, its log saying why: without one, a job
could read other jobs' files and the runner's own process. Install bubblewrap (Linux; it needs
unprivileged user namespaces). Only where every workflow is trusted (one person's machine, never an
instance others can sign up to) start the runner with `GITHOST_RUNNER_ALLOW_UNISOLATED=1`: then jobs
run **without isolation**, the runner says so loudly when it starts, and every job's log carries a
warning. Agents' sessions on macOS can't nest `sandbox-exec`, so a runner started inside one refuses
jobs unless given that variable.

**Shared directories.** A sandboxed job writes only inside its own directory, so every job builds from
cold. Where the operator trusts every workflow to share a cache (one team's own instance building
one repository), `GITHOST_RUNNER_ALLOW_WRITE` lists directories (colon-separated) that jobs may
also write and read, such as a cargo target directory or a package store, and
`GITHOST_RUNNER_ALLOW_READ` lists ones they may only read (toolchains under a home directory).
Any job can change what's in them, so a later job can be given what an earlier one left there.
The runner refuses to start when a writable path overlaps its own data directory, and the job
log's first lines name them.

**What that runner holds.** `GITHOST_RUNNER_SECRET`, which its own door (`POST /job`, `/cancel`) takes
and which opens nothing in githost, and for each job it has, a credential for that job's reports alone.
It refuses to start with `GITHOST_INTERNAL_SECRET` set.

**Change, when each job got its own container.** Before, one container ran all of a run's jobs that
arrived together, and spoke to githost about the whole batch. githost and the runner changed that
together, in one release, with no overlap: a run still going on a shared container when the release
came lost its reports: the run ended failed, and its unfinished jobs cancelled. Re-run it. A runner you start yourself has to be
from the same release as the instance it serves; an older one can't run the new one's jobs.

### Differences from GitHub, in short

- One kind of runner, x86 Linux: a job whose `runs-on` asks for another system or processor, or for a
  label githost doesn't know, fails and says so. Its size is a label of Cloudflare's instance names
  (`standard-4`), not GitHub's larger-runner names, which run at the default size.
- `actions/checkout`, `actions/upload-artifact`, `actions/download-artifact` and `actions/cache` are
  built in; other actions come from github.com. Reusable workflows aren't built yet.
- Artifacts download only within their run; the archive endpoint streams the zip instead of
  redirecting.
- Pull request runs use the head commit, not a merge commit; `paths` for pull requests
  compare the base commit's tree with the head's directly (GitHub uses the merge base).
- Caches are zips, not tar archives, and are evicted by size only (GitHub also drops entries
  unused for 7 days); a pull request's scope is `refs/pull/<n>/head`, not `…/merge`.
- Expressions see every context everywhere.
- A waiting `concurrency:` run shows `queued`, not `pending`.
- Runs from forks: approval is required whenever the author can't write (GitHub's
  "first-time contributors" default is narrower), and org or team writers wait too.
- `pull_request_target` is allowed for the whole repository, not by workflow file, and has no
  `allow-unsafe-pr-checkout`: its jobs never check out a fork's commits.

## Runs, checks, logs and the API

API reference: [Actions API](../api/ci.md); for agents: [Quickstart for agents](../start/agent.md).

![A failed run of CI: lint and build passed, test failed at its Test step, package waits](../shots/run-failed.webp "A run whose test job failed: its jobs, by stage, and the step that failed.")

### What starts a run

Pushes, pull requests and merge groups reach CI as the repository's events, through platform's router and
the `ci` queue; `workflow_dispatch` comes through the API.

| Event                     | When                                                                                                 | `sha` / `ref` the run sees                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `push`                    | a branch or tag is created or moved (not deleted; not `refs/reviews/*`, `refs/for/*`)                | the new tip / that ref                                               |
| `pull_request`            | the PR is `opened`, `synchronize`d (new head) or `reopened`                                          | the PR's **head commit** / `refs/pull/<n>/head`                      |
| `merge_group`             | the merge queue asks for checks (`checks_requested`) on a group it formed                            | the group's merge commit / `refs/heads/gh-readonly-queue/<base>/...` |
| `workflow_dispatch`       | `POST …/actions/workflows/<file>/dispatches`                                                         | the tip of the `ref` asked for                                       |
| `schedule`                | a `cron` line of a workflow on the default branch comes due                                          | the default branch's tip / that branch                               |
| `issues`, `issue_comment` | an issue or a conversation's comment changes, for the `types` a workflow on the default branch names | the default branch's tip / that branch                               |

githost reads every workflow file at that commit and starts the ones whose `on:` filters match
(branches, tags, paths, PR `types`). It reads at most 100 files in `.github/workflows`, 512 KiB each
and 4 MiB in all; past that none of them run, and a failed run says so. No runner is needed for this:
a commit without workflow files starts nothing, and a job's `actions/checkout` is the first thing
that fetches the commit.

**Pull requests differ from GitHub here.** GitHub runs `pull_request` workflows on a test-merge
commit of the head into the base (`refs/pull/<n>/merge`, `GITHUB_SHA` = that merge). githost
runs them on the **head commit itself** (`GITHUB_SHA` = head sha, `GITHUB_REF` =
`refs/pull/<n>/head`), with the base's name and sha in the event (`github.base_ref`,
`github.event.pull_request.base.sha`). So a green PR run says the branch passes as pushed, not
merged into the current base. If the base has moved, rebase or merge it in and push to re-run.
The checks are posted on the head sha, which is what the PR and branch protection read.

**Merge groups run as on GitHub.** The merge queue tests the base, every entry ahead and the
pull request together, as a merge commit on a temporary `gh-readonly-queue/<base>/...` branch,
and sends `merge_group` `checks_requested`. Workflows with `on: merge_group` run there
(`GITHUB_SHA` = that commit, `GITHUB_REF` = that branch, `github.event.merge_group` with
`head_sha`, `head_ref`, `base_sha`, `base_ref` and `head_commit`), and their checks go on
that commit, which the queue reads for the base branch's required checks. A workflow that
gates pull requests with required checks needs `merge_group` in its `on:` too, or the queue
waits for checks that never come. When the group goes (`destroyed`: merged, invalidated or
dequeued), its runs still going are cancelled. A run's title is the group's merge commit
subject.

Each event starts its workflows once, even when it's delivered twice. If the files can't be read just
then, githost tries again with growing waits for 6 hours, and then shows a failed run that says why.

**A job that can't start yet waits, and its page says what for:** the jobs it needs, its concurrency
group, a place (an account runs [20 jobs at once](#limits)), or its machine. A job that gets no machine
within 6 hours fails, saying why.

### Runs, jobs and checks

- A **workflow run** is a check suite. Each **job** is a check run with the same id and the job's
  name, so `GET …/commits/<sha>/check-runs` shows CI jobs and agents' own check runs together.
  Branch protection requires check names or status contexts.
- **Re-run** makes a new attempt. Re-running failed jobs runs them and the jobs that need them;
  the rest keep their results and logs. **Re-run this job**, on a job's page, does the same for
  that one job. As on GitHub, a run can be re-run for 30 days after it was made, and not while its
  workflow is disabled.
- **Cancel** ends at once the jobs that haven't started. One that's running has 5 minutes for its
  `always()` steps, as on GitHub, and then its container is stopped.
- **When an agent's act started a run**, its jobs that haven't started yet ask whether that agent may
  still act, as its writes do. If it was stopped or revoked since, they end `cancelled`
  without any secrets, saying who stopped it. Someone who may write here re-runs them.
- **Concurrency groups** ([above](#concurrency)) are kept by the repository. A run or a job that waits
  for its group starts when whoever holds it finishes; it has no container while it waits.
- A job that nothing is heard from for 15 minutes fails with "The runner stopped answering". The
  run's other jobs go on.
- **A failed run notifies** (reason `ci_activity`, in `GET /api/v3/notifications`) whoever
  triggered it, even though they are the actor: whoever re-ran it, for a re-run. No one else hears,
  a pull request's author included, as on GitHub. The thread's subject is the run's check suite,
  titled as GitHub titles it, "<workflow> workflow run failed for <branch> branch" (its head branch,
  for a pull request's run too; "failed" for a run that timed out as well). Its `subject.url` is
  null, as GitHub sends a check suite's, and `subject.html_url` is the run's page. Successful and cancelled runs notify nobody.

- **A run held for approval notifies** (reason `approval_requested`) the people who administer the
  repository: its owner, an organization's owners, and anyone with admin there. Never the change's
  author. The thread's subject is the pull request, where **Approve and run** is, so several workflows
  or pushes are one line; a run of no pull request is its own. Once someone approves it, or
  the pull request closes, the line no longer waits for anyone.

### Logs

The runner masks every secret value (and `::add-mask::` values) before log bytes leave it.
While a job runs, its log arrives in parts: read them with `…/actions/jobs/<id>/logs/live?after=`.
Once the job is done, `…/actions/jobs/<id>/logs` is the whole log, up to 64 MiB, with a line saying
so if the runner cut it. `…/actions/runs/<id>/logs` is a ZIP of a run's job logs, for runs of up
to 8 jobs.

A job's log is kept 90 days, as on GitHub. A
repository can shorten that with `PUT …/actions/permissions/artifact-and-log-retention`
`{"days"}`, which also caps new artifacts' `retention-days`. After that the log answers `410`,
the job says when it expired (`log.expired_at`), and the check run keeps its conclusion, title,
summary and annotations ([Data retention](../selfhost/retention.md)).

### Secrets

Write-only, for a repository or for an organization's repositories: GitHub's sealed-box protocol
(`actions/secrets/public-key`, then `encrypted_value`), as the only way in. Values go only to the runner for the
run. A run gets its organization's secrets on the same terms as its repository's own, and the repository's wins
a name both have.

**Pull requests from forks get no secrets**, as on GitHub: a pull request whose head is in
another repository runs code its author controls, so its run sees an empty `secrets` context
and a read-only `GITHUB_TOKEN` (every permission it asks for, at most read). Pull requests from a branch of the same
repository get the secrets as usual. Agents that need secrets for a fork's change: push it to a
branch here (a writer can) and open the pull request from that.

**A workflow file nobody trusted wrote gets none either.** A run gets the repository's secrets, and the
token its workflow's `permissions:` asks for, when either holds:

- its workflow file is the same as the default branch's, as that stands when the run starts;
- whoever pushed the commit could have changed that file, with the credential they pushed it with: a
  role that writes, [paths](../api/auth.md#path-grants) that take the file in, and `workflows: write` if
  it was a fine-grained token. A job's own token never could.

Otherwise the run starts all the same, with an empty `secrets` context and a read-only `GITHUB_TOKEN`,
and its page says why: `Its workflow file isn't the default branch's, and whoever pushed the commit may
not change workflows, so it runs without the repository's secrets and with a read-only token.` (the API's
`no_secrets`). To give it them, merge the workflow into the default branch, or have someone who may
change workflows push the commit.

This holds however the file came to be there: an old commit of the default branch, one in the middle of
somebody's push, a tag. Each run is judged by its own workflow file, so one push can start some with
secrets and some without. A run by hand (`workflow_dispatch`) and a re-run are judged by whoever pushed
the commit, not by who started them. `schedule`, `issues` and the other events that run the default
branch's own workflow have the secrets, and so does a merge queue's group, whose every change
whoever queued it could merge.

**A commit githost makes on top of someone's work is held to their limits too.** An applied suggestion,
or a file written to a branch that's there through the API or a page here, still carries what was under
it. So when its author applies a change to a head someone more limited brought, its runs get what that
head's would, however many such commits follow. Pushing the commit with git is different: whoever pushes
it answers for all of it. So does whoever merges it into the default branch.

**A proposal is judged on all it changes.** A writer limited to some folders may propose any change with
a push to `refs/for/<branch>`. When it changes something outside their folders that isn't as it is on the
default branch, none of its runs gets secrets, since its jobs would run that change. One that stays
inside them runs as their branch would.

A workflow the default branch has may still run scripts and actions the commit changed: what a writer
pushes to a branch, its jobs run with the repository's secrets, as on GitHub. Keep a secret from some of
your writers by keeping it out of this repository.

### Runs that wait for approval

As GitHub does by default, **a pull request from a fork whose author can't write here waits for
approval** before anything runs. githost reads the workflow files and makes the runs, and holds
them. Each held run is `completed` / `action_required` with one check, "Approval
required" (`action_required`), so the pull request shows it and required checks stay unmet. No job
starts and no secrets or token go out.

- **Who waits** is decided live, each time a run registers (every push to the pull request), from
  the author's access to this repository as the repository itself knows it: its owner and its direct
  grants of write, maintain or admin. A writer who loses write waits from their next push on. The
  pull request's `author_association` (as of its opening) doesn't decide. A writer only through an
  organization or a team waits too, since the repository doesn't see memberships. That's safe; it asks
  more often than needed.
- **Approving** takes write access (`actions:write`) that isn't limited to some paths: **Approve and run** on the run's page or next
  to the check on the pull request, or `POST /repos/{owner}/{repo}/actions/runs/{run_id}/approve`. The
  run then runs as its next attempt, with no secrets and a read-only
  `GITHUB_TOKEN`. Its re-runs stay that way. Readers get 403 and outsiders 404; approving it again gets 409 while it
  waits to start, and 403 after.
- **What counts as a fork**: a pull request whose head is in another repository, as collab's
  `pull_request` events say (`pull_request.head.repo` with `fork: true`, or another `full_name`).
  `head.repo: null` (the fork has since been deleted) still counts as a fork. An event without
  `head.repo` counts as the same repository, so this relies on collab's events carrying it for
  forks; the fork checks in tests/api pin that shape.
- **On record**: the run's `approved_by` and `approved_at` (ours), and a `workflow_run` event with
  action `approved` whose actor is the approver. A re-run of a held run is refused (403), so every
  run that went ahead from a fork was approved by someone.

### Limits

At most 256 jobs a run, 1000 steps a job, 100 secrets (48 KiB each) a repository, and 1000
statuses and 1000 check runs a commit. Lists page at 100. Every request does a fixed amount of
work, whatever the history.

Job timeouts are capped at 360 minutes, as on GitHub: a larger `timeout-minutes` counts as 360,
and the job's log says so in a line.

A job also ends `failed` when the runner's own work, such as checking out or restoring a cache, makes no
progress for 20 minutes. Its page and check run name the step and say to re-run it. A `run:` step that's
quiet isn't cut off: only its own time limit ends it.

A push to `ended/…`, where an agent's unfinished work is saved when it's stopped, starts no run.

A push starts runs for its default branch and at most 20 other branches. If it pushes more than 3
tags, it starts none for tags, as GitHub does. Every ref still updates.

An account runs at most 20 jobs at once, across all the repositories it pays for. More than that is
never refused: each waits as `queued`, its page says it's waiting for a place, and it starts as
another job's container stops. A site administrator can
[change the number](../selfhost/deploy.md). A job waiting for approval, for its group or for the jobs it needs
holds no place.
