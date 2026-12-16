// Removing a commit for good (program design/remove-commit.md). An administrator names a commit;
// githost lets go of it everywhere it can and names what it can't. Each step is the repository's
// one pack job, of kind `reaches`, started by packs/removal and read at its swap (swapped):
//
// 1. ask: a removal recorded, looking, and packs/removal sent. One is under way at a time.
// 2. The look: the roots that can be in the way of it (holders.ts IN_THE_WAY), with the look for
//    copies of its files. Anything in the way, or a root it couldn't tell about: shown, and the
//    removal ends there, nothing changed; the administrator clears what's named and asks again.
// 3. The count, once nothing is in the way: the roots a removal may let go of (holders.ts
//    LETS_GO), without files. → ready, with what confirming lets go of, named by kind.
// Each start is 2 calls, as reclaim's and the check's. A pack job under way when one comes: its end
// sends it again (afterJob).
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

/** packs/removal: the next step of the removal `id`, started when no other pack job runs. */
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
  /** Something is in the way, or a root the look couldn't tell about. Nothing has changed. */
  | {
      readonly id: number;
      readonly state: "shown";
      readonly commit: string;
      readonly look: HoldsResult;
    }
  /** Nothing is in the way; what confirming lets go of is being counted. */
  | {
      readonly id: number;
      readonly state: "counting";
      readonly commit: string;
      readonly look: HoldsResult;
    }
  /**
   * Counted: `count.holding_total` kept tips, done pulls and made objects reach it, those named in
   * `count.holding` as `letsGo`. Waiting for an administrator to confirm.
   */
  | {
      readonly id: number;
      readonly state: "ready";
      readonly commit: string;
      readonly look: HoldsResult;
      readonly count: HoldsResult;
      readonly letsGo: readonly Holders.Holder[];
    };

/**
 * A removal of `commit`, asked by `by`: recorded looking, and its look sent ahead of background
 * work. 400 for an id that isn't one; 409 while another removal is under way, or the repository is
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
    if (PacksSql.selectRemovalUnderWay(sql) !== undefined)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message:
          "Another removal is under way: try again once it has been shown or counted",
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

/** After a pack job ends: a step that found it running goes now. In the caller's transaction. */
function afterJob(sql: SqlStorage, now: number): void {
  const waiting = PacksSql.selectRemovalUnderWay(sql);
  if (waiting !== undefined && waiting.jobId === null)
    send(sql, waiting.id, now);
}

/** What each step asks the engine about: its roots, and whether to look for copies of the files. */
const STEPS = {
  looking: { step: "look", queries: Holders.IN_THE_WAY, files: true },
  counting: { step: "count", queries: Holders.LETS_GO, files: false },
} as const;

/**
 * packs/removal: the step the removal is at, recorded as the repository's pack job, its roots
 * stored, and the job started on EngineDomain, 2 calls. Never throws: a start that fails ends the
 * removal failed.
 */
