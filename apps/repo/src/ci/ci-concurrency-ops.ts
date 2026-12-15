// `concurrency:` groups, as main held them (its ci/concurrency.ts). A group is held by at most one
// running and one pending run or job, per repository, case-insensitive, shared by runs and jobs.
// The runner evaluates the group (it needs the workflow's contexts) and asks: a run at registration,
// a job before it starts. Arriving in a group:
//
//   - a pending one there is replaced: it ends cancelled, nothing of it having run;
//   - with cancel-in-progress, the running one is told to cancel (a run through its cancel request,
//     a job through its next report's answer: ci-jobs-ops reads the place's mark);
//   - the newcomer runs if nobody holds the group, else waits (pending), asking again until the
//     holder finishes. Nothing fans out: the waiting runner's own ask promotes it.
//
// A job in a group its own run holds would wait forever: it's cancelled at once (a deadlock, as
// GitHub says). Places of finished runs and jobs are dropped when their group is next looked at.
// Every function here runs in its caller's transaction and makes no subrequest.
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiConcurrencySql from "./ci-concurrency-sql.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** A group's most characters, as main's. */
const MAX_GROUP = 400;
/** A run's most jobs (ci-dispatch-ops MAX_JOBS): all a cancelled run's queued jobs are ended. */
const RUN_JOBS = 256;

/** What a run or job is told: go, ask again later, or stop (it was ended already). */
type ConcurrencyAnswer = CiConcurrencySql.State | "cancelled";

/** A run's or job's group, as the runner evaluated it. */
interface ConcurrencyGroup {
  readonly group: string;
  readonly cancelInProgress: boolean;
}

function contract(message: string): never {
  throw new HttpError({ status: 400, type: "contract", message });
}

/** `{group, cancelInProgress?}` from the runner: undefined when absent, 400 when malformed. */
function parseGroup(v: unknown): ConcurrencyGroup | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v))
    return contract("concurrency must be {group, cancelInProgress}");
  const group: unknown = Reflect.get(v, "group");
  const cancel: unknown = Reflect.get(v, "cancelInProgress");
  if (
    typeof group !== "string" ||
    group.trim() === "" ||
    group.length > MAX_GROUP
  )
    return contract(
      "concurrency.group must be a string of 1 to " +
        String(MAX_GROUP) +
        " characters",
    );
  if (cancel !== undefined && typeof cancel !== "boolean")
    return contract("concurrency.cancelInProgress must be a boolean");
  return { group, cancelInProgress: cancel === true };
}

/** Whether a place's run or job has finished, or is gone, or is a superseded attempt's. */
function finished(
  sql: Repo.Context["sql"],
  repoId: number,
  place: CiConcurrencySql.Val,
): boolean {
  const run = CiRunsSql.selectRun(sql, repoId, place.runId);
  if (run === undefined || run.status === "completed") return true;
  if (place.kind === "run") return false;
  const job = CiRunsSql.selectJob(sql, repoId, place.id);
  return (
    job === undefined ||
    job.status === "completed" ||
    job.attempt !== run.attempt
  );
}

/** A group's live places, dropping those whose run or job finished. */
function live(
  sql: Repo.Context["sql"],
  repoId: number,
  grp: string,
): CiConcurrencySql.Val[] {
  return CiConcurrencySql.selectGroup(sql, grp).filter((p) => {
    if (!finished(sql, repoId, p)) return true;
    CiConcurrencySql.delete(sql, p);
    return false;
  });
}

/** End what never ran: job `jobId` of run `runId`, or (with none) every unfinished job of the run's attempt, cancelled. */
function endQueued(
  access: Repo.ContextAccess,
  runId: number,
  jobId: number | undefined,
  now: number,
): void {
  const { sql } = access.context;
  const repoId = access.context.entity.repoId;
  const run = CiRunsSql.selectRun(sql, repoId, runId);
  if (run === undefined || run.status === "completed") return;
  if (jobId === undefined) CiRunsSql.requestCancel(sql, runId, now);
  const jobs =
    jobId === undefined
      ? CiRunsSql.selectJobs(sql, repoId, runId, run.attempt, 0, RUN_JOBS)
      : [CiRunsSql.selectJob(sql, repoId, jobId)].flatMap((j) =>
          j === undefined ? [] : [j],
        );
  for (const job of jobs) {
    if (job.status === "completed") continue;
    const latest = CiRunsSql.selectRun(sql, repoId, runId) ?? run;
    CiJobsOps.writeJob(
      access,
      job,
      latest,
      { status: "completed", conclusion: "cancelled", completedAt: now },
      now,
    );
  }
}

