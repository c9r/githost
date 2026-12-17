// GitHub Actions' REST reads and run control (docs/api/v3.md): workflows, workflow runs and their
// jobs, re-run, cancel and approve. The Repo object keeps them and decides who may (actions:read to
// read, actions:write to act); rest turns GitHub's query into Repo's and shapes the answers with the
// names of the people in them.
//
// Each read: the repository (1), the Repo object (1), and for runs the people's names (1). A run
// list filtered by `actor` asks the directory for the login (1), and one under a workflow named by
// its file asks the Repo for the workflows (1). Each action: the repository (1), the Repo (1).

import {
  accountByLogin,
  agentsByLogins,
  repoByName,
  type DirectoryRepo,
} from "@githost/directory/read";
import { jobShape, runShape, workflowShape } from "@githost/github-shapes/ci";
import type { Shaping } from "@githost/github-shapes/people";
import type { Account } from "@githost/github-shapes/users";
import {
  approveRun as repoApproveRun,
  cancelRun as repoCancelRun,
  getRun as repoRun,
  getWorkflow as repoWorkflow,
  listJobs,
  listRuns as repoRuns,
  listWorkflows as repoWorkflows,
  rerun as repoRerun,
} from "@githost/repo/ci-client";
import type * as Ci from "@githost/repo/ci";
import { invalid } from "./body.ts";
import type { Deps } from "./deps.ts";
import { namesOf, notFound } from "./names.ts";
import { cursorOf, keyOf, spanOf, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listWorkflows: 2,
  getWorkflow: 2,
  listRuns: 5,
  getRun: 3,
  listRunJobs: 2,
  rerunRun: 2,
  rerunJob: 2,
  cancelRun: 2,
  approveRun: 2,
} as const;

/** The most workflows a repository's list answers: one page of the Repo's, as GitHub's most. */
const WORKFLOWS_MAX = 100;

/** The run statuses and conclusions GitHub's `status` filter takes. */
const RUN_STATUSES: readonly NonNullable<Ci.RunQuery["status"]>[] = [
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
];

