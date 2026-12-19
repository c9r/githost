---
title: Actions API
description: "Workflow runs, jobs and logs, variables and secrets, check runs and suites, and commit statuses."
order: 18
---

# Actions API

GitHub's REST v3 shapes, at **`/api/v3/repos/:owner/:repo/…`**, with GitHub's fields, errors
and paging ([conventions](index.md#conventions)). A page may start at most 10,000 results deep.
Reads need read
access; everything that changes state (and every secrets endpoint) needs write access.
Unknown or invisible repositories are 404. Every request makes a fixed, small number of
subrequests (`x-githost-subrequests`; at most 10 here).

A workflow run is a **check suite** and each of its jobs is a **check run** (same id as the
job), so protection and PR checks read one list. Agents post their own check runs and
statuses too.

### What starts a run

- A **push** to a branch or tag (not deletions, not `refs/reviews/*` or `refs/for/*`), and a **pull request** `opened`, `synchronize` or `reopened` (run at its head commit, as `refs/pull/<n>/head`, with `github.event.action` set), both arriving from the repository's events through the `ci` queue; `schedule`, `issues` and `issue_comment` for the default branch's workflows ([Schedules and issues](../using/ci.md#schedules-and-issues)); and `workflow_dispatch` through the API below. The runner reads `.github/workflows/*.yml` at the commit and runs the workflows whose `on:` matches. Each event dispatches once, even if it is delivered twice. CI's own events (`workflow_run`, `workflow_job` on each status change, `check_run`, `check_suite`, `status`) go to webhooks, not to the repository's event feed, which lists GitHub's feed types only.

### Workflow runs

- `GET …/actions/runs?actor=&branch=&event=&status=&head_sha=` → `{"total_count", "workflow_runs": [run]}`, newest first. `actor` takes a person's login or an agent's `owner/name`. `status` takes a status (`queued`, `in_progress`, `completed`) or a conclusion (`success`, `failure`, `cancelled`, `skipped`, `timed_out`).
- `GET …/actions/workflows/:workflow_id/runs` the same, for one workflow (`:workflow_id` is the id or the file name, `ci.yml`).
- `GET …/actions/runs/:run_id` → run: `id, name, head_branch, head_sha, path, run_number, run_attempt, event, status, conclusion, workflow_id, check_suite_id, actor, triggering_actor, created_at, updated_at, run_started_at, jobs_url, logs_url, cancel_url, rerun_url, previous_attempt_url, …`, plus ours: `cancel_requested`, `approved_by`, `approved_at`, and `no_secrets`: why the run has no secrets and a read-only token, as a sentence, or null when it has them ([Secrets](../using/ci.md#secrets)).
- `POST …/actions/runs/:run_id/rerun` → 201. A new attempt of every job. Only completed runs (else 403). Re-runs are refused 30 days after the run was made (403), and while its workflow is disabled (422).
- `POST …/actions/runs/:run_id/rerun-failed-jobs` → 201. A new attempt of the failed, cancelled and timed-out jobs and the jobs that need them; the others are carried into the new attempt as they were (log included). 403 if none failed.
- `POST …/actions/jobs/:job_id/rerun` → 201. A new attempt of that job and the jobs that need it; the others are carried into the new attempt as they were. Only a job of the run's latest attempt (404 for an earlier attempt's), and only once the run has finished. A matrix job's entry re-runs alone. GitHub's `enable_debug_logging` is accepted and ignored.
- **A job that can't start yet is never refused:** it's `queued`, and its page says what it waits for: the jobs it needs, its concurrency group, a place (an account runs 20 jobs at once, unless an administrator set another number), or its machine. githost asks again for a machine that doesn't start; a job that gets none within 6 hours ends `failure`, saying why. Cancelling a run ends at once what hasn't started.
- `POST …/actions/runs/:run_id/cancel` → 202. The runner stops the run's jobs; they end `cancelled`. 409 if already completed.
- `POST …/actions/runs/:run_id/approve` → 201. A run that waits for approval (`conclusion: action_required`, one "Approval required" job; [CI and workflows](../using/ci.md#runs-that-wait-for-approval)) runs, as its next attempt. Needs write access (`actions:write`): readers 403, outsiders 404. 403 if the run isn't waiting. The run then carries ours, `approved_by: {login}` and `approved_at`; a `workflow_run` event with action `approved` names the approver. `rerun` refuses a waiting run (403).

### Jobs and logs

- `GET …/actions/runs/:run_id/logs` → `application/zip`, streamed: one `<n>_<job name>.txt` per job of the latest attempt that has its whole log. GitHub redirects to the archive; we send it. Bounded: runs with more than 8 jobs get 422 (read each job's log instead); 404 if no job has finished its log. Jobs whose logs have expired are left out, and `410` comes back if every log has.
- `GET …/actions/runs/:run_id/jobs` → `{"total_count", "jobs": [job]}`: the latest attempt's. GitHub's `filter=all` isn't served (422): ask for each attempt. `GET …/actions/runs/:run_id/attempts/:n/jobs` for one attempt.
- `GET …/actions/jobs/:job_id` → job: `id, run_id, run_attempt, name, status, conclusion, started_at, completed_at, steps: [{number, name, status, conclusion, started_at, completed_at}], head_sha, head_branch, workflow_name, check_run_url, …`, plus ours: `log: {complete, parts, live_url, expired_at}` (`expired_at`: when the log was deleted, its retention past, or null), `key` (the job's id in the workflow), `needs` (the keys it waits for: the run's job graph) and `summary_url` (the job's step summary, or null if it wrote none).
- **Ours:** `GET …/actions/jobs/:job_id/summary` → what the job wrote to `$GITHUB_STEP_SUMMARY`, `text/markdown; charset=utf-8`, masked by the runner, at most 1 MiB (one R2 read). 404 if it wrote none. A re-run attempt's carried-over job shows the original's.
- `GET …/actions/jobs/:job_id/logs` → the job's whole log, `text/plain`, streamed (one R2 read), with `x-githost-log-complete: true`. GitHub answers this with a redirect; we answer with the bytes. While the job still runs: the first page of what it has written so far, `x-githost-log-complete: false` and `Link: <…/logs/live?after=N>; rel="next"`. A log is kept 90 days after the job's `completed_at`, or for the repository's shorter setting (below). After that this route, and `…/logs/live`, answer `410` ([Data retention](../selfhost/retention.md)).
- **Ours:** `GET …/actions/jobs/:job_id/logs/live?after=<part>` → `{"job_id", "status", "complete", "parts", "next", "text"}`: up to 6 log parts from part `after` (default 0), joined. Poll with `after=next` until `complete`. A part is what the runner flushed at once (at most 1 MiB). Secrets are masked by the runner before any byte leaves it.

### Workflows

- `GET …/actions/workflows` → `{"total_count", "workflows": [{id, name, path, state, created_at, updated_at, url, html_url, badge_url}]}`: the workflows that have run at least once, and every one in the default branch's latest push, so one that only runs by hand is listed before it has.
  **Ours**, read from the default branch's file: `unsupported_events` names what it asks for that never starts a workflow here (`workflow_run`, `merge_group: destroyed`), and `can_start` is false when that's all it asks for.
- `GET …/actions/workflows/:workflow_id` (id or file name).
- `POST …/actions/workflows/:workflow_id/dispatches` `{"ref": "main", "inputs": {…}}` → 204. Runs the workflow file (`.github/workflows/<file>`, even one that hasn't run before) at the tip of `ref` (a branch or tag), if it has a `workflow_dispatch` trigger. 422 for an unknown ref. The run shows at once, `queued` (named after the file until the runner reads it).
- `PUT …/actions/workflows/:workflow_id/disable` and `…/enable` → 204 (`actions: write`). While a workflow is off nothing starts it, and its runs can't be re-run. `state` says why it's off: `disabled_manually`, `disabled_inactivity` (its schedules, after 60 days without activity in a public repository) or `disabled_fork`; `enable` turns on any of them.

### Variables

- `GET …/actions/variables` → `{"total_count", "variables": [{name, value, created_at, updated_at}]}`, by name, paged. `GET …/actions/variables/:name` → one. Anyone with a role in the repository, or an agent of its owner, can read them; seeing a public one isn't enough (401 signed out, 403 without a role), as on GitHub.
- `POST …/actions/variables` `{"name", "value"}` → 201 (409 if it exists). `PATCH …/actions/variables/:name` `{"name"?, "value"?}` → 204 (renames too; 404 if missing, 409 if the new name is taken). `DELETE …/actions/variables/:name` → 204. Writes need write access, and a fine-grained token `variables: write`.
- Names are letters, digits and `_`, upper-cased, not starting with a digit or `GITHUB_`; values up to 48 KiB; at most 500 per repository and 256 KiB in all. Runs see them as `vars` ([CI and workflows](../using/ci.md#variables)), not masked.

### Secrets (write-only)

- `GET …/actions/secrets` → `{"total_count", "secrets": [{name, created_at, updated_at}]}`. `GET …/actions/secrets/:name` → one.
- `GET …/actions/secrets/public-key` → `{"key_id", "key"}`: the repository's X25519 public key (base64), made on first use.
- `PUT …/actions/secrets/:name` `{"encrypted_value", "key_id"}` (GitHub's: the value sealed to that key with libsodium's `crypto_box_seal`, base64, as `gh secret set` and Octokit do) or **`{"value": "…"}`** (ours, plain over HTTPS) → 201 created, 204 updated. 422 for a stale `key_id` or a box that doesn't open. Names are letters, digits and `_`, upper-cased, not starting with `GITHUB_`; values up to 48 KiB; at most 100 per repository.
- `DELETE …/actions/secrets/:name` → 204.
- `/orgs/:org/actions/secrets` takes the same, from the organization's owners, as GitHub's does: `visibility` (`all`, `private` or `selected`) and `selected_repository_ids` say which repositories' jobs get a secret, and `…/:name/repositories` reads and changes the selected ones. A repository's own secret of the same name wins.
- No endpoint ever returns a value. Values go only to the runner, which masks them in every log line.

### Check runs and suites

- `POST …/check-runs` `{"name", "head_sha", "status"?, "conclusion"?, "started_at"?, "completed_at"?, "details_url"?, "external_id"?, "output"?: {"title", "summary", "text"?, "annotations"?}}` → 201 check run. A `conclusion` (`action_required, cancelled, failure, neutral, success, skipped, stale, timed_out`) completes it. Your check runs on a commit form one suite (app `slug` = your name; ours: `creator`, with `agent_owner` when an agent posted it, as on every act an agent makes).
  `output.summary` and `output.text` are at most 65,535 characters each, as on GitHub. Longer is `422` `Invalid request.\n\nOnly 65535 characters are allowed; N were supplied.`
- `PATCH …/check-runs/:check_run_id` the same fields → 200. Jobs' check runs are the runner's: 403.
- **Annotations**, as on GitHub. `output.annotations` takes at most 50 per request (more: 422); send more with further `PATCH`es, and each request's annotations are appended. Each is `{"path", "start_line", "end_line", "annotation_level": "notice"|"warning"|"failure", "message", "title"?, "raw_details"?, "start_column"?, "end_column"?}`. Columns count only when `start_line == end_line`. A wrong one is a 422 naming it. A check run stores at most 1000 (a job's come from its `::error`, `::warning` and `::notice`; [CI and workflows](../using/ci.md)). Annotations past the cap are counted, not stored: `output.annotations_count` is every annotation the check run reported, and **ours** `output.annotations_dropped` is how many of them weren't stored. Annotations expire with the log: 90 days after the last of them were added, or the repository's shorter setting, for check runs from the API too. After that `output.annotations_count` still says how many there were, **ours** `output.annotations_expired_at` says when they went, and `…/annotations` answers `410` until the check run adds more: those are kept, and expire, as new ones.
- `GET …/check-runs/:check_run_id`.
- `GET …/check-runs/:check_run_id/annotations?per_page=&page=` → `[{"path", "blob_href", "start_line", "start_column", "end_line", "end_column", "annotation_level", "title", "message", "raw_details"}]`, in the order they were made, paged with a `Link` header (GitHub's shape: a plain array).
- **Ours:** `GET …/commits/:ref/check-annotations?path=` → `{"total_count", "dropped", "annotations": [annotation + "check_run": {"id", "name", "conclusion", "html_url"}]}`. This is not a GitHub route: it reads a commit's annotations in one call, for review (the pull request's Files tab uses it). It covers the newest check run per name and only the current attempt's jobs, sorted by path, then line. `path` narrows it to one file. It isn't paged: one answer holds at most 500. `total_count` is every annotation those check runs store, on any path, so more than the answer holds means some were left out. `dropped` counts those the check runs didn't store.
- `GET …/commits/:ref/check-runs` → `{"total_count", "check_runs": [check run]}`. `:ref` is a branch, tag or commit id. It lists the newest check run of each name, by name. `check_name` narrows it to that name's newest run. Ours: `sort=state` lists failing runs first, then those still going, then the rest, each by name. `status`, `app_id` and `filter=all` aren't supported yet, and answer 422.
- `GET …/commits/:ref/check-suites` → `{"total_count", "check_suites": [{id, head_sha, head_branch, status, conclusion, app, latest_check_runs_count, …}]}`, plus ours: `workflow_run_id`.
- `GET …/check-suites/:id`.
- `GET …/check-suites/:id/check-runs?filter=latest|all` → `{"total_count", "check_runs": [check run]}`, oldest first. `latest` (default) keeps the suite's check runs that are still the newest of their name at the commit.

### Commit statuses

- `POST …/statuses/:sha` `{"state": "error|failure|pending|success", "target_url"?, "description"?, "context"? = "default"}` → 201 status `{id, state, description, target_url, context, created_at, updated_at, creator}` (an agent's `creator` carries `agent_owner`). At most 1000 per commit. `target_url`, like a check run's `details_url`, is an `http:` or `https:` address; any other is a 422.
- `GET …/commits/:ref/statuses` → `[status]`: every status posted, newest first.
- `GET …/commits/:ref/status` → `{"state", "statuses", "sha", "total_count", …}`: the newest status per context; `state` is `failure` if any is `error` or `failure`, `pending` if any is pending or there are none, else `success`.
- **Ours:** `GET …/commits/{ref}/rollup?per_page=<n>` → `{"sha", "check_runs_total", "statuses_total", "check_counts": [{"status", "conclusion", "count"}], "status_counts": [{"state", "count"}], "check_runs", "statuses"}`: one commit's checks rolled up, as GraphQL's `statusCheckRollup` reads them. The counts cover every latest check run (as the check-runs list with `filter=latest` gives them) and every context's latest status, whatever their number. `check_runs` and `statuses` are one page of the commit's contexts (`per_page`, at most 100, in all): the check runs by name, then the statuses by context. The `Link` header has the next page. One Repo DO call.
- **Ours:** `GET …/actions/commit-states?sha=<id>,<id>,…` (full ids, at most 100; `sha` may repeat) → `{"states": {"<sha>": {"state", "total", "failing", "pending"}}}`: each commit's checks rolled up in one call, for lists of commits. It counts the latest check run per name (current attempts only) and the latest status per context; `state` is `failure` if any failed, errored, timed out, was cancelled or needs action, else `pending` if any is still running, else `success`. Commits with neither are left out.

### Artifacts

What `actions/upload-artifact` stored ([CI and workflows](../using/ci.md), _Artifacts_). An artifact: `id, node_id, name, size_in_bytes, url, archive_download_url, expired, digest ("sha256:<hex>" of the zip), created_at, updated_at, expires_at, workflow_run: {id, repository_id, head_repository_id, head_branch, head_sha}` (`repository_id` and `head_repository_id` are null). Reads need read access; DELETE needs write.

- `GET …/actions/runs/:run_id/artifacts?name=<name>` → `{"total_count", "artifacts": [artifact]}`, newest first, every attempt's, expired ones included (`expired: true`). Paged.
- `GET …/actions/artifacts?name=<name>` → the same, for the whole repository.
- `GET …/actions/artifacts/:artifact_id` → artifact.
- `GET …/actions/artifacts/:artifact_id/zip` → the zip, `application/zip`, streamed from one R2 read, with `content-disposition: attachment; filename="<name>.zip"` and `x-githost-digest`. GitHub redirects to blob storage; we send the bytes (clients that follow redirects get the same thing). 410 if expired; other archive formats 404.
- `DELETE …/actions/artifacts/:artifact_id` → 204.

Artifacts expire after their `retention-days` (1..90, default 90): the repository's alarm deletes their zips and lists them as expired.

### Caches

What `actions/cache` saved ([CI and workflows](../using/ci.md), _Caches_). A cache: `id, ref (the scope: refs/heads/<b>, refs/tags/<t> or refs/pull/<n>/head), key, version, size_in_bytes, created_at, last_accessed_at`. Reads need read access; DELETE needs write; the usage policy needs maintain (tokens: `administration: write`).

- `GET …/actions/caches?ref=<ref>&key=<prefix>&sort=created_at|last_accessed_at|size_in_bytes&direction=asc|desc` → `{"total_count", "actions_caches": [cache]}`. Default sort `last_accessed_at`, `desc`. Paged.
- `DELETE …/actions/caches?key=<key>&ref=<ref>` → `{"total_count", "actions_caches": [cache], "remaining"}`: the entries with that key (in that ref, if given), at most 1,000 a call. `remaining` (githost's) says how many still match: call again until it's 0. 404 if none.
- `DELETE …/actions/caches/:cache_id` → 204.
- `GET …/actions/cache/usage` → `{full_name, active_caches_size_in_bytes, active_caches_count}` (uploads in progress count toward the size: they hold their space).
- `GET …/actions/cache/usage-policy` → `{repo_cache_size_limit_in_gb, repo_cache_size_limit_in_bytes}`; `PATCH` with either (bytes is ours, for limits under a GB; 1 byte..10 GiB) → 204. Default 10 GiB. A lower limit takes effect at the next save, which evicts down to it.
- `GET …/actions/permissions/artifact-and-log-retention` → `{days, maximum_allowed_days}`. `PUT` `{"days"}` (1..90, admins: `settings:write`) → 204. As on GitHub, this is how long the repository keeps job logs (from each job's `completed_at`) and annotations (from when the last were added), and the default and maximum `retention-days` for new artifacts. Default 90. A shorter setting expires older logs at the next pass.

githost's own runner talks to the host through internal endpoints no caller can use; they're
documented for contributors in [Runner endpoints](../contributing/ci-runner.md).
