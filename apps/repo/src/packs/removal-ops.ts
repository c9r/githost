// Removing a commit for good (program design/remove-commit.md). An administrator names a commit;
// githost lets go of it everywhere it can and names what it can't. This file has its first part:
//
// 1. ask: a removal recorded, looking, and packs/removal sent. One looks at a time.
// 2. look (packs/removal): once no other pack job runs, the roots that can be in the way of it
//    (holders.ts IN_THE_WAY) are stored and an engine job of kind `reaches` is started on them,
//    with the look for copies of its files. 2 calls, as reclaim's and the check's starts. A pack job
//    under way when it comes: its end sends this again (afterJob).
// 3. Its report swaps as every job's does (jobs-ops.ts), and its answer stays on the job's row.
//    state reads the removal from it: shown, with what's in the way, or refused.
//
// Nothing is let go yet: confirming, the rounds and the check at the end come next.
import type { HoldsResult, Job } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import * as Holders from "./holders.ts";
import { JOB_DEADLINE_MS, type SwapMessage } from "./jobs.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as PacksSql from "./packs-sql.ts";
import { objectsOf } from "./plan.ts";
import * as ReclaimOps from "./reclaim-ops.ts";
import * as SearchOps from "../search/search-ops.ts";

/** packs/removal: the look of the removal `id`, started when no other pack job runs. */
interface PacksRemovalMessage {
  readonly type: "packs/removal";
  readonly id: number;
}

/** A commit's id as a removal takes it: 40 lowercase hex digits, as git names it. */
const COMMIT = /^[0-9a-f]{40}$/;

/** What a removal answers while it's looked into, and once it has been. */
type RemovalState =
  | { readonly id: number; readonly state: "looking" }
  | { readonly id: number; readonly state: "failed"; readonly error: string }
  /** The id isn't a commit stored in this repository: a tag, a tree, a file, or nothing. */
  | { readonly id: number; readonly state: "refused"; readonly reason: string }
  /** What's in the way, and what else the look found. Nothing has changed. */
  | {
      readonly id: number;
      readonly state: "shown";
      readonly commit: string;
      readonly look: HoldsResult;
    };

/**
 * A removal of `commit`, asked by `by`: recorded looking, and its look sent ahead of background
 * work. 400 for an id that isn't one; 409 while another removal is looking, or the repository is
 * being deleted. Whether it's a commit stored here is the look's to say. One transaction, no call.
 */
function ask(
  context: Repo.Context,
  commit: string,
  by: Repo.Actor,
  now: number,
): { readonly id: number; readonly state: "looking" } {
  if (!COMMIT.test(commit))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "A commit is named by its full id: 40 hexadecimal digits",
    });
  const { sql } = context;
  return context.storage.transactionSync(() => {
    if (context.entity.state !== "live")
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: "The repository is being deleted",
      });
    if (PacksSql.selectRemovalLooking(sql) !== undefined)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message:
          "Another removal is being looked into: try again once it's shown",
      });
    const id = PacksSql.insertRemoval(sql, commit, by, now);
    send(sql, id, now);
    return { id, state: "looking" };
  });
}

