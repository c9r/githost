// The ci aspect's routes within the repository's object `r<repoId>`: checks, statuses, and the reads
// of workflows, runs and jobs (design/repo.md's ci table; run control, the runner's side, logs,
// artifacts and caches join with their tables).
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
    subrequests: 0,
    summary:
      "The runner registers the run it made of one of the dispatch's workflows (that dispatch's claims only): {workflowPath, workflowName, jobs: [{key, name, needs?}] (1 to 256), title?}. 201 {runId, runNumber, jobs: [{key, jobId}]}, queued; the same workflow again answers the same run (200).",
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
    path: "/ci/checks",
    accepts: write,
    subrequests: 1,
    summary:
      "Report a check run at a commit (checks:write): {name, headOid, status?, conclusion?, detailsUrl?, externalId?, startedAt?, completedAt?, output?}. 201 with Ci.CheckVal. A conclusion completes it.",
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
    method: "PATCH",
    path: "/ci/checks/:id(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Update a check run (its creator, checks:write): status, conclusion, links, output. Its name and commit stay.",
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
      "Workflow runs, newest first (actions:read), filtered by `workflow`, `branch`, `event`, `head` and `status` (a status or a conclusion). " +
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
      "A run's jobs at its latest attempt, in the order they were made (actions:read): Ci.CheckVal of kind job, paged by `cursor` (at most 100).",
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
];

export { CI_ROUTES };
