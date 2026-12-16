// The ci aspect's typed client (backend-client): one function per route in ci-routes.ts, each one
// call to the repository's object `r<repoId>`. The caller passes the seal it acts with (a person's,
// an agent's or a job's, or a front's on one), or none for an anonymous read.
import type { Meter, State as RateState } from "@githost/lib/ratelimit";
import {
  pageQuery,
  pathSegment as seg,
  queryString as query,
  skipOf,
} from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Dispatch from "./ci-dispatch.ts";

/** GET /ci/commits/:oid/checks' params: a page, by name (the default) or failing first. */
interface CheckListParams extends Repo.PageParams {
  readonly order?: "name" | "state" | undefined;
}

/** `POST /ci/checks`: report a check run at a commit; its creator is the caller. */
async function createCheck(
  access: CollabAccess,
  repoId: number,
  write: Ci.CheckWrite,
): Promise<Ci.CheckVal> {
  return (
    await callRepo(access, repoId, "POST", "/ci/checks", write)
  ).json<Ci.CheckVal>();
}

/** `GET /ci/checks/:id`. */
async function getCheck(
  access: CollabAccess,
  repoId: number,
  checkId: number,
): Promise<Ci.CheckVal> {
  return (
    await callRepo(access, repoId, "GET", "/ci/checks/" + seg(checkId))
  ).json<Ci.CheckVal>();
}

/** `GET /ci/suites/:id`: one check suite, its state from its checks. */
async function getSuite(
  access: CollabAccess,
  repoId: number,
  suiteId: number,
): Promise<Ci.SuiteVal> {
  return (
    await callRepo(access, repoId, "GET", "/ci/suites/" + seg(suiteId))
  ).json<Ci.SuiteVal>();
}

/** `GET /ci/suites/:id/checks`: a page of a check suite's check runs, the newest per name or all. */
async function suiteChecks(
  access: CollabAccess,
  repoId: number,
  suiteId: number,
  q: Repo.PageParams & { readonly filter?: "latest" | "all" | undefined },
): Promise<Ci.SuiteChecks> {
  const params = query({
    cursor: q.cursor ?? null,
    limit: q.limit ?? null,
    skip: skipOf(q),
    filter: q.filter ?? null,
  });
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/suites/" + seg(suiteId) + "/checks" + params,
    )
  ).json<Ci.SuiteChecks>();
}

/** `GET /ci/commits/:oid/suites`: a commit's check suites, at most 100. */
async function commitSuites(
  access: CollabAccess,
  repoId: number,
  oid: string,
): Promise<Ci.SuiteVal[]> {
  return (
    await callRepo(access, repoId, "GET", "/ci/commits/" + seg(oid) + "/suites")
  ).json<Ci.SuiteVal[]>();
}

/** `GET /ci/checks/:id/annotations`: a page of a check run's stored annotations, as made. */
async function listCheckAnnotations(
  access: CollabAccess,
  repoId: number,
  checkId: number,
  q: Repo.PageParams,
): Promise<Ci.CheckAnnotations> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/checks/" + seg(checkId) + "/annotations" + pageQuery(q),
    )
  ).json<Ci.CheckAnnotations>();
}

/**
 * `GET /ci/commits/:oid/annotations`: the annotations of a commit's newest check run per name (one
 * file's with `path`), by path and line, at most 500.
 */
async function commitAnnotations(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
  q: Ci.CommitAnnotationQuery,
): Promise<Ci.CommitAnnotations> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/commits/" +
        seg(oid) +
        "/annotations" +
        query({ path: q.path ?? null }),
    )
  ).json<Ci.CommitAnnotations>();
}

/** `PATCH /ci/checks/:id`: its creator moves it on; a conclusion completes it. */
async function updateCheck(
  access: CollabAccess,
  repoId: number,
  checkId: number,
  write: Ci.CheckWrite,
): Promise<Ci.CheckVal> {
  return (
    await callRepo(access, repoId, "PATCH", "/ci/checks/" + seg(checkId), write)
  ).json<Ci.CheckVal>();
}

