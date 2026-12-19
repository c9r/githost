// The connectivity check (the gateway's checkObjects, ported as a Container job): for an
// administrator, every object the repository's roots reach that no listed pack holds, each named
// with the root it hangs from (engine reclaim.rs `check`). A lost object at scale is otherwise
// undiagnosable: a fetch fails on it, and nothing says which ids to push back or from where.
//
// 1. POST /packs/check (api's `check` seal) records the job, one at a time with the other pack
//    jobs, and answers its id at once; packs/check starts it.
// 2. packs/check stores the roots, as reclaim's job does (reclaim-ops.ts ROOT_QUERIES), and starts
//    the job on EngineDomain: 2 calls. A failed start ends the job refused, with why.
// 3. The report comes back by queue as every job's does, and its swap keeps the answer on the job's
//    row (pack_jobs.result). GET /packs/check/:id reads it.
//
// It writes nothing but its roots object, garbage a grace after the job's deadline (collect).
import type { Job } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { grantFor } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import { JOB_DEADLINE_MS, type SwapMessage } from "./jobs.ts";
import type * as Packs from "./packs.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as PacksSql from "./packs-sql.ts";
import { objectsOf } from "./plan.ts";
import * as ReclaimOps from "./reclaim-ops.ts";
import * as RemovalOps from "./removal-ops.ts";
import * as SearchOps from "../search/search-ops.ts";

/** packs/check: start the check `jobId` recorded (POST /packs/check). */
interface PacksCheckMessage {
  readonly type: "packs/check";
  readonly jobId: string;
}

/**
 * POST /packs/check: a check recorded as the repository's pack job, and its start enqueued. 409
 * while another pack job runs (one at a time: a check holds a walk of the whole repository in the
 * Container's memory) or the repository is being deleted. An empty repository has nothing to check.
 */
function request(context: Repo.Context): Packs.CheckStarted {
  const { sql } = context;
  return context.storage.transactionSync(() => {
    if (context.entity.state !== "live")
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: "The repository is being deleted",
      });
    if (PacksSql.select(sql).length === 0) return { id: null, empty: true };
    const running = PacksSql.selectRunningKind(sql);
    if (running !== undefined || PacksSql.selectJobRunning(sql))
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: `A pack job (${running ?? "reported"}) is running: try again once it ends`,
      });
    const now = Date.now();
    const def: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: "check",
      inputs: [],
      outputKey: null,
      startedAt: now,
      deadline: now + JOB_DEADLINE_MS,
    };
    PacksSql.insertJob(sql, def);
    QueueSql.enqueue<PacksCheckMessage>(
      sql,
      { type: "packs/check", jobId: def.jobId },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: def.jobId },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: def.deadline },
    );
    return { id: def.jobId, running: true };
  });
}

/**
 * packs/check: store the check's roots and start it on EngineDomain, 2 calls. Never throws: a start
 * that fails ends the job refused, which its state says.
 */
async function start(
  context: Repo.Context,
  message: PacksCheckMessage,
): Promise<void> {
  const { sql } = context;
  const asked = PacksSql.selectJob(sql, message.jobId);
  if (asked?.kind !== "check" || asked.state !== "running") return;
  // The roots first, then the packs, so every root's objects are in a pack the check is given.
  const { done } = await ReclaimOps.copyRoots(
    context,
    ReclaimOps.ROOT_QUERIES,
    { self: message.jobId },
  );
  if (!done) {
    QueueSql.enqueue<PacksCheckMessage>(sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
    });
    return;
  }
  const started = context.storage.transactionSync(() => {
    const job = PacksSql.selectJob(sql, message.jobId);
    if (job?.kind !== "check" || job.state !== "running") return undefined;
    // The roots object in force and the change since (reclaim-ops.ts syncRoots).
    const roots = ReclaimOps.jobRoots(sql, context.entity.repoId);
    if (roots === undefined) {
      end(context, job.jobId, "no roots object to start from");
      return undefined;
    }
    const { count } = roots;
    if (count > ReclaimOps.MAX_ROOTS) {
      end(
        context,
        job.jobId,
        `${String(count)} roots, more than a job takes (${String(ReclaimOps.MAX_ROOTS)})`,
      );
      return undefined;
    }
    const packs = PacksSql.select(sql);
    // The roots a clone may reach are copied first (copyRoots): what they reach in a hidden pack
    // alone, the check says is set apart.
    const job2: Job = {
      kind: "check",
      ...roots.job,
      visible: roots.visible,
      hidden: packs.filter((p) => p.hidden).map((p) => p.key),
    };
    return { job: job2, packs };
  });
  if (started === undefined) return;
  const { job, packs } = started;
  try {
    await ReclaimOps.noteRootsSent(context, message.jobId, job);
    const granted = await grantFor(context, "job", null, packs);
    const accepted = await context.ports.engine.startJob({
      ...granted,
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: message.jobId,
      job,
    });
    context.storage.transactionSync(() => {
      PacksSql.dropForgotten(sql, accepted.forgotten);
    });
  } catch (error) {
    context.storage.transactionSync(() => {
      end(
        context,
        message.jobId,
        "not started: " +
          (error instanceof Error ? error.message : String(error)),
      );
    });
  }
}

/** A check refused before it ran: the jobs that waited on it go now. In the caller's transaction. */
function end(context: Repo.Context, jobId: string, reason: string): void {
  const now = Date.now();
  console.warn(
    `packs: check ${jobId} of r${String(context.entity.repoId)} refused: ${reason}`,
  );
  PacksSql.endJob(context.sql, jobId, "refused", reason);
  ReclaimOps.afterJob(context.sql, now);
  SearchOps.afterJob(context.sql, now);
  RemovalOps.afterJob(context.sql, now);
}

/**
 * GET /packs/check/:id: the check's state, or undefined for an id that isn't a check of this
 * repository: running until its swap, then its answer, or why it failed.
 */
function state(sql: SqlStorage, id: string): Packs.CheckState | undefined {
  const job = PacksSql.selectJob(sql, id);
  if (job?.kind !== "check") return undefined;
  if (job.state === "running" || job.state === "reported")
    return { id, running: true };
  if (job.state === "refused") return { id, error: job.lastError ?? "refused" };
  // Checked when its report was recorded (jobs-routes parseReport), so a throw here is a bug.
  const result = JobsOps.parseResult(JSON.parse(job.result ?? "null"));
  if (!result.ok) return { id, error: result.error };
  return result.kind === "check"
    ? { id, ...result.value }
    : { id, error: "no answer kept" };
}

export type { PacksCheckMessage as CheckMessage };
export { request, start, state };