async function look(
  context: Repo.Context,
  message: PacksRemovalMessage,
): Promise<void> {
  const { sql } = context;
  const now = Date.now();
  const reserved = context.storage.transactionSync(() => {
    const removal = PacksSql.selectRemoval(sql, message.id);
    if (removal === undefined || removal.jobId !== null) return undefined;
    if (removal.state !== "looking" && removal.state !== "counting")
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
    const step = STEPS[removal.state];
    PacksSql.insertJob(sql, def);
    PacksSql.setRemovalJob(sql, removal.id, step.step, def.jobId);
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: def.jobId },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: def.deadline },
    );
    return { removal, step, jobId: def.jobId, commit: removal.commit };
  });
  if (reserved === undefined) return;
  const { removal, step, jobId, commit } = reserved;
  // The job's row is running, so no other copy starts until it ends; one under way is waited out.
  await ReclaimOps.copyRoots(context, step.queries);
  const at = Date.now();
  const started = context.storage.transactionSync(() => {
    const count = PacksSql.countJobRoots(sql);
    if (count > ReclaimOps.MAX_ROOTS) {
      fail(
        context,
        removal.id,
        jobId,
        `${String(count)} roots to look at, more than a look takes (${String(ReclaimOps.MAX_ROOTS)})`,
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
    const job: Job = {
      kind: "reaches",
      rootsKey,
      commit,
      files: step.files,
    };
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

/** A step ended before its job ran: the removal failed, and the jobs that waited go. */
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

/** What a step's job answered: undefined while it runs. */
type Answer =
  | { readonly ok: true; readonly value: HoldsResult }
  | { readonly ok: false; readonly state: "failed" | "refused"; readonly reason: string };

/**
 * The answer on job `jobId`'s row. Only a commit found stored here can go on: an id that never
 * existed answers as one gone for good does (rev-engine), so neither is a commit to remove.
 */
function answerOf(sql: SqlStorage, jobId: string | null): Answer | undefined {
  const job = jobId === null ? undefined : PacksSql.selectJob(sql, jobId);
  if (job === undefined || job.state === "running" || job.state === "reported")
    return undefined;
  if (job.state === "refused")
    return { ok: false, state: "failed", reason: job.lastError ?? "refused" };
  let result: ReturnType<typeof JobsOps.parseResult>;
  try {
    result = JobsOps.parseResult(JSON.parse(job.result ?? "null"));
  } catch (error) {
    return {
      ok: false,
      state: "failed",
      reason: "report: " + (error instanceof Error ? error.message : String(error)),
    };
  }
  if (!result.ok) return { ok: false, state: "failed", reason: result.error };
  if (result.kind !== "reaches")
    return { ok: false, state: "failed", reason: "no answer kept" };
  const answer = result.value;
  if (answer.kind !== "commit" || !answer.stored)
    return {
      ok: false,
      state: "refused",
      reason:
        answer.kind === null || !answer.stored
          ? "No commit with that id is stored in this repository"
          : `That id is a ${answer.kind}'s, not a commit's`,
    };
  return { ok: true, value: answer };
}

/** Whether a look found the way clear: no root in the way reaches it, and none it couldn't tell about. */
const clear = (look: HoldsResult): boolean =>
  look.holding_total === 0 && look.broken_total === 0;

/** A removal's state, or undefined for an id that isn't one. Reads, no call. */
function state(sql: SqlStorage, id: number): RemovalState | undefined {
  const removal = PacksSql.selectRemoval(sql, id);
  if (removal === undefined) return undefined;
  const failed = (error: string): RemovalState => ({ id, state: "failed", error });
  switch (removal.state) {
    case "looking":
      return { id, state: "looking" };
    case "failed":
      return failed(removal.error ?? "failed");
    case "refused":
      return { id, state: "refused", reason: removal.error ?? "refused" };
    case "shown":
    case "counting":
    case "ready": {
      const look = answerOf(sql, removal.lookJobId);
      if (look?.ok !== true || removal.commit === null)
        return failed("the look's answer is gone");
      const { commit } = removal;
      if (removal.state !== "ready")
        return { id, state: removal.state, commit, look: look.value };
      const count = answerOf(sql, removal.countJobId);
      if (count?.ok !== true) return failed("the count's answer is gone");
      return {
        id,
        state: "ready",
        commit,
        look: look.value,
        count: count.value,
        letsGo: Holders.named(sql, count.value.holding),
      };
    }
    default:
      return failed(`${removal.state}: not served yet`);
  }
}

/**
 * A step's swap, in its transaction: the look's leaves `looking`, as shown, refused or failed, or
 * counting (sent at once) when nothing is in the way; the count's leaves `counting`, as ready or
 * failed. The job's answer stays on its row.
 */
function swapped(sql: SqlStorage, jobId: string, now: number): void {
  const removal = PacksSql.selectRemovalUnderWay(sql);
  if (removal === undefined || removal.jobId !== jobId) return;
  const answer = answerOf(sql, jobId);
  if (answer === undefined) return;
  if (!answer.ok) {
    // A commit the look found stored that the count doesn't: gone meanwhile, by another way.
    const refused = answer.state === "refused" && removal.state === "looking";
    PacksSql.setRemovalState(
      sql,
      removal.id,
      refused ? "refused" : "failed",
      removal.state === "counting" && answer.state === "refused"
        ? "the commit was gone by the count: " + answer.reason
        : answer.reason,
    );
    return;
  }
  if (removal.state === "looking") {
    if (!clear(answer.value)) {
      PacksSql.setRemovalState(sql, removal.id, "shown", null);
      return;
    }
    PacksSql.setRemovalState(sql, removal.id, "counting", null);
    send(sql, removal.id, now);
    return;
  }
  if (removal.state === "counting")
    PacksSql.setRemovalState(sql, removal.id, "ready", null);
}

export type { PacksRemovalMessage as RemovalMessage, RemovalState };
export { afterJob, ask, look, state, swapped };