/** A page of a commit's check runs, with how many count there in all. */
type CheckPage = Repo.Page<Ci.CheckVal> & { readonly total: number };

/**
 * `GET /ci/commits/:oid/checks`: the newest check run per name at a commit, by name, with their
 * count.
 */
async function listChecks(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
  q: CheckListParams,
): Promise<CheckPage> {
  const params = query({
    cursor: q.cursor ?? null,
    limit: q.limit ?? null,
    skip: skipOf(q),
    order: q.order === "state" ? "state" : null,
  });
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/commits/" + seg(oid) + "/checks" + params,
    )
  ).json<CheckPage>();
}

/** `GET /ci/states`: each commit's rolled-up state, in the order asked (at most 100 commits). */
async function commitStates(
  access: CollabAccess,
  repoId: number,
  oids: readonly Repo.Oid[],
): Promise<Ci.CommitState[]> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/states?oids=" + oids.map((o) => seg(o)).join(","),
    )
  ).json<Ci.CommitState[]>();
}

/** `POST /ci/statuses/:oid`: a commit status; the newest per context counts. */
async function createStatus(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
  create: Ci.StatusCreate,
): Promise<Ci.StatusVal> {
  return (
    await callRepo(access, repoId, "POST", "/ci/statuses/" + seg(oid), create)
  ).json<Ci.StatusVal>();
}

/**
 * `POST /ci/job/rate`: charge one API request to the job whose token `access` carries. 401 once
 * the job has ended. `late`: a conditional read's cost, known only once it answered.
 */
async function chargeJob(
  access: CollabAccess,
  repoId: number,
  meter: Meter,
  late = false,
): Promise<RateState> {
  return (
    await callRepo(access, repoId, "POST", "/ci/job/rate", { meter, late })
  ).json<RateState>();
}

/** `GET /ci/commits/:oid/statuses`: the newest status per context, by context. */
async function listStatuses(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
  q: Repo.PageParams,
): Promise<Repo.Page<Ci.StatusVal>> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/commits/" + seg(oid) + "/statuses" + pageQuery(q),
    )
  ).json<Repo.Page<Ci.StatusVal>>();
}

/** `GET /ci/commits/:oid/status`: the combined status, failing contexts first. */
async function combinedStatus(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
): Promise<Ci.CombinedStatus> {
  return (
    await callRepo(access, repoId, "GET", "/ci/commits/" + seg(oid) + "/status")
  ).json<Ci.CombinedStatus>();
}

/** `GET /ci/commits/:oid/rollup`: the commit's checks rolled up, with a page of its contexts. */
async function rollup(
  access: CollabAccess,
  repoId: number,
  oid: Repo.Oid,
  page: Repo.PageParams,
): Promise<Ci.Rollup> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/commits/" + seg(oid) + "/rollup" + pageQuery(page),
    )
  ).json<Ci.Rollup>();
}

/**
 * `GET /ci/dispatches/:id/workflows`: the runner's read of its dispatch's workflow files, on the
 * dispatch claims it was sent with (api passes them on).
 */
async function dispatchWorkflows(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
): Promise<Dispatch.Workflows> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/dispatches/" + seg(dispatchId) + "/workflows",
    )
  ).json<Dispatch.Workflows>();
}

/** `POST /ci/dispatches/:id/runs`: the runner registers a run of one of its dispatch's workflows. */
async function registerRun(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  body: Dispatch.RegisterBody,
): Promise<Dispatch.Registered> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/dispatches/" + seg(dispatchId) + "/runs",
      body,
    )
  ).json<Dispatch.Registered>();
}

/** `POST /ci/dispatches/:id/jobs/:jobId`: the runner reports a job; the answer says stop, or hands it its claims. */
async function reportJob(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  body: Ci.JobReport,
): Promise<Ci.JobAnswer> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/dispatches/" + seg(dispatchId) + "/jobs/" + String(jobId),
      body,
    )
  ).json<Ci.JobAnswer>();
}

