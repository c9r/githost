// `concurrency:` groups. A group is held by at most one running and one pending run or job, per
// repository, case-insensitive, shared by runs and jobs. The planner works the group out; a run asks
// for it as it's registered, a job once it's ready. Arriving in a group:
//
//   - a pending one there is replaced: it ends cancelled, nothing of it having run;
//   - with cancel-in-progress, the running one is told to stop (ci-cancel-ops.ts);
//   - the newcomer goes on if nobody holds the group, else waits (pending) until its holder is over.
//
// A job in a group its own run holds would wait forever: it's cancelled at once (a deadlock, as
// GitHub says). When a run's job or the run itself is over, its next step gives its places back and
// lets whoever waited go on (`release`). Every function here runs in its caller's transaction and
// makes no subrequest.
import type * as Repo from "../repo/repo.ts";
import * as CiCancelOps from "./ci-cancel-ops.ts";
import * as CiConcurrencySql from "./ci-concurrency-sql.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

/** A group's most characters, as main's. */
const MAX_GROUP = 400;

/** What a run or job is told: go on, wait to be let go, or it was ended already. */
type ConcurrencyAnswer = CiConcurrencySql.State | "cancelled";

/** A run's or job's group, as the planner worked it out. */
interface ConcurrencyGroup {
  readonly group: string;
  readonly cancelInProgress: boolean;
}

/** Why a group can't be one, or null. An empty one is no group at all, for the caller to leave out. */
const wrongGroup = (g: ConcurrencyGroup): string | null =>
  g.group.length > MAX_GROUP
    ? "concurrency.group is at most " + String(MAX_GROUP) + " characters"
    : null;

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

/** A group's places as they stand: the finished ones gone, and whoever waited let go if nobody holds it. */
function settle(
  access: Repo.ContextAccess,
  grp: string,
  now: number,
): CiConcurrencySql.Val[] {
  const { sql, entity } = access.context;
  const places = CiConcurrencySql.selectGroup(sql, grp).filter((p) => {
    if (!finished(sql, entity.repoId, p)) return true;
    CiConcurrencySql.delete(sql, p);
    return false;
  });
  const next = places[0];
  if (next === undefined || places.some((p) => p.state === "running"))
    return places;
  CiConcurrencySql.markRunning(sql, next, now);
  if (next.kind === "run") {
    CiPlansSql.releaseRun(sql, next.id);
    CiPlansSql.armStep(sql, next.id, now);
  } else {
    CiPlansSql.leaveGroup(sql, next.id);
    CiPlansSql.armPump(sql, now);
  }
  return places.map((p) => (p === next ? { ...p, state: "running" } : p));
}

/** Run `runId`'s places, and its jobs', go if they're over; who waited for them goes on. */
function release(access: Repo.ContextAccess, runId: number, now: number): void {
  const { sql } = access.context;
  for (const grp of CiConcurrencySql.selectGroupsOf(sql, runId))
    settle(access, grp, now);
}

/** Take a place in `g` for a run (as it's registered) or a job (once it's ready). */
function acquire(
  access: Repo.ContextAccess,
  ref: CiConcurrencySql.Ref,
  runId: number,
  g: ConcurrencyGroup,
  now: number,
): ConcurrencyAnswer {
  const { sql, entity } = access.context;
  const { repoId } = entity;
  const label = g.group.trim();
  const grp = label.toLowerCase();
  // A run's new attempt takes a fresh place.
  CiConcurrencySql.delete(sql, ref);
  const places = settle(access, grp, now);
  if (
    ref.kind === "job" &&
    places.some((p) => p.kind === "run" && p.runId === runId)
  ) {
    const job = CiRunsSql.selectJob(sql, repoId, ref.id);
    if (job !== undefined)
      CiCancelOps.cancelJob(access, runId, job, now, {
        title: "Cancelled",
        why:
          "Canceling since a deadlock for concurrency group '" +
          label +
          "' was detected between the workflow and this job",
      });
    return "cancelled";
  }
  // As GitHub says it, on the check runs of what's stopped: the group as that run named it (group
  // names compare case-insensitively, so it's this one's group whatever its spelling).
  const stop = (p: CiConcurrencySql.Val): void => {
    const superseded = {
      title: "Cancelled",
      why:
        "Canceling since a higher priority waiting request for '" +
        (p.label === "" ? label : p.label) +
        "' exists",
    };
    if (p.kind === "run")
      return CiCancelOps.cancelRun(
        access,
        p.id,
        now,
        { kind: "replaced", run: runId },
        superseded,
      );
    const job = CiRunsSql.selectJob(sql, repoId, p.id);
    if (job !== undefined)
      CiCancelOps.cancelJob(access, p.runId, job, now, superseded);
  };
  for (const p of places.filter((q) => q.state === "pending")) {
    CiConcurrencySql.delete(sql, p);
    stop(p);
  }
  const holder = places.find((p) => p.state === "running");
  if (holder !== undefined && g.cancelInProgress) stop(holder);
  // One that had nothing running is over at once, so its place is free already.
  const held = holder !== undefined && !finished(sql, repoId, holder);
  if (holder !== undefined && !held) CiConcurrencySql.delete(sql, holder);
  const state = held ? "pending" : "running";
  CiConcurrencySql.insert(sql, { ...ref, runId, grp, label, state }, now);
  return state;
}

export type { ConcurrencyAnswer as Answer, ConcurrencyGroup as Group };
export { MAX_GROUP, acquire, release, wrongGroup };
