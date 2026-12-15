// The ci aspect's routes within the repository's object `r<repoId>`: checks, statuses, and the reads
// of workflows, runs and jobs, run control (re-run, cancel), and the runner's side (design/repo.md's
// ci table; logs, artifacts and caches join with their tables).
// Each: can() once (1), then the aspect's own rows in one transaction.
import {
  anonymous,
  dispatch,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const read = [anonymous, principal, job, COLLAB];
const write = [principal, COLLAB];

/** The runner before its jobs exist: its dispatch claims, or api passing them on (S(api, "ci.runner") on them). */
const runner = [dispatch, service(["api"], "ci.runner")];

/** What a run attempt's logs download says it does, latest attempt or a given one. */
const RUN_LOGS_SUMMARY =
  "A run attempt's logs as one ZIP (actions:read), built on the first download: the Repo's claim (1; 404 until every job of the attempt finished, or for a run or attempt the caller can't read), then, for the download that takes the mark, EngineDomain's /logs/zip, which the Container builds reading each job's log through its egress (1), and the Repo's built or release (1); then a 302 to a presigned R2 GET valid 60 s where R2's S3 credentials are set, else the ZIP streamed from one R2 get (1). 202 with Retry-After while another download builds it; 410 once its logs expired.";

/**
 * RepoService's ci routes: a run attempt's logs as one ZIP, and a job's log, read on the caller's
 * claims or uploaded under its dispatch's (each passed on by api).
 */
const CI_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/dispatches/:id/jobs/:jobId(\\d+)/artifacts",
    accepts: runner,
    subrequests: 3,
    summary:
      "Start an artifact upload (the dispatch's claims): the Repo's reserve, with every check (1), R2's createMultipartUpload (1), and the Repo noting its id (1; on a failure, R2's abort in its place). 201 {artifactId, uploadId, partSize, url, expiresAt}.",
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/:repoId(\\d+)/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/parts/:n(\\d+)",
    accepts: runner,
    subrequests: 2,
    summary:
      "One part of an artifact's upload (x-githost-upload-id; part 1..10000, else 400; Content-Length required, else 411; past ARTIFACT_PART, 64 MiB, 413, before any call): the Repo's check that the upload is the artifact's own (1; 403 otherwise), then R2's uploadPart (1). {partNumber, etag}.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/complete",
    accepts: runner,
    subrequests: 3,
    summary:
      "Complete an artifact's upload: {uploadId, parts}: the Repo's check (1), R2's complete (1), the Repo's complete at the size R2 stored (1; 400 for another size than declared). {id, size}.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/abort",
    accepts: runner,
    subrequests: 3,
    summary:
      "Abandon an artifact's upload: {uploadId}: the Repo's check (1), R2's abort (1), the Repo marking it failed (1). 204.",
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/:repoId(\\d+)/dispatches/:id/jobs/:jobId(\\d+)/summary",
    accepts: runner,
    subrequests: 2,
    summary:
      "A job's step summary, markdown (Content-Length required, else 411; past MAX_SUMMARY, 1 MiB, 413, before any call): the Repo's check and note (1), then R2's put (1). 201.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/artifacts/:artifactId(\\d+)/zip",
    accepts: read,
    subrequests: 2,
    summary:
      "An artifact's ZIP (actions:read): the Repo's plan (1; 410 once expired), then R2's get (1), streamed with its Content-Length, at most MAX_ARTIFACT (4 GiB less a part).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/runs/:runId(\\d+)/logs",
    accepts: read,
    subrequests: 4,
    summary: RUN_LOGS_SUMMARY + " The run's latest attempt.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/runs/:runId(\\d+)/attempts/:attempt(\\d+)/logs",
    accepts: read,
    subrequests: 4,
    summary: RUN_LOGS_SUMMARY,
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/:repoId(\\d+)/jobs/:jobId(\\d+)/log",
    accepts: read,
    subrequests: 2,
    summary:
      "A job's whole stored log, streamed raw with its Content-Length (at most LOG_MAX_BYTES, never buffered): the Repo's plan (actions:read; 404 none, 410 expired), then the engine's get.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/dispatches/:id/jobs/:jobId(\\d+)/log/parts/:seq(\\d+)",
    accepts: [dispatch],
    subrequests: 2,
    summary:
      "Live part `seq` of a running job's log (raw bytes; Content-Length required, else 411; past LOG_PART_MAX_BYTES, 1 MiB, 413, before any call): the Repo's part grant for the job, which counts the part, then the engine's put. 204.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/:repoId(\\d+)/dispatches/:id/jobs/:jobId(\\d+)/log",
    accepts: [dispatch],
    subrequests: 3,
    summary:
      "A job's log, uploaded whole (raw bytes; Content-Length required, else 411; past LOG_MAX_BYTES 413, before any call): the Repo's log grant for the job, the engine's put, then the Repo records the size the engine answered. The job, its log `stored`.",
  },
];

