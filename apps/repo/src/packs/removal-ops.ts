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
// 4. confirm: an administrator agrees to the rule (let go of every kept tip, closed or merged pull
//    and made object that holds it), not to a list. Then rounds, each a look at everything that
//    stays (reclaim's STAYING_QUERIES): what a round names is let go of, unless it's in the way
//    after all (a branch pushed since, a pull reopened), which stops the removal. The commit stays a
//    root for reclaim meanwhile (PacksSql.REMOVAL_ROOTS). Once no round names anything, nothing but
//    the removal holds it.
// 5. Comments: a review comment made on a commit that descends from it may quote it in its diff
//    hunk, on a pull that never held it as a whole (force-pushed past it). Once the rounds are done, a
//    `reaches` job over the commits of every comment with a hunk (PullsSql.COMMENT_ROOTS) names
//    those that reach it, and their hunks are cleared; comments whose commit can't be read are
//    counted. Then it's released: a root no more, and reclaim, asked for, drops it (removing).
// 6. The check at the end, once that reclaim has settled: a `reaches` job with no roots. Reclaim rewrites any pack
//    holding unreachable bytes, so the engine should find it in no listed pack: gone. Still stored
//    means something kept it after all, and the removal fails saying so.
// Each start is 2 calls, as reclaim's and the check's. A pack job under way when one comes: its end
// sends it again (afterJob).
import type { HoldsResult, Job } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import { can } from "../repo/can.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as ObjectsSql from "../objects/objects-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as Holders from "./holders.ts";
import type * as Removal from "./removal.ts";
import * as CoverOps from "./cover-ops.ts";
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

/**
 * The most rounds after confirming: each lets go of up to 500 holders (a `reaches` answer's named
 * list), so more means something comes back as fast as it's let go of, and a person should look.
 */
const MAX_ROUNDS = 20;

/**
 * The most clearing steps, counted apart from the rounds: each clears the hunks of comments on up
 * to 500 commits that descend from the removed one. Past them, the commits left are counted as
 * unchecked (at least one comment each), never passed over in silence (rev-git).
 */
const MAX_CLEARS = 200;

/** A commit's id as a removal takes it: 40 lowercase hex digits, as git names it. */
const COMMIT = /^[0-9a-f]{40}$/;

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
  if (
    waiting !== undefined &&
    waiting.jobId === null &&
    (waiting.state !== "removing" || endDue(sql, waiting))
  )
    send(sql, waiting.id, now);
}

/**
 * What each step asks the engine about: its roots, and whether to look for copies of the files.
 * Read when a step starts, not at load: reclaim-ops imports this module, so its lists may not be
 * there yet when this one loads, and copyRoots would take every root in their place.
 */
function stepOf(
  state: "looking" | "counting" | "confirmed" | "clearing" | "removing",
): {
  readonly step: "look" | "count" | "round" | "clear" | "end";
  readonly queries: readonly string[];
  readonly files: boolean;
} {
  switch (state) {
    case "looking":
      return { step: "look", queries: Holders.IN_THE_WAY, files: true };
    case "counting":
      return { step: "count", queries: Holders.LETS_GO, files: false };
    case "confirmed":
      return {
        step: "round",
        queries: ReclaimOps.STAYING_QUERIES,
        files: false,
      };
    case "clearing":
      return { step: "clear", queries: PullsSql.COMMENT_ROOTS, files: false };
    case "removing":
      return { step: "end", queries: [], files: false };
  }
}

/** Whether a removing removal's check at the end may start: reclaim, asked for at its release, has settled. */
function endDue(sql: SqlStorage, removal: PacksSql.Removal): boolean {
  return removal.state === "removing" && ReclaimOps.settled(sql);
}

/**
 * An administrator, `by`, confirms the ready removal `id`: rounds start letting go of what holds
 * it. 404 for no such removal; 409 for one that isn't ready, while another is under way, or while
 * the repository is being deleted. One transaction, no call.
 */