/** packs/removal for `id`, at once and ahead of background work: a person waits for it. */
function send(sql: SqlStorage, id: number, now: number): void {
  QueueSql.ensure<PacksRemovalMessage>(
    sql,
    { type: "packs/removal", id },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/** After a pack job ends: a look that found it running goes now. In the caller's transaction. */
function afterJob(sql: SqlStorage, now: number): void {
  const waiting = PacksSql.selectRemovalLooking(sql);
  if (waiting !== undefined && waiting.jobId === null)
    send(sql, waiting.id, now);
}

/**
 * packs/removal: the look's job recorded as the repository's pack job, its roots stored, and the
 * job started on EngineDomain, 2 calls. Never throws: a start that fails ends the removal failed.
 */
async function look(
  context: Repo.Context,
  message: PacksRemovalMessage,
): Promise<void> {
  const { sql } = context;
  const now = Date.now();
  const reserved = context.storage.transactionSync(() => {
    const removal = PacksSql.selectRemoval(sql, message.id);
    if (removal?.state !== "looking" || removal.jobId !== null)
      return undefined;
    if (removal.commit === null) return undefined;
    if (context.entity.state !== "live") {
      PacksSql.setRemovalState(
        sql,
        removal.id,
        "failed",
        "the repository is being deleted",
      );
      return undefined;
    }
    // One pack job at a time: its end sends this again (afterJob).
    if (PacksSql.selectJobRunning(sql)) return undefined;
    const def: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: "reaches",
      inputs: [],
      outputKey: null,
      startedAt: now,
      deadline: now + JOB_DEADLINE_MS,
    };
    PacksSql.insertJob(sql, def);
    PacksSql.setRemovalJob(sql, removal.id, def.jobId);
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: def.jobId },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: def.deadline },
    );
    return { removal, jobId: def.jobId, commit: removal.commit };
  });
  if (reserved === undefined) return;
  const { removal, jobId, commit } = reserved;
  // The job's row is running, so no other copy starts until it ends; one under way is waited out.
  await ReclaimOps.copyRoots(context, Holders.IN_THE_WAY);
  const at = Date.now();
  const started = context.storage.transactionSync(() => {
    const count = PacksSql.countJobRoots(sql);
    if (count > ReclaimOps.MAX_ROOTS) {
      fail(
        context,
        removal.id,
        jobId,
        `${String(count)} refs and pulls are in the way, more than a look takes (${String(ReclaimOps.MAX_ROOTS)})`,
      );
      return undefined;
    }
    const rootsKey = `${storageKey(context.entity.repoId)}/${String(at)}-${crypto.randomUUID()}.roots`;
    PacksSql.insertGarbage(
      sql,
      rootsKey,
      "a job's roots",
      at + JOB_DEADLINE_MS,
    );
    const job: Job = { kind: "reaches", rootsKey, commit, files: true };
    return { job, rootsKey, packs: PacksSql.select(sql), count };
  });
  if (started === undefined) return;
  const { job, rootsKey, packs, count } = started;
  try {
    const granted = await grantFor(context, "job", null, packs);
    await context.ports.engine.putRoots(
      granted,
      rootsKey,
      ReclaimOps.rootsBody(sql),
      count * ReclaimOps.ROOT_LINE,
    );
    const accepted = await context.ports.engine.startJob({
      ...granted,
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: jobId,
      job,
    });
    context.storage.transactionSync(() => {
      PacksSql.dropForgotten(sql, accepted.forgotten);
    });
  } catch (error) {
    context.storage.transactionSync(() => {
      fail(
        context,
        removal.id,
        jobId,
        "not started: " +
          (error instanceof Error ? error.message : String(error)),
      );
    });
  }
}

/** The look ended before its job ran: the removal failed, and the jobs that waited go. */
function fail(
  context: Repo.Context,
  id: number,
  jobId: string,
  reason: string,
): void {
  const now = Date.now();
  console.warn(
    `packs: removal ${String(id)} of r${String(context.entity.repoId)} failed: ${reason}`,
  );
  PacksSql.endJob(context.sql, jobId, "refused", reason);
  PacksSql.setRemovalState(context.sql, id, "failed", reason);
  ReclaimOps.afterJob(context.sql, now);
  SearchOps.afterJob(context.sql, now);
}

/**
 * A removal's state, or undefined for an id that isn't one: looking until its look's job swaps,
 * then what the engine answered. Only a commit the look found stored here can go on: an id that
 * never existed answers as one gone for good does (rev-engine), so neither is "gone".
 */
function state(sql: SqlStorage, id: number): RemovalState | undefined {
  const removal = PacksSql.selectRemoval(sql, id);
  if (removal === undefined) return undefined;
  if (removal.state === "failed")
    return { id, state: "failed", error: removal.error ?? "failed" };
  if (removal.state === "refused")
    return { id, state: "refused", reason: removal.error ?? "refused" };
  const job =
    removal.jobId === null ? undefined : PacksSql.selectJob(sql, removal.jobId);
  if (job === undefined || job.state === "running" || job.state === "reported")
    return { id, state: "looking" };
  if (job.state === "refused")
    return { id, state: "failed", error: job.lastError ?? "refused" };
  const result = JobsOps.parseResult(JSON.parse(job.result ?? "null"));
  if (!result.ok) return { id, state: "failed", error: result.error };
  if (result.kind !== "reaches")
    return { id, state: "failed", error: "no answer kept" };
  const answer = result.value;
  if (answer.kind !== "commit" || !answer.stored || removal.commit === null)
    return {
      id,
      state: "refused",
      reason:
        answer.kind === null || !answer.stored
          ? "No commit with that id is stored in this repository"
          : `That id is a ${answer.kind}'s, not a commit's`,
    };
  return { id, state: "shown", commit: removal.commit, look: answer };
}

/**
 * The look's swap: the removal leaves `looking`, as `shown` or `refused` by what it found, so
 * another can be asked. In the swap's transaction; the job's answer stays on its row.
 */
function swapped(sql: SqlStorage, jobId: string): void {
  const removal = PacksSql.selectRemovalLooking(sql);
  if (removal?.jobId !== jobId) return;
  const now = state(sql, removal.id);
  if (now === undefined || now.state === "looking") return;
  PacksSql.setRemovalState(
    sql,
    removal.id,
    now.state,
    now.state === "failed"
      ? now.error
      : now.state === "refused"
        ? now.reason
        : null,
  );
}

export type { PacksRemovalMessage as RemovalMessage, RemovalState };
export { afterJob, ask, look, state, swapped };