/** `GET /ci/workflows`: the repository's workflows, by id, with their count. */
async function listWorkflows(
  access: CollabAccess,
  repoId: number,
  q: Repo.PageParams,
): Promise<Ci.WorkflowsPage> {
  return (
    await callRepo(access, repoId, "GET", "/ci/workflows" + pageQuery(q))
  ).json<Ci.WorkflowsPage>();
}

/** `GET /ci/workflows/:id`. */
async function getWorkflow(
  access: CollabAccess,
  repoId: number,
  workflowId: number,
): Promise<Ci.WorkflowVal> {
  return (
    await callRepo(access, repoId, "GET", "/ci/workflows/" + seg(workflowId))
  ).json<Ci.WorkflowVal>();
}

/**
 * `GET /ci/runs`, or `GET /ci/workflows/:id/runs` when `workflowId` is given: runs newest first.
 * With two filters or more a page may be short and still have a `next`.
 */
async function listRuns(
  access: CollabAccess,
  repoId: number,
  q: Ci.RunQuery,
): Promise<Ci.RunsPage> {
  const params = query({
    branch: q.branch ?? null,
    event: q.event ?? null,
    status: q.status ?? null,
    head: q.headOid ?? null,
    actor: q.actorId ?? null,
    cursor: q.cursor ?? null,
    limit: q.limit ?? null,
    skip: skipOf(q),
  });
  const path =
    q.workflowId === undefined
      ? "/ci/runs"
      : "/ci/workflows/" + seg(q.workflowId) + "/runs";
  return (
    await callRepo(access, repoId, "GET", path + params)
  ).json<Ci.RunsPage>();
}

/** `GET /ci/runs/:id`. */
async function getRun(
  access: CollabAccess,
  repoId: number,
  runId: number,
): Promise<Ci.RunVal> {
  return (
    await callRepo(access, repoId, "GET", "/ci/runs/" + seg(runId))
  ).json<Ci.RunVal>();
}

/** `GET /ci/runs/:id/jobs`, or one attempt's (`/attempts/:n/jobs`). */
async function listJobs(
  access: CollabAccess,
  repoId: number,
  runId: number,
  q: JobListParams,
): Promise<Ci.JobsPage> {
  const path =
    "/ci/runs/" +
    seg(runId) +
    (q.attempt === undefined ? "" : "/attempts/" + seg(q.attempt)) +
    "/jobs";
  return (
    await callRepo(access, repoId, "GET", path + pageQuery(q))
  ).json<Ci.JobsPage>();
}

/** Which jobs a re-run runs: a run's every job or its failed ones, or one job (its run is the job's). */
type RerunWhich =
  | { readonly kind: "all"; readonly runId: number }
  | { readonly kind: "failed"; readonly runId: number }
  | { readonly kind: "job"; readonly jobId: number };

/** `POST /ci/runs/:id/rerun`, `/rerun-failed-jobs`, or `/ci/jobs/:id/rerun`: run it again. */
async function rerun(
  access: CollabAccess,
  repoId: number,
  which: RerunWhich,
): Promise<Ci.Rerun> {
  const path =
    which.kind === "job"
      ? "/ci/jobs/" + seg(which.jobId) + "/rerun"
      : "/ci/runs/" +
        seg(which.runId) +
        (which.kind === "all" ? "/rerun" : "/rerun-failed-jobs");
  return (await callRepo(access, repoId, "POST", path, {})).json<Ci.Rerun>();
}

/**
 * What the runner asks of a sent dispatch, passed on by api on that dispatch's own claims (the
 * Repo checks them, and each body, whole): its workflow files, a run's registration, a job's
 * report, a run's or job's place in its `concurrency:` group, the workflows it starts,
 * or why it can't go on.
 */
type RunnerAsk =
  | { readonly kind: "workflows" }
  | { readonly kind: "settled"; readonly body: unknown }
  | { readonly kind: "failed"; readonly body: unknown }
  | { readonly kind: "register"; readonly body: unknown }
  | { readonly kind: "report"; readonly jobId: number; readonly body: unknown }
  | {
      readonly kind: "concurrency";
      readonly of: "runs" | "jobs";
      readonly id: number;
      readonly body: unknown;
    };