function confirm(
  context: Repo.Context,
  id: number,
  by: Repo.Actor,
  now: number,
): Removal.State {
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const removal = PacksSql.selectRemoval(sql, id);
    if (removal === undefined)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "No such removal",
      });
    if (removal.state !== "ready")
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: `This removal is ${removal.state}, not ready to confirm`,
      });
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
        message: "Another removal is under way: try again once it has ended",
      });
    if (removal.commit === null) throw new Error("removal without a commit");
    // A root from now on (REMOVAL_ROOTS), so reclaim keeps it stored while the rounds let go of what
    // holds it.
    PacksSql.confirmRemoval(sql, id, by, now);
    send(sql, id, now);
    const confirmed = state(sql, id);
    if (confirmed === undefined) throw new Error("removal gone");
    return confirmed;
  });
}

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
    if (
      removal.state !== "looking" &&
      removal.state !== "counting" &&
      removal.state !== "confirmed" &&
      removal.state !== "clearing" &&
      removal.state !== "removing"
    )
      return undefined;
    if (removal.state === "removing" && !endDue(sql, removal)) return undefined;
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
    const step = stepOf(removal.state);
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
    const { count } = PacksSql.countJobRoots(sql);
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
  // A confirmed removal's commit is no root any more: what holds it stays, and it with them.
  PacksSql.setRemovalState(context.sql, id, "failed", reason);
  ReclaimOps.afterJob(context.sql, now);
  SearchOps.afterJob(context.sql, now);
}

/** What a step's job answered: undefined while it runs. */
type Answer =
  | { readonly ok: true; readonly value: HoldsResult }
  | {
      readonly ok: false;
      readonly state: "failed" | "refused";
      readonly reason: string;
      /** Refused because no listed pack has it: what the check at the end hopes for. */
      readonly notStored?: true;
    };

/**
 * The answer on job `jobId`'s row. Only a commit found stored here can go on: an id that never
 * existed answers as one gone for good does (rev-engine), so neither is a commit to remove.
 */