/** Take a place in `g` for a run (at registration) or a job (before it starts). */
function acquire(
  access: Repo.ContextAccess,
  ref: CiConcurrencySql.Ref,
  runId: number,
  g: ConcurrencyGroup,
  now: number,
): ConcurrencyAnswer {
  const { sql } = access.context;
  const repoId = access.context.entity.repoId;
  if (CiConcurrencySql.select(sql, ref) !== undefined)
    return poll(access, ref, now);
  const label = g.group.trim();
  const grp = label.toLowerCase();
  const places = live(sql, repoId, grp);
  if (
    ref.kind === "job" &&
    places.some((p) => p.kind === "run" && p.runId === runId)
  ) {
    endQueued(access, runId, ref.id, now);
    return "cancelled";
  }
  for (const p of places.filter((q) => q.state === "pending")) {
    CiConcurrencySql.delete(sql, p);
    endQueued(access, p.runId, p.kind === "job" ? p.id : undefined, now);
  }
  const holder = places.find((p) => p.state === "running");
  if (holder !== undefined && g.cancelInProgress && !holder.cancel) {
    CiConcurrencySql.markCancel(sql, holder);
    if (holder.kind === "run") CiRunsSql.requestCancel(sql, holder.runId, now);
  }
  const state = holder !== undefined ? "pending" : "running";
  CiConcurrencySql.insert(sql, { ...ref, runId, grp, label, state }, now);
  return state;
}

/** Ask again: still pending, running now (the holder finished), or cancelled. */
function poll(
  access: Repo.ContextAccess,
  ref: CiConcurrencySql.Ref,
  now: number,
): ConcurrencyAnswer {
  const { sql } = access.context;
  const repoId = access.context.entity.repoId;
  const place = CiConcurrencySql.select(sql, ref);
  if (place === undefined) return "cancelled";
  const run = CiRunsSql.selectRun(sql, repoId, place.runId);
  if (run === undefined) return "cancelled";
  if (run.cancelRequested && place.state === "pending") {
    // Cancelled while waiting: nothing ran; end what was queued.
    CiConcurrencySql.delete(sql, ref);
    endQueued(access, run.runId, ref.kind === "job" ? ref.id : undefined, now);
    return "cancelled";
  }
  if (finished(sql, repoId, place)) {
    CiConcurrencySql.delete(sql, ref);
    return "cancelled";
  }
  if (place.state === "running") return "running";
  if (live(sql, repoId, place.grp).some((p) => p.state === "running"))
    return "pending";
  CiConcurrencySql.markRunning(sql, ref, now);
  return "running";
}

/** A run's registration asked for `g`: a new attempt takes a fresh place. */
function acquireForRun(
  access: Repo.ContextAccess,
  runId: number,
  g: ConcurrencyGroup,
  now: number,
): ConcurrencyAnswer {
  CiConcurrencySql.delete(access.context.sql, { kind: "run", id: runId });
  return acquire(access, { kind: "run", id: runId }, runId, g, now);
}

/** A repeated registration (a runner's retry) asks again rather than taking a second place. */
function registeredAgain(
  access: Repo.ContextAccess,
  runId: number,
  now: number,
): ConcurrencyAnswer {
  const { sql } = access.context;
  if (CiConcurrencySql.select(sql, { kind: "run", id: runId }) !== undefined)
    return poll(access, { kind: "run", id: runId }, now);
  return CiRunsSql.selectRun(sql, access.context.entity.repoId, runId)
    ?.status === "completed"
    ? "cancelled"
    : "running";
}

function notFound(message: string): never {
  throw new HttpError({ status: 404, type: "not-found", message });
}

/**
 * POST /ci/dispatches/:id/(runs|jobs)/:n/concurrency: the runner's ask for a run of this dispatch
 * (a poll) or a job of it (a place taken with `g`, else a poll). 404 for one that isn't this
 * dispatch's; a superseded attempt's job is cancelled. One transaction, no subrequest.
 */
function ask(
  access: Repo.ContextAccess,
  dispatch: Dispatch.Ref,
  kind: CiConcurrencySql.Kind,
  id: number,
  g: ConcurrencyGroup | undefined,
  now: number,
): Ci.ConcurrencyAnswer {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  return context.storage.transactionSync(() => {
    if (kind === "run") {
      const run = CiRunsSql.selectRun(sql, repoId, id);
      if (
        run === undefined ||
        !CiDispatchSql.registeredRun(sql, dispatch, id, run.attempt)
      )
        notFound("no workflow run " + String(id) + " of this dispatch");
      return { state: poll(access, { kind, id }, now) };
    }
    const job = CiRunsSql.selectJob(sql, repoId, id);
    const runId = job?.runId ?? null;
    if (
      job === undefined ||
      runId === null ||
      job.attempt === null ||
      !CiDispatchSql.registeredRun(sql, dispatch, runId, job.attempt)
    )
      return notFound("no job " + String(id) + " of this dispatch");
    const run = CiRunsSql.selectRun(sql, repoId, runId);
    if (run === undefined || job.attempt !== run.attempt)
      return { state: "cancelled" };
    const state =
      g !== undefined &&
      CiConcurrencySql.select(sql, { kind, id }) === undefined
        ? acquire(access, { kind, id }, runId, g, now)
        : poll(access, { kind, id }, now);
    return { state };
  });
}

export type { ConcurrencyAnswer as Answer, ConcurrencyGroup as Group };
export { MAX_GROUP, parseGroup, acquireForRun, registeredAgain, ask };