/** The Repo's answer to a runner's ask, as JSON (the runner reads it; api doesn't). One call. */
async function runnerAsk(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  ask: RunnerAsk,
): Promise<unknown> {
  const base = "/ci/dispatches/" + seg(dispatchId);
  const response =
    ask.kind === "workflows"
      ? await callRepo(access, repoId, "GET", base + "/workflows")
      : ask.kind === "settled"
        ? await callRepo(access, repoId, "POST", base + "/settled", ask.body)
        : ask.kind === "failed"
          ? await callRepo(access, repoId, "POST", base + "/failed", ask.body)
          : ask.kind === "register"
            ? await callRepo(access, repoId, "POST", base + "/runs", ask.body)
            : ask.kind === "report"
              ? await callRepo(
                  access,
                  repoId,
                  "POST",
                  base + "/jobs/" + seg(ask.jobId),
                  ask.body,
                )
              : await callRepo(
                  access,
                  repoId,
                  "POST",
                  base + "/" + ask.of + "/" + seg(ask.id) + "/concurrency",
                  ask.body,
                );
  return response.json<unknown>();
}

/** `POST /ci/workflows/dispatches`: a workflow_dispatch, sent like any dispatch. */
async function workflowDispatch(
  access: CollabAccess,
  repoId: number,
  ask: Ci.WorkflowDispatchAsk,
): Promise<Ci.WorkflowDispatched> {
  return (
    await callRepo(access, repoId, "POST", "/ci/workflows/dispatches", ask)
  ).json<Ci.WorkflowDispatched>();
}

/** `PUT /ci/workflows/enabled`: a workflow on or off. */
async function enableWorkflow(
  access: CollabAccess,
  repoId: number,
  ask: Ci.WorkflowEnable,
): Promise<Ci.WorkflowVal> {
  return (
    await callRepo(access, repoId, "PUT", "/ci/workflows/enabled", ask)
  ).json<Ci.WorkflowVal>();
}

/** `POST /ci/runs/:id/cancel`: its runner stops at its next report. */
async function cancelRun(
  access: CollabAccess,
  repoId: number,
  runId: number,
): Promise<Ci.RunVal> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/runs/" + seg(runId) + "/cancel",
      {},
    )
  ).json<Ci.RunVal>();
}

/** `POST /ci/runs/:id/approve`: a fork's run waiting for approval starts its next attempt. */
async function approveRun(
  access: CollabAccess,
  repoId: number,
  runId: number,
): Promise<Ci.Rerun> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/runs/" + seg(runId) + "/approve",
      {},
    )
  ).json<Ci.Rerun>();
}

/** `GET /ci/jobs/:id`: one workflow job. */
async function getJob(
  access: CollabAccess,
  repoId: number,
  jobId: number,
): Promise<Ci.CheckVal> {
  return (
    await callRepo(access, repoId, "GET", "/ci/jobs/" + seg(jobId))
  ).json<Ci.CheckVal>();
}

/** `POST /ci/dispatches/:id/jobs/:jobId/log`: the grant the runner uploads the job's log under. */
async function logUpload(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
): Promise<Ci.LogUpload> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/dispatches/" + seg(dispatchId) + "/jobs/" + String(jobId) + "/log",
      {},
    )
  ).json<Ci.LogUpload>();
}

/**
 * `POST /ci/dispatches/:id/jobs/:jobId/log/parts/:seq`: the grant the runner uploads live part `seq`
 * of the job's log under, the part counted.
 */
async function logPartUpload(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  seq: number,
): Promise<Ci.LogUpload> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/dispatches/" +
        seg(dispatchId) +
        "/jobs/" +
        String(jobId) +
        "/log/parts/" +
        String(seq),
      {},
    )
  ).json<Ci.LogUpload>();
}

/** `POST /ci/dispatches/:id/jobs/:jobId/log/stored`: the job's log recorded as stored. */
async function logStored(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  body: Ci.LogStored,
): Promise<Ci.CheckVal> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/dispatches/" +
        seg(dispatchId) +
        "/jobs/" +
        String(jobId) +
        "/log/stored",
      body,
    )
  ).json<Ci.CheckVal>();
}