function answerOf(sql: SqlStorage, jobId: string | null): Answer | undefined {
  const job = jobId === null ? undefined : PacksSql.selectJob(sql, jobId);
  if (job === undefined || job.state === "running" || job.state === "reported")
    return undefined;
  if (job.state === "refused")
    return {
      ok: false,
      state: "failed",
      reason: job.lastError ?? "The engine refused the job without saying why",
    };
  let result: ReturnType<typeof JobsOps.parseResult>;
  try {
    result = JobsOps.parseResult(JSON.parse(job.result ?? "null"));
  } catch (error) {
    return {
      ok: false,
      state: "failed",
      reason:
        "report: " + (error instanceof Error ? error.message : String(error)),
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
      ...(answer.kind === null || !answer.stored ? { notStored: true } : {}),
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
function state(sql: SqlStorage, id: number): Removal.State | undefined {
  const removal = PacksSql.selectRemoval(sql, id);
  if (removal === undefined) return undefined;
  const failed = (error: string): Removal.State => ({
    id,
    state: "failed",
    error,
  });
  switch (removal.state) {
    case "looking":
      return { id, state: "looking" };
    case "failed":
      return failed(removal.error ?? "It failed without a reason recorded");
    case "refused":
      return {
        id,
        state: "refused",
        reason:
          removal.error ??
          "No commit with that id is stored in this repository",
      };
    case "shown":
    case "counting":
    case "ready": {
      const look = answerOf(sql, removal.lookJobId);
      if (look?.ok !== true || removal.commit === null)
        return failed("the look's answer is gone");
      const { commit } = removal;
      if (removal.state === "shown")
        return {
          id,
          state: "shown",
          commit,
          look: look.value,
          inTheWay: Holders.inTheWay(sql, look.value.holding),
        };
      if (removal.state === "counting")
        return { id, state: "counting", commit, look: look.value };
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
    case "confirmed":
      if (removal.commit === null) return failed("no commit");
      return {
        id,
        state: "confirmed",
        commit: removal.commit,
        confirmedBy: removal.confirmedBy,
        rounds: removal.rounds,
        letGo: removal.letGo,
      };
    case "stopped":
      if (removal.commit === null) return failed("no commit");
      return {
        id,
        state: "stopped",
        commit: removal.commit,
        reason: removal.error ?? "It stopped without a reason recorded",
        letGo: removal.letGo,
      };
    case "clearing":
    case "removing":
    case "gone":
      if (removal.commit === null) return failed("no commit");
      return {
        id,
        state: removal.state,
        commit: removal.commit,
        letGo: removal.letGo,
        commentsCleared: removal.commentsCleared,
        commentsUnchecked: removal.commentsUnchecked,
      };
    default:
      return failed("This removal is in a state that isn't served yet");
  }
}

/**
 * A step's swap, in its transaction: the look's leaves `looking`, as shown, refused or failed, or
 * counting (sent at once) when nothing is in the way; the count's leaves `counting`, as ready or
 * failed. The job's answer stays on its row.
 */
function swapped(context: Repo.Context, jobId: string, now: number): void {
  const { sql } = context;
  const removal = PacksSql.selectRemovalUnderWay(sql);
  if (removal === undefined || removal.jobId !== jobId) return;
  const answer = answerOf(sql, jobId);
  if (answer === undefined) return;
  if (removal.state === "removing") {
    if (!answer.ok && answer.notStored === true)
      PacksSql.setRemovalState(sql, removal.id, "gone", null);
    else
      PacksSql.setRemovalState(
        sql,
        removal.id,
        "failed",
        answer.ok ? stillStored(sql, context.entity.repoId) : answer.reason,
      );
    return;
  }
  if (!answer.ok) {
    // A commit the look found stored that a later step doesn't: gone meanwhile, by another way.
    const refused = answer.state === "refused" && removal.state === "looking";
    PacksSql.setRemovalState(
      sql,
      removal.id,
      refused ? "refused" : "failed",
      removal.state !== "looking" && answer.state === "refused"
        ? `the commit was gone by the ${removal.state === "counting" ? "count" : "round"}: ${answer.reason}`
        : answer.reason,
    );
    return;
  }
  if (removal.state === "confirmed") {
    round(sql, removal, answer.value, now);
    return;
  }
  if (removal.state === "clearing") {
    clearing(sql, removal, answer.value, now);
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
  if (removal.state === "counting") {
    // A root it may let go of whose history isn't all stored: the first round would stop for
    // certain, so nobody is asked to confirm it (rev-engine).
    if (answer.value.broken_total > 0) {
      PacksSql.setRemovalState(
        sql,
        removal.id,
        "stopped",
        `${String(answer.value.broken_total)} kept tips, pulls or made objects that may hold it have history that isn't all stored, so whether they hold it can't be known: ${someOf(answer.value.broken, answer.value.broken_total)}`,
      );
      return;
    }
    PacksSql.setRemovalState(sql, removal.id, "ready", null);
  }
}

/**
 * Why a commit is still stored once it was released and reclaim settled. Reclaim rewrites only
 * this repository's own packs: in a fork, the commit may be in a pack it borrows from the
 * repository it was forked from, where removing it is what removes it here (rev-engine).
 */
function stillStored(sql: SqlStorage, repoId: number): string {
  const own = storageKey(repoId) + "/";
  const borrows = PacksSql.select(sql).some((p) => !p.key.startsWith(own));
  return borrows
    ? "still stored: this repository borrows packs from the one it was forked from, which may hold it; removing it there removes it here"
    : "still stored after reclaim settled: something kept it";
}

/** How many oids a stop's reason names. */
const NAMED_IN_REASON = 5;

const someOf = (oids: readonly string[], total: number): string =>
  oids.slice(0, NAMED_IN_REASON).join(", ") +
  (total > NAMED_IN_REASON
    ? ` and ${String(total - NAMED_IN_REASON)} more`
    : "");

/**
 * A round's answer, at its swap: nothing holds the commit, so it's released (removing); or what holds it is let go of and another round sent; or it stops, naming
 * what's in the way. In the swap's transaction, no call.
 */
function round(
  sql: SqlStorage,
  removal: PacksSql.Removal,
  answer: HoldsResult,
  now: number,
): void {
  const stop = (reason: string): void => {
    PacksSql.setRemovalState(sql, removal.id, "stopped", reason);
  };
  if (removal.commit === null)
    return stop(
      "The removal lost track of its commit, so nothing more was done",
    );
  if (answer.broken_total > 0)
    return stop(
      `${String(answer.broken_total)} roots have history that isn't all stored, so whether they hold it can't be known: ${someOf(answer.broken, answer.broken_total)}`,
    );
  if (answer.holding_total === 0) {
    // A root that appeared during the round (a branch pushed) may hold it: look again first, within
    // the rounds' bound (rev-engine), as pushes may land every round.
    if (PacksSql.selectRootMoved(sql, ReclaimOps.STAYING_QUERIES)) {
      if (removal.rounds >= MAX_ROUNDS)
        return stop(
          `Roots kept moving for ${String(MAX_ROUNDS)} rounds, so whether something new holds it couldn't be settled: try again when pushes are quieter`,
        );
      PacksSql.setRemovalState(sql, removal.id, "confirmed", null);
      send(sql, removal.id, now);
      return;
    }
    if (PullsSql.hasCommentRoots(sql)) {
      PacksSql.setRemovalState(sql, removal.id, "clearing", null);
      send(sql, removal.id, now);
    } else release(sql, removal.id, now);
    return;
  }
  const blocking = Holders.inTheWay(sql, answer.holding);
  if (blocking.length > 0)
    return stop(
      `In the way since the look: ${someOf(blocking.map(Holders.nameOf), blocking.length)}. Clear it and ask again.`,
    );
  if (removal.rounds >= MAX_ROUNDS)
    return stop(
      `Still held after ${String(MAX_ROUNDS)} rounds, by ${String(answer.holding_total)} kept tips, pulls or made objects: something keeps coming back`,
    );
  const n = letGoOf(
    sql,
    removal.confirmedBy,
    Holders.named(sql, answer.holding),
    now,
  );
  PacksSql.addRemovalLetGo(sql, removal.id, n);
  PacksSql.setRemovalState(sql, removal.id, "confirmed", null);
  send(sql, removal.id, now);
}

/** Released: nothing holds it, nor does the removal any more, so reclaim is asked to drop it. */
function release(sql: SqlStorage, id: number, now: number): void {
  // A clone's cover built before now may hold the removed commit, and no ref_log row says so.
  CoverOps.dropAll(sql, "a removal released", now);
  PacksSql.setRemovalState(sql, id, "removing", null);
  ReclaimOps.askReclaim(sql, now);
}

/**
 * A clearing step's answer, at its swap: the hunks of the comments made on the commits it names
 * (each reaches the removed commit) are cleared, and those of commits it couldn't read counted.
 * More named than fit the answer: another step, within MAX_CLEARS; past it, the commits not named
 * are counted with the unchecked, whose hunks stay. Then released.
 */
function clearing(
  sql: SqlStorage,
  removal: PacksSql.Removal,
  answer: HoldsResult,
  now: number,
): void {
  const cleared = PullsSql.clearHunksAt(sql, JSON.stringify(answer.holding));
  const unchecked = PullsSql.countHunksAt(sql, JSON.stringify(answer.broken));
  const left = answer.holding_total - answer.holding.length;
  const more = left > 0 && removal.clears < MAX_CLEARS;
  PacksSql.addRemovalComments(
    sql,
    removal.id,
    cleared,
    unchecked + (more ? 0 : left),
  );
  if (more) {
    PacksSql.setRemovalState(sql, removal.id, "clearing", null);
    send(sql, removal.id, now);
    return;
  }
  release(sql, removal.id, now);
}

/**
 * Let go of each of `holders`, as confirmed by `by`: a kept tip is removed for good, as
 * RefsOps.removeKept does and recorded the same way; a closed or merged pull keeps none of its
 * commits and loses its diff's copies (PullsSql.letGo); a made object is forgotten. → how many were.
 */
function letGoOf(
  sql: SqlStorage,
  by: Repo.Actor | null,
  holders: readonly Removal.Holder[],
  now: number,
): number {
  let n = 0;
  let freed = 0;
  let kept = false;
  for (const holder of holders)
    switch (holder.kind) {
      case "kept": {
        if (!RefsSql.deleteKept(sql, holder.seq)) break;
        RefsSql.insertKeptRemoval(sql, {
          ref: holder.ref,
          replacedAt: holder.at,
          tips: 1,
          by,
          at: now,
        });
        kept = true;
        n += 1;
        break;
      }
      case "pull": {
        const bytes = PullsSql.letGo(sql, holder.number, now);
        if (bytes === null) break;
        freed += bytes;
        n += 1;
        break;
      }
      case "made":
        ObjectsSql.forget(sql, [holder.oid]);
        n += 1;
        break;
    }
  if (freed > 0) StoredSql.addStoredBytes(sql, -freed);
  if (kept) {
    ReclaimOps.noteExpired(sql, now);
    ReclaimOps.askReclaim(sql, now);
  }
  return n;
}

/**
 * Who the answer says is acting. Removing a commit can't be undone, so it's recorded with an
 * account, always: a caller with none here (a service not acting for anyone) is refused, 403.
 */
function actorOf(answer: CanAnswer): Repo.Actor {
  const { accountId, ownerId } = answer.subject;
  if (accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Removing a commit is recorded with who did it: act as an account, not a service",
    });
  return { accountId, ownerId };
}

/** An id in a path, as a removal's: a positive whole number, or 404. */
function idOf(text: string): number {
  const id = Number(text);
  if (!/^[1-9][0-9]{0,15}$/.test(text) || !Number.isSafeInteger(id))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such removal",
    });
  return id;
}

/**
 * POST /refs/kept/removals, by an administrator of the repository (members:admin): a removal of
 * `body.commit` asked for, looking (ask). 400 for a body without a full commit id.
 */
async function askAt(
  access: Repo.ContextAccess,
  body: unknown,
  now: number,
): Promise<Removal.State> {
  const by = actorOf(await can(access, "members:admin"));
  const commit =
    typeof body === "object" && body !== null && "commit" in body
      ? body.commit
      : undefined;
  if (typeof commit !== "string")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "commit is required: the full id of the commit to remove",
    });
  return ask(access.context, commit, by, now);
}

/** GET /refs/kept/removals/:id, by an administrator: the removal's state, or 404. */
async function stateAt(
  access: Repo.ContextAccess,
  idText: string,
): Promise<Removal.State> {
  await can(access, "members:admin");
  const found = state(access.context.sql, idOf(idText));
  if (found === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such removal",
    });
  return found;
}

/** POST /refs/kept/removals/:id/confirm, by an administrator: confirm, recorded with who. */
async function confirmAt(
  access: Repo.ContextAccess,
  idText: string,
  now: number,
): Promise<Removal.State> {
  const by = actorOf(await can(access, "members:admin"));
  return confirm(access.context, idOf(idText), by, now);
}

export type { PacksRemovalMessage as RemovalMessage };
export {
  afterJob,
  ask,
  askAt,
  confirm,
  confirmAt,
  look,
  state,
  stateAt,
  swapped,
};
