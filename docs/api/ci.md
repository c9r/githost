---
title: "Actions, checks and statuses"
description: "Workflow runs, jobs and logs, variables and secrets, check runs and suites, and commit statuses."
order: 10
---

# Actions, checks and statuses (CI)

GitHub's REST v3 shapes, at **`/api/v3/repos/:owner/:repo/…`** (the GitHub Enterprise base
path, so `gh` with `GH_HOST` and Octokit with `baseUrl: "<host>/api/v3"` work). Acceptance
repositories are `acceptance/<name>`. Unlike `/api/*` above: snake_case fields, ISO 8601 times
(`2026-12-09T14:28:00Z`), errors `{"message", "documentation_url"}`, and lists take `per_page`
(default 30, at most 100) and `page`, with a `Link` header (`next`, `last`, `first`, `prev`);
a page may start at most 10,000 results deep. Same credentials as `/api/*`. Reads need read
access; everything that changes state (and every secrets endpoint) needs write access.
Unknown or invisible repositories are 404. Every request makes a fixed, small number of
subrequests (`x-githost-subrequests`; at most 10 here).

A workflow run is a **check suite** and each of its jobs is a **check run** (same id as the
job), so protection and PR checks read one list. Agents post their own check runs and
statuses too.

### What starts a run
- A **push** to a branch or tag (not deletions, not `refs/reviews/*` or `refs/for/*`), and a **pull request** `opened`, `synchronize` or `reopened` (run at its head commit, as `refs/pull/<n>/head`, with `github.event.action` set), both arriving from the repository's events through the `ci` queue; and `workflow_dispatch` through the API below. The runner reads `.github/workflows/*.yml` at the commit and runs the workflows whose `on:` matches. Each event dispatches once, even if it is delivered twice. CI's own events (`workflow_run`, `workflow_job` on each status change, `check_run`, `check_suite`, `status`) go to webhooks and the event feed.