/** `GET /ci/jobs/:id/log/plan`: RepoService's grant and size for a stored log's download. */
async function logDownloadPlan(
  access: CollabAccess,
  repoId: number,
  jobId: number,
): Promise<Ci.LogDownload> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/jobs/" + seg(jobId) + "/log/plan",
    )
  ).json<Ci.LogDownload>();
}

/** `GET /ci/jobs/:id/log`: one range of a job's log, from byte `from`; follow `next` for the rest. */
async function jobLog(
  access: CollabAccess,
  repoId: number,
  jobId: number,
  from = 0,
): Promise<Ci.LogPage> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/jobs/" +
        seg(jobId) +
        "/log" +
        query({ from: from === 0 ? null : from }),
    )
  ).json<Ci.LogPage>();
}

/** `GET /ci/jobs/:id/log/live`: a running job's live log from part `after`; follow `next`. */
async function liveLog(
  access: CollabAccess,
  repoId: number,
  jobId: number,
  after = 0,
): Promise<Ci.LiveLog> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/jobs/" +
        seg(jobId) +
        "/log/live" +
        query({ after: after === 0 ? null : after }),
    )
  ).json<Ci.LiveLog>();
}

/**
 * `POST /ci/runs/:id[/attempts/:attempt]/logs/claim`: where an attempt's logs ZIP stands (the
 * latest attempt's when `attempt` is undefined); `build` when this call took the mark.
 */
async function claimRunLogs(
  access: CollabAccess,
  repoId: number,
  runId: number,
  attempt: number | undefined,
): Promise<Ci.RunLogs> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/runs/" +
        seg(runId) +
        (attempt === undefined ? "" : "/attempts/" + seg(attempt)) +
        "/logs/claim",
      {},
    )
  ).json<Ci.RunLogs>();
}

/** `POST /ci/runs/:id/attempts/:attempt/logs/built`: the claimed build's ZIP, `bytes` long. */
async function runLogsBuilt(
  access: CollabAccess,
  repoId: number,
  runId: number,
  attempt: number,
  settle: Ci.RunLogsSettle,
): Promise<Ci.RunLogsBuilt> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/runs/" + seg(runId) + "/attempts/" + seg(attempt) + "/logs/built",
      settle,
    )
  ).json<Ci.RunLogsBuilt>();
}

/** `POST /ci/runs/:id/attempts/:attempt/logs/release`: the claimed build failed; its mark let go. */
async function releaseRunLogs(
  access: CollabAccess,
  repoId: number,
  runId: number,
  attempt: number,
  token: string,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "POST",
    "/ci/runs/" + seg(runId) + "/attempts/" + seg(attempt) + "/logs/release",
    { token },
  );
}

/** `GET /ci/retention`: the repository's CI log retention, in days, and the most it may be. */
async function getRetention(
  access: CollabAccess,
  repoId: number,
): Promise<Ci.LogRetention> {
  return (
    await callRepo(access, repoId, "GET", "/ci/retention")
  ).json<Ci.LogRetention>();
}

/** `PUT /ci/retention`: set the CI log retention, 1 to its most days; the retention as set. */
async function setRetention(
  access: CollabAccess,
  repoId: number,
  set: Ci.LogRetentionSet,
): Promise<Ci.LogRetention> {
  return (
    await callRepo(access, repoId, "PUT", "/ci/retention", set)
  ).json<Ci.LogRetention>();
}

/** The `:name` segment of a secret's or a variable's path. */
const nameSeg = (name: string): string => encodeURIComponent(name);

/** `GET /ci/caches`: a page of ready entries, filtered by `ref` and a `key` prefix, sorted. */
async function listCaches(
  access: CollabAccess,
  repoId: number,
  q: {
    readonly ref?: string | undefined;
    readonly key?: string | undefined;
    readonly sort?: string | undefined;
    readonly direction?: string | undefined;
    readonly limit: number;
    readonly offset: number;
  },
): Promise<Ci.Caches> {
  const search = new URLSearchParams();
  if (q.ref !== undefined) search.set("ref", q.ref);
  if (q.key !== undefined) search.set("key", q.key);
  if (q.sort !== undefined) search.set("sort", q.sort);
  if (q.direction !== undefined) search.set("direction", q.direction);
  search.set("limit", String(q.limit));
  search.set("offset", String(q.offset));
  return (
    await callRepo(access, repoId, "GET", "/ci/caches?" + search.toString())
  ).json<Ci.Caches>();
}