const CI_ROUTES: readonly Route[] = [
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/dispatches/:id/workflows",
    accepts: runner,
    subrequests: 1,
    summary:
      "The runner's read of a sent dispatch's workflow files at its commit (that dispatch's claims only): the engine's `workflows`, {files: [{path, content}], truncated}. The commit is the dispatch's own, never the caller's.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/runs",
    accepts: runner,
    subrequests: 1,
    summary:
      "The runner registers the run it made of one of the dispatch's workflows (that dispatch's claims only): {workflowPath, workflowName, jobs: [{key, name, needs?}] (1 to 256), title?}. 201 {runId, runNumber, jobs: [{key, jobId}]}, queued; the same workflow again answers the same run (200). A fork's pull whose author can't write here (one Tenant call, for a fork's dispatch only) holds the run for approval: {jobs: [], cancelled: true}, and the run reads action_required.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/runs/:runId(\\d+)/concurrency",
    accepts: runner,
    subrequests: 0,
    summary:
      "The runner asks again about a run of this dispatch its registration left pending in its `concurrency:` group (that dispatch's claims only): {state: running | pending | cancelled}; cancelled when it was replaced or cancelled, which ended it already.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/concurrency",
    accepts: runner,
    subrequests: 0,
    summary:
      "A job of this dispatch takes its place in its `concurrency:` group before it starts, {group, cancelInProgress?} (a group of at most 400 characters), or asks again with {}: {state: running | pending | cancelled}. A pending one there is replaced, ended cancelled; cancel-in-progress marks the running one, whose next report hears cancel; a job in its own run's group is cancelled at once.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)",
    accepts: runner,
    subrequests: 1,
    summary:
      "The runner reports one of its dispatch's jobs (that dispatch's claims only): {status, conclusion?, startedAt?, completedAt?, steps?}. Settles the job's run. {cancel, token?}: stop when cancel; while the job runs, token is its own claims (its GITHUB_TOKEN).",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/log",
    accepts: runner,
    subrequests: 0,
    summary:
      "The grant the runner uploads a job's log under (that dispatch's claims only): {grant, scope, key, maxBytes}, a `log` grant that writes only `ci/<repo>/logs/<job id>`, for ten minutes. RepoService's POST /ci/:repoId/dispatches/:id/jobs/:jobId/log (ci-service.ts) takes it, with the bytes, to EngineService /logs/put.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/log/parts/:seq(\\d+)",
    accepts: runner,
    subrequests: 0,
    summary:
      "The grant the runner uploads live part `seq` of a running job's log under (that dispatch's claims only; 409 once the job's whole log is stored or its attempt was superseded; 422 for seq at or past MAX_LOG_PARTS, 1000): {grant, scope, key, maxBytes}, a `log` grant that writes only `ci/<repo>/logs/<job id>/parts/<seq>`. The part is counted first (log_parts), so readers name it at once. RepoService's POST /ci/:repoId/dispatches/:id/jobs/:jobId/log/parts/:seq takes it, with the bytes, to EngineService /logs/put.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/log/stored",
    accepts: runner,
    subrequests: 0,
    summary:
      "That a job's log is stored (that dispatch's claims only): {bytes}, as the engine answered the put; RepoService's log upload calls it after the put, so the size is the engine's. The job, its log now `stored` with logExpiresAt.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts",
    accepts: runner,
    subrequests: 1,
    summary:
      "Reserve an artifact for a job of the dispatch's run's current attempt (else 409), main's artifactCreate: {name, size, digest?, retentionDays?, overwrite?}. The name 1..255 characters without \" : < > | * ? \\ / or line breaks, the size 1..MAX_ARTIFACT (4 GiB less a part), the retention 1 day or more (capped at the repository's), else 400; then the owner's storage plan, the Tenant's reserve (1; 403 past it, before anything is written); then at most MAX_RUN_ARTIFACTS (500) a run (409) and no ready artifact of the attempt by the name unless overwrite (409). Ci.ArtifactStarted: its id, run, R2 key, expiry, and ARTIFACT_PART (64 MiB).",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/upload",
    accepts: runner,
    subrequests: 0,
    summary:
      "Note the R2 multipart upload RepoService started for an uploading artifact of the job: {uploadId}; 409 when it has one already. Ci.ArtifactUpload.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/upload",
    accepts: runner,
    subrequests: 0,
    summary:
      "The open upload of an uploading artifact of the job, ?uploadId= its own (else 403), which RepoService puts a part to: Ci.ArtifactUpload. 404 for no such upload.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/complete",
    accepts: runner,
    subrequests: 0,
    summary:
      "R2 completed the artifact's upload: {uploadId, size}, the size R2 stored. Another size than declared fails it (400), as does a ready artifact of the attempt by the name another job finished first without overwrite (409); a failed one's bytes are queued for deletion. Else ready, the owner's storage settled, and what it overwrites deleted. {id, size}.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/artifacts/:artifactId(\\d+)/abort",
    accepts: runner,
    subrequests: 0,
    summary:
      "RepoService aborted the artifact's upload: {uploadId}; the artifact failed, never listed. 204.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/dispatches/:id/jobs/:jobId(\\d+)/summary",
    accepts: runner,
    subrequests: 0,
    summary:
      "Note a job's step summary (the dispatch's job of its run's current attempt, else 409): {bytes}, at most MAX_SUMMARY (1 MiB, else 413). {key}, where RepoService puts it.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/artifacts",
    accepts: read,
    subrequests: 1,
    summary:
      "Ready and expired artifacts, newest first (actions:read): ?run=<id> one run's (404 for none), ?name=, ?per_page= (30, at most 100), ?page=. {total, artifacts: Ci.ArtifactVal[]}.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/artifacts/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "One artifact, ready or expired (actions:read): Ci.ArtifactVal; 404 otherwise.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/artifacts/:id(\\d+)/zip",
    accepts: read,
    subrequests: 1,
    summary:
      "Where a ready artifact's bytes are, for RepoService's one R2 get (actions:read): {key, name, size}; 410 once expired, 404 for none.",
  },
  {
    aspect: "ci",
    method: "DELETE",
    path: "/ci/artifacts/:id(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Delete an artifact (actions:write): gone from the API at once, its bytes queued for deletion and the owner's storage given back. 204; 404 for none.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/checks",
    accepts: write,
    subrequests: 1,
    summary:
      "Report a check run at a commit (checks:write): {name, headOid, status?, conclusion?, detailsUrl?, externalId?, startedAt?, completedAt?, output?}. 201 with Ci.CheckVal. A conclusion completes it. output.annotations: at most 50 (else 422), each checked (422), stored up to 1000 per check run and counted past it.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/suites/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "One check suite (checks:read through allows()): its status, conclusion and check count from its checks, GitHub's precedence. 404 none.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/suites",
    accepts: read,
    subrequests: 1,
    summary:
      "A commit's check suites, oldest first, at most MAX_COMMIT_SUITES (100) (checks:read through allows()).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/checks/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "One check run (checks:read).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/checks/:id(\\d+)/annotations",
    accepts: read,
    subrequests: 1,
    summary:
      "A check run's stored annotations in the order they were made (checks:read): Ci.CheckAnnotations, a page by `cursor` and `limit` (at most 100) with the check run's commit, `total` stored and `dropped` (counted past the 1000 stored). 404 for no such check run.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/annotations",
    accepts: read,
    subrequests: 1,
    summary:
      "A commit's annotations (checks:read), those of its newest check run per name, only one file's with `path`: Ci.CommitAnnotations, at most 500, by path and line, each with its check run's name, kind, run and conclusion; `total` what those check runs store (every path) and `dropped` what they counted past their cap.",
  },
  {
    aspect: "ci",
    method: "PATCH",
    path: "/ci/checks/:id(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Update a check run (its creator, checks:write): status, conclusion, links, output. Its name and commit stay. output.annotations (at most 50) are appended to those it has, in the same transaction.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/checks",
    accepts: read,
    subrequests: 1,
    summary:
      "The newest check run per name at a commit (checks:read): by name, or with `order=state` failing first, then pending, then passing, each by name. Paged by `cursor` and `limit` (at most 100).",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/statuses/:oid",
    accepts: write,
    subrequests: 1,
    summary:
      "Post a commit status (checks:write; tokens have no separate statuses permission yet): {state, context?, description?, targetUrl?}. 201 with Ci.StatusVal; at most 1000 per commit and context.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/statuses",
    accepts: read,
    subrequests: 1,
    summary:
      "The newest status per context at a commit, by context, paged by `cursor` (checks:read).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/states",
    accepts: read,
    subrequests: 1,
    summary:
      "Each commit's rolled-up state over its check runs and statuses (checks:read): `oids`, 1 to 100 comma-separated commit ids. Ci.CommitState[] in their order; state null where nothing reported.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/status",
    accepts: read,
    subrequests: 1,
    summary:
      "The combined status at a commit (checks:read): its state over every context, and the first 100, failing first.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/rollup",
    accepts: read,
    subrequests: 1,
    summary:
      "A commit's checks rolled up (checks:read, Ci.Rollup): counts by status and conclusion over its newest check run per name, and by state over its newest status per context, with a page of `limit` (at most 100) from `cursor`: check runs by name, then statuses by context. `next` is c:<name> or s:<context>; 400 for a cursor that isn't one.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/workflows",
    accepts: read,
    subrequests: 1,
    summary:
      "The repository's workflows, by id, paged by `cursor` (actions:read): Ci.WorkflowVal, each registered by its first run.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/workflows/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "One workflow (actions:read).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/workflows/:id(\\d+)/runs",
    accepts: read,
    subrequests: 1,
    summary:
      "One workflow's runs, newest first (actions:read): GET /ci/runs with `workflow` fixed.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/runs",
    accepts: read,
    subrequests: 1,
    summary:
      "Workflow runs, newest first (actions:read), filtered by `workflow`, `branch`, `event`, `head`, `actor` (an account id) and `status` (a status or a conclusion), with `total` kept by triggers (null with two filters or more). " +
      "Paged by `cursor`: a page walks at most 1000 runs, so with two filters or more it may come back short with a `next`.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/runs/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "One workflow run, at its latest attempt (actions:read).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/runs/:id(\\d+)/jobs",
    accepts: read,
    subrequests: 1,
    summary:
      "A run's jobs at its latest attempt, in the order they were made (actions:read): Ci.CheckVal of kind job, paged by `cursor` (at most 100), with `total` (at most 256).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/jobs",
    accepts: read,
    subrequests: 1,
    summary:
      "A run's jobs at one attempt, as GET /ci/runs/:id/jobs (actions:read).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/jobs/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary:
      "One workflow job (actions:read): a Ci.CheckVal of kind job; an app's check run is 404 here.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/workflows/dispatches",
    accepts: write,
    subrequests: 1,
    summary:
      "A workflow_dispatch (actions:write): {workflow (a registered workflow's id, a file name under .github/workflows, or its path), ref (a branch or tag, not a sha), inputs (at most 25, 65,535 bytes as JSON)}. A dispatch the runner reads the workflow at, sent like any. 201 Ci.WorkflowDispatched; 404 no such workflow; 422 a sha, an unknown ref, a disabled workflow, too many inputs.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/rerun",
    accepts: write,
    subrequests: 1,
    summary:
      "Re-run a finished run, every job (actions:write): a dispatch repeating the run's first, which the runner registers as the run's next attempt. 201 Ci.Rerun {runId, attempt, dispatchId}; 409 while the run is going or a re-run of it waits; 422 a disabled workflow. While it waits, GET /ci/runs/:id shows it in `dispatch` (refused: the payer's CI minutes).",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/rerun-failed-jobs",
    accepts: write,
    subrequests: 1,
    summary:
      "Re-run the latest attempt's failed, cancelled and timed-out jobs and the jobs that need them (actions:write); the rest keep their results. As /rerun; 422 when none failed.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/jobs/:id(\\d+)/log/plan",
    accepts: read,
    subrequests: 1,
    summary:
      "A stored log's download plan, for RepoService's download (actions:read through allows()): {grant, scope, key, size}, a `log` grant that reads only the job's log. 404 while there's none, 410 once expired.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/jobs/:id(\\d+)/log/live",
    accepts: read,
    subrequests: 2,
    summary:
      "A running job's live log (actions:read through allows()): ?after=<part> (0), at most LIVE_PAGE (6) parts as one text, in one EngineService /logs/parts (none when there's nothing to read). {jobId, status, complete, parts, next, text}, main's live page: complete once the whole log is stored and every part was read. 410 once the log expired.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/jobs/:id(\\d+)/log",
    accepts: read,
    subrequests: 2,
    summary:
      "One range of a job's stored log (actions:read through allows(): no Tenant call where the floor reads it): ?from=<byte> (0), at most 1 MiB, one EngineService /logs/range. {text, from, next, size}: text cut at a character, next the byte the following range starts at, or null at the end. 404 while the job has no log, 410 once it expired, 416 for from past its end.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/logs/claim",
    accepts: read,
    subrequests: 1,
    summary:
      "Where the latest attempt's logs ZIP stands, for RepoService's download (actions:read through allows()): Ci.RunLogs, built {key, bytes}, building {retryAfter}, or build: this caller took the mark, with the jobs whose logs are stored, a `log` grant naming exactly their keys and the ZIP's, and the token that settles it. 404 until every job of the attempt finished, or with no logs; 410 once they expired. A building mark past BUILD_TIMEOUT_MS is taken over.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/claim",
    accepts: read,
    subrequests: 1,
    summary: "As /ci/runs/:id/logs/claim, for one attempt.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/built",
    accepts: read,
    subrequests: 1,
    summary:
      "{token, bytes}: the ZIP the claim's build wrote, marked built when the token still holds the mark (actions:read). Ci.RunLogsBuilt.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/attempts/:attempt(\\d+)/logs/release",
    accepts: read,
    subrequests: 1,
    summary:
      "{token}: the claim's build failed; the mark is let go when the token still holds it, so the next download builds (actions:read). 204.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/retention",
    accepts: write,
    subrequests: 1,
    summary:
      "The repository's CI log retention (members:admin, as GitHub's admin-only read): Ci.LogRetention {days, maxDays}, DEFAULT_RETENTION_DAYS until set.",
  },
  {
    aspect: "ci",
    method: "PUT",
    path: "/ci/retention",
    accepts: write,
    subrequests: 1,
    summary:
      "Set the CI log retention (members:admin): {days}, 1 to MAX_RETENTION_DAYS, else 422. Applies to logs and logs ZIPs already stored; a shortened one arms ci/prune at once, which deletes the expired ones a batch a step (one EngineService /logs/delete each, in the queue, not here). Ci.LogRetention.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/jobs/:id(\\d+)/rerun",
    accepts: write,
    subrequests: 1,
    summary:
      "Re-run one job of its run's latest attempt and the jobs that need it (actions:write). As /rerun; 404 for a job of an earlier attempt.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/approve",
    accepts: write,
    subrequests: 1,
    summary:
      "Approve a fork's run that waits for approval (actions:write; never the pull's author or its own agents): its approval recorded, its run_approval decisions settled, and its next attempt dispatched as a re-run. 201 {runId, attempt, dispatchId}; 403 when it has no pending approval or the approver is the author's side.",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/runs/:id(\\d+)/cancel",
    accepts: write,
    subrequests: 1,
    summary:
      "Cancel a run (actions:write): its runner stops at its next job report ({cancel: true}), and a re-run still waiting to start is dropped. 202 Ci.RunVal with cancelRequested; 409 for a finished run.",
  },
];

export { CI_ROUTES, CI_SERVICE_ROUTES };