### Workflow runs
- `GET …/actions/runs?actor=&branch=&event=&status=&head_sha=` → `{"total_count", "workflow_runs": [run]}`, newest first. `status` takes a status (`queued`, `in_progress`, `completed`) or a conclusion (`success`, `failure`, `cancelled`, `skipped`, `timed_out`).
- `GET …/actions/workflows/:workflow_id/runs` the same, for one workflow (`:workflow_id` is the id or the file name, `ci.yml`).
- `GET …/actions/runs/:run_id` → run: `id, name, head_branch, head_sha, path, run_number, run_attempt, event, status, conclusion, workflow_id, check_suite_id, actor, triggering_actor, created_at, updated_at, run_started_at, jobs_url, logs_url, cancel_url, rerun_url, previous_attempt_url, …`, plus ours: `cancel_requested`, `approved_by`, `approved_at`, and `no_secrets`: why the run has no secrets and a read-only token, as a sentence, or null when it has them ([Secrets](../using/ci.md#secrets)).
- `POST …/actions/runs/:run_id/rerun` → 201. A new attempt of every job. Only completed runs (else 403).
- `POST …/actions/runs/:run_id/rerun-failed-jobs` → 201. A new attempt of the failed, cancelled and timed-out jobs and the jobs that need them; the others are carried into the new attempt as they were (log included). 403 if none failed.
- **When no runner is up** (starting, down, refusing), dispatches, re-runs and runs triggered by pushes and pull requests are not refused: the run is `queued` and its JSON says so in ours, `waiting_for_runner: {tries, next_try_at, last_error}` (null once a runner has taken it). The repository retries with backoff (15 s, 30 s, 1 min, 2 min, then every 5 min, a few runs per try); a run no runner takes within 6 hours ends `failure` with a `(runner)` job whose output says why. Cancelling a run no runner has taken ends it at once.
- `POST …/actions/runs/:run_id/cancel` → 202. The runner stops the run's jobs; they end `cancelled`. 409 if already completed.
- `POST …/actions/runs/:run_id/approve` → 201. A run from a fork that waits for approval (`conclusion: action_required`, one "Approval required" job; [CI and workflows](../using/ci.md#approval-for-runs-from-forks)) runs, in the same attempt. Needs write access (`actions:write`): readers 403, outsiders 404. 403 if the run isn't waiting. The run then carries ours, `approved_by: {login}` and `approved_at`; a `workflow_run` event with action `approved` names the approver. `rerun` refuses a waiting run (403).

### Jobs and logs
- `GET …/actions/runs/:run_id/logs` → `application/zip`, streamed: one `<n>_<job name>.txt` per job of the latest attempt that has its whole log. GitHub redirects to the archive; we send it. Bounded: runs with more than 8 jobs get 422 (read each job's log instead); 404 if no job has finished its log. Jobs whose logs have expired are left out, and `410` comes back if every log has.
- `GET …/actions/runs/:run_id/jobs?filter=latest|all` → `{"total_count", "jobs": [job]}` (latest attempt by default). `GET …/actions/runs/:run_id/attempts/:n/jobs` for one attempt.
- `GET …/actions/jobs/:job_id` → job: `id, run_id, run_attempt, name, status, conclusion, started_at, completed_at, steps: [{number, name, status, conclusion, started_at, completed_at}], head_sha, head_branch, workflow_name, check_run_url, …`, plus ours: `log: {complete, parts, live_url, expired_at}` (`expired_at`: when the log was deleted, its retention past, or null), `key` (the job's id in the workflow), `needs` (the keys it waits for: the run's job graph) and `summary_url` (the job's step summary, or null if it wrote none).
- **Ours:** `GET …/actions/jobs/:job_id/summary` → what the job wrote to `$GITHUB_STEP_SUMMARY`, `text/markdown; charset=utf-8`, masked by the runner, at most 1 MiB (one R2 read). 404 if it wrote none. A re-run attempt's carried-over job shows the original's.
- `GET …/actions/jobs/:job_id/logs` → the job's whole log, `text/plain`, streamed (one R2 read), with `x-githost-log-complete: true`. GitHub answers this with a redirect; we answer with the bytes. While the job still runs: the first page of what it has written so far, `x-githost-log-complete: false` and `Link: <…/logs/live?after=N>; rel="next"`. A log is kept 90 days after the job's `completed_at`, or for the repository's shorter setting (below). After that this route, and `…/logs/live`, answer `410` ([How long things are kept](../selfhost/retention.md)).
- **Ours:** `GET …/actions/jobs/:job_id/logs/live?after=<part>` → `{"job_id", "status", "complete", "parts", "next", "text"}`: up to 6 log parts from part `after` (default 0), joined. Poll with `after=next` until `complete`. A part is what the runner flushed at once (at most 1 MiB). Secrets are masked by the runner before any byte leaves it.

### Workflows
- `GET …/actions/workflows` → `{"total_count", "workflows": [{id, name, path, state, created_at, updated_at, url, html_url, badge_url}]}`: the workflows that have run at least once.
- `GET …/actions/workflows/:workflow_id` (id or file name).
- `POST …/actions/workflows/:workflow_id/dispatches` `{"ref": "main", "inputs": {…}}` → 204. Runs the workflow file (`.github/workflows/<file>`, even one that hasn't run before) at the tip of `ref` (a branch or tag), if it has a `workflow_dispatch` trigger. 422 for an unknown ref. The run shows at once, `queued` (named after the file until the runner reads it).

### Variables
- `GET …/actions/variables` → `{"total_count", "variables": [{name, value, created_at, updated_at}]}`, by name, paged. `GET …/actions/variables/:name` → one. Readers can read them.
- `POST …/actions/variables` `{"name", "value"}` → 201 (409 if it exists). `PATCH …/actions/variables/:name` `{"name"?, "value"?}` → 204 (renames too; 404 if missing, 409 if the new name is taken). `DELETE …/actions/variables/:name` → 204. Writes need write access (`actions:write`; GitHub's fine-grained tokens call it `variables`, ours `actions`).
- Names are letters, digits and `_`, upper-cased, not starting with a digit or `GITHUB_`; values up to 48 KiB; at most 500 per repository and 256 KiB in all. Runs see them as `vars` ([CI and workflows](../using/ci.md#variables)), not masked.

### Secrets (write-only)
- `GET …/actions/secrets` → `{"total_count", "secrets": [{name, created_at, updated_at}]}`. `GET …/actions/secrets/:name` → one.
- `GET …/actions/secrets/public-key` → `{"key_id", "key"}`: the repository's X25519 public key (base64), made on first use.
- `PUT …/actions/secrets/:name` `{"encrypted_value", "key_id"}` (GitHub's: the value sealed to that key with libsodium's `crypto_box_seal`, base64, as `gh secret set` and Octokit do) or **`{"value": "…"}`** (ours, plain over HTTPS) → 201 created, 204 updated. 422 for a stale `key_id` or a box that doesn't open. Names are letters, digits and `_`, upper-cased, not starting with `GITHUB_`; values up to 48 KiB; at most 100 per repository.
- `DELETE …/actions/secrets/:name` → 204.
- No endpoint ever returns a value. Values go only to the runner, which masks them in every log line.

### Check runs and suites
- `POST …/check-runs` `{"name", "head_sha", "status"?, "conclusion"?, "started_at"?, "completed_at"?, "details_url"?, "external_id"?, "output"?: {"title", "summary", "text"?, "annotations"?}}` → 201 check run. A `conclusion` (`action_required, cancelled, failure, neutral, success, skipped, stale, timed_out`) completes it. Your check runs on a commit form one suite (app `slug` = your name; ours: `creator`).
`output.summary` and `output.text` are at most 65,535 characters each, as on GitHub. 90 days after a check run completes, its `output.text` moves to the archive, along with a job's `steps` if they're over 8 KB ([How long things are kept](../selfhost/retention.md)). `GET` of the check run or job still returns them, read in one R2 get. Lists return `output.text: null` (and `steps: []` for oversized steps), and **ours** `archived_at` says when they moved. Longer is `422` `Invalid request.\n\nOnly 65535 characters are allowed; N were supplied.`
- `PATCH …/check-runs/:check_run_id` the same fields → 200. Jobs' check runs are the runner's: 403.
- **Annotations**, as on GitHub. `output.annotations` takes at most 50 per request (more: 422); send more with further `PATCH`es, and each request's annotations are appended. Each is `{"path", "start_line", "end_line", "annotation_level": "notice"|"warning"|"failure", "message", "title"?, "raw_details"?, "start_column"?, "end_column"?}`. Columns count only when `start_line == end_line`. A wrong one is a 422 naming it. A check run stores at most 1000 (a job's come from its `::error`, `::warning` and `::notice`; [CI and workflows](../using/ci.md)). Annotations past the cap are counted, not stored: `output.annotations_count` is every annotation the check run reported, and **ours** `output.annotations_dropped` is how many of them weren't stored. Annotations expire with the log: 90 days after the check run's `completed_at`, or the repository's shorter setting, for check runs from the API too. After that `output.annotations_count` still says how many there were, **ours** `output.annotations_expired_at` says when they went, and `…/annotations` answers `410`.
- `GET …/check-runs/:check_run_id`.
- `GET …/check-runs/:check_run_id/annotations?per_page=&page=` → `[{"path", "blob_href", "start_line", "start_column", "end_line", "end_column", "annotation_level", "title", "message", "raw_details"}]`, in the order they were made, paged with a `Link` header (GitHub's shape: a plain array).
- **Ours:** `GET …/commits/:ref/check-annotations?path=&per_page=&page=` → `{"total_count", "dropped", "annotations": [annotation + "check_run": {"id", "name", "conclusion", "html_url"}]}`. This is not a GitHub route: it reads a commit's annotations in one call, for review (the pull request's Files tab uses it). It covers the newest check run per name and only the current attempt's jobs, sorted by path, then line. `path` narrows it to one file. It is paged (at most 100 a page, as every list). `dropped` counts those the check runs didn't store.
- `GET …/commits/:ref/check-runs?check_name=&status=&filter=latest|all` → `{"total_count", "check_runs": [check run]}`. `:ref` is a branch, tag or commit id. `latest` (default): the newest check run per name and suite, and only the current attempt's jobs. A job's check run also carries ours: `workflow_run_id`, `workflow_name` (its workflow's name) and `event` (its run's event).
- `GET …/commits/:ref/check-suites` → `{"total_count", "check_suites": [{id, head_sha, head_branch, status, conclusion, app, latest_check_runs_count, …}]}`, plus ours: `workflow_run_id`.
- `GET …/check-suites/:id`, `GET …/check-suites/:id/check-runs`.

### Commit statuses
- `POST …/statuses/:sha` `{"state": "error|failure|pending|success", "target_url"?, "description"?, "context"? = "default"}` → 201 status `{id, state, description, target_url, context, created_at, updated_at, creator}`. At most 1000 per commit.
- `GET …/commits/:ref/statuses` → `[status]`, newest first.
- `GET …/commits/:ref/status` → `{"state", "statuses", "sha", "total_count", …}`: the newest status per context; `state` is `failure` if any is `error` or `failure`, `pending` if any is pending or there are none, else `success`.
- **Ours:** `GET …/actions/commit-states?sha=<id>,<id>,…` (full ids, at most 100; `sha` may repeat) → `{"states": {"<sha>": {"state", "total", "failing", "pending"}}}`: each commit's checks rolled up in one call, for lists of commits. It counts the latest check run per name (current attempts only) and the latest status per context; `state` is `failure` if any failed, errored, timed out, was cancelled or needs action, else `pending` if any is still running, else `success` (or `neutral` when none succeeded). Commits with neither are left out.

### Artifacts
What `actions/upload-artifact` stored ([CI and workflows](../using/ci.md), *Artifacts*). An artifact: `id, node_id, name, size_in_bytes, url, archive_download_url, expired, digest ("sha256:<hex>" of the zip), created_at, updated_at, expires_at, workflow_run: {id, repository_id, head_repository_id, head_branch, head_sha}` (`repository_id` and `head_repository_id` are null). Reads need read access; DELETE needs write.
- `GET …/actions/runs/:run_id/artifacts?name=<name>` → `{"total_count", "artifacts": [artifact]}`, newest first, every attempt's, expired ones included (`expired: true`). Paged.
- `GET …/actions/artifacts?name=<name>` → the same, for the whole repository.
- `GET …/actions/artifacts/:artifact_id` → artifact.
- `GET …/actions/artifacts/:artifact_id/zip` → the zip, `application/zip`, streamed from one R2 read, with `content-disposition: attachment; filename="<name>.zip"` and `x-githost-digest`. GitHub redirects to blob storage; we send the bytes (clients that follow redirects get the same thing). 410 if expired; other archive formats 404.
- `DELETE …/actions/artifacts/:artifact_id` → 204.

Artifacts expire after their `retention-days` (1..90, default 90): the repository's alarm deletes their zips and lists them as expired.

### Caches
What `actions/cache` saved ([CI and workflows](../using/ci.md), *Caches*). A cache: `id, ref (the scope: refs/heads/<b>, refs/tags/<t> or refs/pull/<n>/head), key, version, size_in_bytes, created_at, last_accessed_at`. Reads need read access; DELETE needs write; the usage policy needs maintain (tokens: `administration: write`).
- `GET …/actions/caches?ref=<ref>&key=<prefix>&sort=created_at|last_accessed_at|size_in_bytes&direction=asc|desc` → `{"total_count", "actions_caches": [cache]}`. Default sort `last_accessed_at`, `desc`. Paged.
- `DELETE …/actions/caches?key=<key>&ref=<ref>` → `{"total_count", "actions_caches": [cache]}`: the entries with that key (in that ref, if given), at most 1,000. 404 if none.
- `DELETE …/actions/caches/:cache_id` → 204.
- `GET …/actions/cache/usage` → `{full_name, active_caches_size_in_bytes, active_caches_count}` (uploads in progress count toward the size: they hold their space).
- `GET …/actions/cache/usage-policy` → `{repo_cache_size_limit_in_gb, repo_cache_size_limit_in_bytes}`; `PATCH` with either (bytes is ours, for limits under a GB; 1 byte..10 GiB) → 204. Default 10 GiB. A lower limit takes effect at the next save, which evicts down to it.
- `GET …/actions/permissions/artifact-and-log-retention` → `{days, maximum_allowed_days}`. `PUT` `{"days"}` (1..90, admins: `settings:write`) → 204. As on GitHub, this is how long the repository keeps job logs and annotations (from each job's `completed_at`), and the default and maximum `retention-days` for new artifacts. Default 90. A shorter setting expires older logs at the next pass.

### CI events (ours, for now)
- `GET …/actions/events?after=<seq>` → `[{seq, type, action, actor, at, payload}]`, oldest first, 100 at most: `workflow_run` (`requested`, `in_progress`, `completed`), `workflow_job` (`queued`, `in_progress`, `completed`), `check_run` (`created`, `completed`), `check_suite` (`completed`), `status`, with GitHub's webhook payloads. They move to the repository event feed and webhooks when those carry them. Events are kept 90 days ([How long things are kept](../selfhost/retention.md)). An `after` older than that gets `410` `{message, documentation_url, status}`: some events after it have expired. Read the current state (`GET …/actions/runs`), then start again without `after`.

### The runner's door (internal)
`/internal/ci/*`, behind `x-githost-secret`, is the runner's side of the contract in the program repository (`projects/ci/PLAN.md`): read-only upload-pack for checkout (`/internal/ci/git/:owner/:repo`), run registration, job updates and log parts (each answered `{"cancel"}`), and whole logs. Live parts are stored at `ci/live/<key>/<job>/<n>` in R2 (expired after 7 days by a lifecycle rule), whole logs at `ci/<key>/logs/<job>` (`<key>` is the repository's storage key, `r<id>`). A run whose runner reports nothing for 10 minutes is ended by the repository's alarm: its unfinished jobs fail (or end `cancelled` if a cancel was asked for).

Artifacts and summaries, each call at most 3 subrequests whatever the size:
- `POST /internal/ci/artifacts/:owner/:repo/:job_id` `{"name", "size", "digest", "retentionDays", "overwrite"}` → 201 `{"artifactId", "uploadId", "partSize", "url", "expiresAt"}`, starting an R2 multipart upload at `ci/r<id>/artifacts/<id>.zip` (the repository's storage key). `uploadId` is opaque: it carries the R2 key and upload id with a MAC binding them to this repository, artifact and job, so parts, complete and abort make no Repo DO call; echo it unchanged. 409 `{"error"}` if the name is taken in this attempt (without `overwrite`), the run holds 500 artifacts, or the job isn't in the run's current attempt; 400 for a bad name or size.
- `PUT …/:job_id/:artifact_id/parts/:n` with `x-githost-upload-id` and a body of at most `partSize` (64 MiB) bytes → `{"partNumber", "etag"}`. All parts but the last are `partSize` long; the runner sends them one request at a time.
- `POST …/:job_id/:artifact_id/complete` `{"uploadId", "parts": [{"partNumber", "etag"}]}` → `{"id", "size"}`. The stored size must equal the declared one (else 400, and nothing is kept). With `overwrite`, older artifacts of that name in the run are deleted now.
- `POST …/:job_id/:artifact_id/abort` `{"uploadId"}` → `{"ok": true}`.
- `GET /internal/ci/artifacts/:owner/:repo/runs/:run_id` → `{"artifacts": [{"id", "name", "size", "digest"}]}`: per name, the newest of any attempt, for download-artifact.
- `GET /internal/ci/artifacts/:owner/:repo/zip/:id` → the zip, streamed.
- `PUT /internal/ci/summaries/:owner/:repo/:job_id` (markdown, at most 1 MiB, content-length required) → 201; stored at `ci/r<id>/summaries/<job>`.

**Next:** [GitHub's REST API (v3)](v3.md)