/** `DELETE /ci/caches?key&ref` (by key, optionally on one ref) or `DELETE /ci/caches/:id`. */
async function deleteCaches(
  access: CollabAccess,
  repoId: number,
  by:
    | { readonly id: number }
    | { readonly key: string; readonly ref?: string | undefined },
): Promise<Ci.CachesDeleted> {
  const path =
    "id" in by
      ? "/ci/caches/" + String(by.id)
      : "/ci/caches?" +
        new URLSearchParams(
          by.ref === undefined ? { key: by.key } : { key: by.key, ref: by.ref },
        ).toString();
  return (
    await callRepo(access, repoId, "DELETE", path)
  ).json<Ci.CachesDeleted>();
}

/** `GET /ci/caches/usage`: the bytes and entries the repository's cache holds. */
async function cacheUsage(
  access: CollabAccess,
  repoId: number,
): Promise<Ci.CacheUsage> {
  return (
    await callRepo(access, repoId, "GET", "/ci/caches/usage")
  ).json<Ci.CacheUsage>();
}

/** `GET /ci/caches/policy`, or `PUT` it with a cap in bytes. */
async function cachePolicy(
  access: CollabAccess,
  repoId: number,
  bytes?: number,
): Promise<Ci.CachePolicy> {
  return (
    bytes === undefined
      ? await callRepo(access, repoId, "GET", "/ci/caches/policy")
      : await callRepo(access, repoId, "PUT", "/ci/caches/policy", { bytes })
  ).json<Ci.CachePolicy>();
}

/** `GET /ci/secrets/public-key`: the repository's sealed-box public key. */
async function secretsKey(
  access: CollabAccess,
  repoId: number,
): Promise<Ci.SecretsKey> {
  return (
    await callRepo(access, repoId, "GET", "/ci/secrets/public-key")
  ).json<Ci.SecretsKey>();
}

/** `GET /ci/secrets`: names and dates, a page by `limit` and `offset`. */
async function listSecrets(
  access: CollabAccess,
  repoId: number,
  limit: number,
  offset: number,
): Promise<Ci.Secrets> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/secrets?limit=" + String(limit) + "&offset=" + String(offset),
    )
  ).json<Ci.Secrets>();
}

/** `GET /ci/secrets/:name`. */
async function getSecret(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<Ci.SecretVal> {
  return (
    await callRepo(access, repoId, "GET", "/ci/secrets/" + nameSeg(name))
  ).json<Ci.SecretVal>();
}

/** `PUT /ci/secrets/:name` with GitHub's body as sent: true when it made a new one (201). */
async function putSecret(
  access: CollabAccess,
  repoId: number,
  name: string,
  body: unknown,
): Promise<boolean> {
  const res = await callRepo(
    access,
    repoId,
    "PUT",
    "/ci/secrets/" + nameSeg(name),
    body,
  );
  return res.status === 201;
}

/** `DELETE /ci/secrets/:name`. */
async function deleteSecret(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/ci/secrets/" + nameSeg(name));
}

/** `GET /ci/variables`: a page by `limit` and `offset`. */
async function listVariables(
  access: CollabAccess,
  repoId: number,
  limit: number,
  offset: number,
): Promise<Ci.Variables> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/variables?limit=" + String(limit) + "&offset=" + String(offset),
    )
  ).json<Ci.Variables>();
}

/** `GET /ci/variables/:name`. */
async function getVariable(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<Ci.VariableVal> {
  return (
    await callRepo(access, repoId, "GET", "/ci/variables/" + nameSeg(name))
  ).json<Ci.VariableVal>();
}

/** `POST /ci/variables` ({name, value} as sent) or `PATCH /ci/variables/:name` ({name?, value?}). */
async function writeVariable(
  access: CollabAccess,
  repoId: number,
  name: string | undefined,
  body: unknown,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    name === undefined ? "POST" : "PATCH",
    name === undefined ? "/ci/variables" : "/ci/variables/" + nameSeg(name),
    body,
  );
}