async function repoNamed(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

/** A path's id, else 404. */
function idOf(raw: string): number {
  if (!/^[1-9]\d{0,15}$/.test(raw)) throw notFound();
  return Number(raw);
}

/** The runs' Shaping: their actors', triggering actors' and approvers' names, in one directory read. */
async function runShaping(
  deps: Deps,
  d: DirectoryRepo,
  runs: readonly Ci.RunVal[],
): Promise<Shaping> {
  const ids = runs.flatMap((r) =>
    [
      r.actor,
      r.triggeringActor,
      ...(r.approved === null ? [] : [r.approved.by]),
    ].flatMap((a) =>
      a.ownerId === null ? [a.accountId] : [a.accountId, a.ownerId],
    ),
  );
  const names = await namesOf(deps, [], ids);
  return {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

/**
 * The workflow `ref` names: its id, or its file's name (`ci.yml`), as GitHub's `workflow_id` takes
 * either. A file name is found among the repository's workflows (one Repo call). 404 for none.
 */
async function workflowOf(
  deps: Deps,
  repoId: number,
  ref: string,
): Promise<Ci.WorkflowVal> {
  if (/^[1-9]\d{0,15}$/.test(ref))
    return repoWorkflow(deps.collab, repoId, Number(ref));
  if (ref === "" || ref.includes("/")) throw notFound();
  const page = await repoWorkflows(deps.collab, repoId, {
    limit: WORKFLOWS_MAX,
  });
  const found = page.items.find((w) => w.path.split("/").pop() === ref);
  if (found === undefined) throw notFound();
  return found;
}

/**
 * `GET /repos/:owner/:repo/actions/workflows`: the repository's workflows, `{total_count,
 * workflows}`, at most WORKFLOWS_MAX (GitHub's largest page). Calls: the repository (1), the Repo's
 * (1; actions:read).
 */
export async function listWorkflows(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
) {
  const { limit, skip } = spanOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await repoWorkflows(deps.collab, d.id, {
    cursor: keyOf(q, "ci"),
    limit,
    skip,
  });
  const s: Shaping = {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account => ({ id, login: "ghost", type: "User" }),
  };
  return {
    body: {
      total_count: page.total,
      workflows: page.items.map((w) => workflowShape(s, w)),
    },
    next: page.next === null ? null : cursorOf("ci", page.next),
  };
}

/**
 * `GET /repos/:owner/:repo/actions/workflows/:workflow_id`: one workflow, by id or file name. Calls:
 * the repository (1), the Repo's (1; actions:read).
 */
export async function getWorkflow(
  deps: Deps,
  owner: string,
  name: string,
  workflowId: string,
) {
  const d = await repoNamed(deps, owner, name);
  const w = await workflowOf(deps, d.id, workflowId);
  return workflowShape(
    {
      origin: deps.origin,
      repo: { id: d.id, owner: d.owner, name: d.name },
      people: (id: number): Account => ({ id, login: "ghost", type: "User" }),
    },
    w,
  );
}

/** GitHub's run filters, as the query has them. */
export interface RunFilters {
  readonly actor?: string | undefined;
  readonly branch?: string | undefined;
  readonly event?: string | undefined;
  readonly status?: string | undefined;
  readonly head_sha?: string | undefined;
}

/**
 * `GET /repos/:owner/:repo/actions/runs` and `…/actions/workflows/:workflow_id/runs`: workflow runs,
 * newest first, `{total_count, workflow_runs}`, filtered by actor, branch, event, status (a status
 * or a conclusion) and head_sha. total_count is the Repo's count, which it keeps for one filter or
 * none. Calls: the repository (1); an actor's login (1); a workflow by file name (1); the Repo's
 * page (1; actions:read); the people's names (1).
 */
export async function listRuns(
  deps: Deps,
  owner: string,
  name: string,
  workflow: string | undefined,
  f: RunFilters,
  q: PageQuery,
) {
  const { limit, skip } = spanOf(q);
  const status = RUN_STATUSES.find((x) => x === f.status);
  if (f.status !== undefined && status === undefined)
    throw invalid("status must be a run status or conclusion");
  if (
    f.head_sha !== undefined &&
    !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(f.head_sha)
  )
    throw invalid("head_sha must be a commit's full SHA");
  const d = await repoNamed(deps, owner, name);
  let actorId: number | undefined;
  if (f.actor !== undefined) {
    // An agent's login is owner/name and lives with the agents; a person's or an org's, with the
    // accounts. A retired agent's runs are still its own.
    const login = f.actor.toLowerCase();
    const account = login.includes("/")
      ? (await agentsByLogins(deps.directory, [login], "retired-too")).get(
          login,
        )
      : await accountByLogin(deps.directory, login);
    // No such account started no runs.
    if (account === undefined)
      return { body: { total_count: 0, workflow_runs: [] }, next: null };
    actorId = account.id;
  }
  const workflowId =
    workflow === undefined
      ? undefined
      : (await workflowOf(deps, d.id, workflow)).workflowId;
  const page = await repoRuns(deps.collab, d.id, {
    workflowId,
    branch: f.branch,
    event: f.event,
    status,
    headOid: f.head_sha,
    actorId,
    cursor: keyOf(q, "ci"),
    limit,
    skip,
  });
  const s = await runShaping(deps, d, page.items);
  return {
    body: {
      total_count: page.total ?? page.items.length,
      workflow_runs: page.items.map((r) => runShape(s, r)),
    },
    next: page.next === null ? null : cursorOf("ci", page.next),
  };
}

/**
 * `GET /repos/:owner/:repo/actions/runs/:run_id`: one workflow run, its latest attempt. Calls: the
 * repository (1), the Repo's (1; actions:read), the people's names (1).
 */
export async function getRun(
  deps: Deps,
  owner: string,
  name: string,
  runId: string,
) {
  const id = idOf(runId);
  const d = await repoNamed(deps, owner, name);
  const run = await repoRun(deps.collab, d.id, id);
  return runShape(await runShaping(deps, d, [run]), run);
}

/**
 * `GET /repos/:owner/:repo/actions/runs/:run_id/jobs` (the latest attempt's; `filter=latest`, the
 * default, only) and `…/attempts/:attempt_number/jobs`: `{total_count, jobs}`. Calls: the
 * repository (1), the Repo's page (1; actions:read).
 */
export async function listRunJobs(
  deps: Deps,
  owner: string,
  name: string,
  runId: string,
  attempt: string | undefined,
  filter: string | undefined,
  q: PageQuery,
) {
  const id = idOf(runId);
  if (attempt !== undefined && !/^[1-9]\d{0,5}$/.test(attempt))
    throw notFound();
  if (filter !== undefined && filter !== "latest")
    throw invalid(
      "only filter=latest is supported: ask each attempt's jobs for the others",
    );
  const { limit, skip } = spanOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await listJobs(deps.collab, d.id, id, {
    attempt: attempt === undefined ? undefined : Number(attempt),
    cursor: keyOf(q, "ci"),
    limit,
    skip,
  });
  const naming = { origin: deps.origin, repo: d };
  return {
    body: {
      total_count: page.total,
      jobs: page.items.map((j) => jobShape(naming, j)),
    },
    next: page.next === null ? null : cursorOf("ci", page.next),
  };
}

/**
 * `POST /repos/:owner/:repo/actions/runs/:run_id/rerun` (every job) or `…/rerun-failed-jobs`: a new
 * attempt, dispatched by the Repo. Calls: the repository (1), the Repo's (1; actions:write).
 */
export async function rerunRun(
  deps: Deps,
  owner: string,
  name: string,
  runId: string,
  failedOnly: boolean,
): Promise<void> {
  const id = idOf(runId);
  const d = await repoNamed(deps, owner, name);
  await repoRerun(deps.collab, d.id, {
    kind: failedOnly ? "failed" : "all",
    runId: id,
  });
}

/**
 * `POST /repos/:owner/:repo/actions/jobs/:job_id/rerun`: a new attempt of the run that runs this job
 * and the jobs that need it; the rest are carried over. Only a job of the run's latest attempt.
 * Calls: the repository (1), the Repo's (1; actions:write).
 */
export async function rerunJob(
  deps: Deps,
  owner: string,
  name: string,
  jobId: string,
): Promise<void> {
  const id = idOf(jobId);
  const d = await repoNamed(deps, owner, name);
  await repoRerun(deps.collab, d.id, { kind: "job", jobId: id });
}

/**
 * `POST /repos/:owner/:repo/actions/runs/:run_id/cancel`: the runner stops at its next report, and
 * a re-run still waiting is dropped; 409 for a finished run. Calls: the repository (1), the Repo's
 * (1; actions:write).
 */
export async function cancelRun(
  deps: Deps,
  owner: string,
  name: string,
  runId: string,
): Promise<void> {
  const id = idOf(runId);
  const d = await repoNamed(deps, owner, name);
  await repoCancelRun(deps.collab, d.id, id);
}

/**
 * `POST /repos/:owner/:repo/actions/runs/:run_id/approve`: a fork's run that waits for approval
 * runs (writers, never the pull's author's side). Calls: the repository (1), the Repo's (1).
 */
export async function approveRun(
  deps: Deps,
  owner: string,
  name: string,
  runId: string,
): Promise<void> {
  const id = idOf(runId);
  const d = await repoNamed(deps, owner, name);
  await repoApproveRun(deps.collab, d.id, id);
}