/** `DELETE /ci/variables/:name`. */
async function deleteVariable(
  access: CollabAccess,
  repoId: number,
  name: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", "/ci/variables/" + nameSeg(name));
}

/** A run's jobs: one attempt's, or the latest's when `attempt` is absent. */
interface JobListParams extends Repo.PageParams {
  readonly attempt?: number | undefined;
}

// artifacts

function artifactPath(
  dispatchId: string,
  jobId: number,
  artifactId?: number,
): string {
  return (
    "/ci/dispatches/" +
    seg(dispatchId) +
    "/jobs/" +
    String(jobId) +
    "/artifacts" +
    (artifactId === undefined ? "" : "/" + String(artifactId))
  );
}

/** `POST /ci/dispatches/:id/jobs/:jobId/artifacts`: an artifact reserved, every check passed. */
async function startArtifact(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  start: Ci.ArtifactStart,
): Promise<Ci.ArtifactStarted> {
  return (
    await callRepo(access, repoId, "POST", artifactPath(dispatchId, jobId), {
      name: start.name,
      size: start.bytes,
      digest: start.digest,
      retentionDays: start.retentionDays,
      overwrite: start.overwrite,
    })
  ).json<Ci.ArtifactStarted>();
}

/** `POST …/artifacts/:artifactId/upload`: the multipart upload RepoService started, noted. */
async function artifactUploadStarted(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  artifactId: number,
  uploadId: string,
): Promise<Ci.ArtifactUpload> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      artifactPath(dispatchId, jobId, artifactId) + "/upload",
      { uploadId },
    )
  ).json<Ci.ArtifactUpload>();
}

/** `GET …/artifacts/:artifactId/upload?uploadId=`: the artifact's open upload, its own id checked. */
async function artifactUpload(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  artifactId: number,
  uploadId: string,
): Promise<Ci.ArtifactUpload> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      artifactPath(dispatchId, jobId, artifactId) +
        "/upload" +
        query({ uploadId }),
    )
  ).json<Ci.ArtifactUpload>();
}

/** `POST …/artifacts/:artifactId/complete`: the upload completed at `size` bytes. */
async function completeArtifact(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  artifactId: number,
  done: { readonly uploadId: string; readonly size: number },
): Promise<{ readonly id: number; readonly size: number }> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      artifactPath(dispatchId, jobId, artifactId) + "/complete",
      done,
    )
  ).json<{ readonly id: number; readonly size: number }>();
}

/** `POST …/artifacts/:artifactId/abort`: the upload aborted. */
async function abortArtifact(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  artifactId: number,
  uploadId: string,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "POST",
    artifactPath(dispatchId, jobId, artifactId) + "/abort",
    { uploadId },
  );
}

/** `GET /ci/artifacts`: a page of ready and expired artifacts, the repository's or a run's. */
async function listArtifacts(
  access: CollabAccess,
  repoId: number,
  f: {
    readonly runId?: number | undefined;
    readonly name?: string | undefined;
    readonly perPage: number;
    readonly page: number;
  },
): Promise<{ readonly total: number; readonly artifacts: Ci.ArtifactVal[] }> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/artifacts" +
        query({
          run: f.runId ?? null,
          name: f.name ?? null,
          per_page: f.perPage,
          page: f.page,
        }),
    )
  ).json<{ readonly total: number; readonly artifacts: Ci.ArtifactVal[] }>();
}

/** `GET /ci/artifacts/:id`: one artifact, ready or expired. */
async function getArtifact(
  access: CollabAccess,
  repoId: number,
  artifactId: number,
): Promise<Ci.ArtifactVal> {
  return (
    await callRepo(access, repoId, "GET", "/ci/artifacts/" + String(artifactId))
  ).json<Ci.ArtifactVal>();
}

/** `GET /ci/artifacts/:id/zip`: where a ready artifact's bytes are. */
async function artifactZip(
  access: CollabAccess,
  repoId: number,
  artifactId: number,
): Promise<{
  readonly key: string;
  readonly name: string;
  readonly size: number;
}> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/artifacts/" + String(artifactId) + "/zip",
    )
  ).json<{
    readonly key: string;
    readonly name: string;
    readonly size: number;
  }>();
}

/** `DELETE /ci/artifacts/:id`. */
async function deleteArtifact(
  access: CollabAccess,
  repoId: number,
  artifactId: number,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    "/ci/artifacts/" + String(artifactId),
  );
}

/** `POST /ci/dispatches/:id/jobs/:jobId/summary`: a step summary of `bytes` noted; its key. */
async function summaryPut(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  jobId: number,
  bytes: number,
): Promise<{ readonly key: string }> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      "/ci/dispatches/" +
        seg(dispatchId) +
        "/jobs/" +
        String(jobId) +
        "/summary",
      { bytes },
    )
  ).json<{ readonly key: string }>();
}

/** `GET /ci/dispatches/:id/runs/:runId/artifacts`: the runner's view of its run's artifacts. */
async function runnerArtifacts(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  runId: number,
): Promise<{
  readonly artifacts: {
    id: number;
    name: string;
    size: number;
    digest: string;
  }[];
}> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/dispatches/" +
        seg(dispatchId) +
        "/runs/" +
        String(runId) +
        "/artifacts",
    )
  ).json<{
    readonly artifacts: {
      id: number;
      name: string;
      size: number;
      digest: string;
    }[];
  }>();
}

/** `GET /ci/jobs/:id/summary`: where a job's step summary is. */
async function summaryPlan(
  access: CollabAccess,
  repoId: number,
  jobId: number,
): Promise<{ readonly key: string; readonly size: number }> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/jobs/" + String(jobId) + "/summary",
    )
  ).json<{ readonly key: string; readonly size: number }>();
}

/** `GET /ci/dispatches/:id/artifacts/:artifactId/zip`: where the runner's artifact is. */
async function runnerArtifactZip(
  access: CollabAccess,
  repoId: number,
  dispatchId: string,
  artifactId: number,
): Promise<{
  readonly key: string;
  readonly name: string;
  readonly size: number;
}> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/ci/dispatches/" +
        seg(dispatchId) +
        "/artifacts/" +
        String(artifactId) +
        "/zip",
    )
  ).json<{
    readonly key: string;
    readonly name: string;
    readonly size: number;
  }>();
}

export type {
  CheckListParams,
  CheckPage,
  JobListParams,
  RerunWhich,
  RunnerAsk,
};
export {
  runnerArtifacts,
  runnerArtifactZip,
  cacheUsage,
  cachePolicy,
  deleteCaches,
  listCaches,
  deleteSecret,
  deleteVariable,
  getSecret,
  getVariable,
  listSecrets,
  listVariables,
  putSecret,
  secretsKey,
  writeVariable,
  summaryPut,
  abortArtifact,
  artifactUpload,
  artifactUploadStarted,
  artifactZip,
  summaryPlan,
  completeArtifact,
  deleteArtifact,
  getArtifact,
  listArtifacts,
  startArtifact,
  commitSuites,
  getSuite,
  suiteChecks,
  getRetention,
  setRetention,
  approveRun,
  claimRunLogs,
  jobLog,
  releaseRunLogs,
  runLogsBuilt,
  logDownloadPlan,
  liveLog,
  logPartUpload,
  logStored,
  logUpload,
  cancelRun,
  rerun,
  runnerAsk,
  workflowDispatch,
  combinedStatus,
  commitAnnotations,
  listCheckAnnotations,
  dispatchWorkflows,
  enableWorkflow,
  registerRun,
  reportJob,
  commitStates,
  createCheck,
  createStatus,
  chargeJob,
  getCheck,
  getJob,
  getRun,
  getWorkflow,
  listChecks,
  listJobs,
  listRuns,
  listStatuses,
  listWorkflows,
  rollup,
  updateCheck,
};
