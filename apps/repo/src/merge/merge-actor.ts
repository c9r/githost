// The merge aspect's actor messages (queue.ts's conventions):
// - merge/compute: one pull's mergeability and code owners, from the engine at (head, base tip),
//   coalesced per pull by its mark. At most 3 subrequests: the engine, the directory's one batch,
//   and the Tenant's team lookup.
// - merge/base: a base branch moved; pages its open pulls into merge/compute.
// - merge/auto: a pull with auto-merge may be ready; merges it through MergePath as its enabler, or,
//   on a base with a merge queue, enters it in the queue as its enabler.
// - merge/sweep: auto-merge's kept versions past the restore window, a bounded page a step.
//
// The engine fails two ways (engine-port.ts): a refusal is an answer, recorded and shown; a
// transient failure throws, and the queue retries it. A throw records nothing, so the pull's facts
// stay empty ("checking…") rather than guessed.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import { HttpError } from "@githost/lib/http-error";
import * as DecisionsOps from "../decisions/decisions-ops.ts";
import * as MergeArranged from "../merge-queue/merge-arranged.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { actingOf } from "../repo/acting.ts";
import { BRANCH_LOCKED, canStill } from "../repo/can.ts";
import { computeNow } from "./merge-compute.ts";
import * as MergeOps from "./merge-ops.ts";
import * as MergeSql from "./merge-sql.ts";
import * as MergePath from "./merge-path.ts";
import * as MergeReviewers from "./merge-reviewers.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;

interface MergeComputeMessage {
  readonly type: "merge/compute";
  readonly number: number;
}

interface MergeBaseMessage {
  readonly type: "merge/base";
  readonly baseRef: string;
  /** The last pull number marked; the next page starts after it. */
  readonly after: number;
}

interface MergeAutoMessage {
  readonly type: "merge/auto";
  readonly number: number;
}

interface MergeSweepMessage {
  readonly type: "merge/sweep";
}

type MergeMessage =
  | MergeComputeMessage
  | MergeBaseMessage
  | MergeAutoMessage
  | MergeSweepMessage;

/**
 * merge/compute. May be dropped: its mark is cleared as it starts, so the next cause (a push, a
 * base move) queues another, and a throw (the engine unreachable) leaves the facts unknown.
 */
async function receiveMergeCompute(
  access: Repo.ContextAccess,
  message: MergeComputeMessage,
): Promise<void> {
  await computeNow(access, message.number);
  // A queue landing that waited on this (code owners for the base's new tip) goes again.
  MergeQueueOps.computed(access, message.number, Date.now());
}

/**
 * The enabler as can() judges them now; a refusal turns auto-merge off (disabled, with why) and
 * answers null. An agent's, refused, is put down as its stop's when that's why (merge-arranged.ts, ≤ 2).
 */
async function enablerOf(
  access: Repo.ContextAccess,
  number: number,
  baseRef: string,
  now: number,
): Promise<Awaited<ReturnType<typeof canStill>> | null> {
  try {
    return await canStill(
      access,
      MergeSql.selectAutoMergeAct(access.context.sql, number),
      "pulls:merge",
      { ref: "refs/heads/" + baseRef },
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    await MergeArranged.settle(access, MergeQueuePath.domainPath, number);
    if (MergeSql.selectAutoMerge(access.context.sql, number) === null)
      return null;
    const lost = enablerLost(error);
    if (lost === null) {
      // Passing: it stays on, and the next cause (a push, a review, a check) tries again.
      console.info(
        `merge/auto: pull ${String(number)} waits: its enabler is refused for now: ${error.message}`,
      );
      return null;
    }
    // As GitHub does when whoever turned it on loses write: auto_merge_disabled, with why.
    MergeOps.disableAutoMerge(access, null, number, lost, now);
    return null;
  }
}

/**
 * Why the enabler's refusal turns auto-merge off, or null for one that passes: a locked branch
 * (an admin unlocks it), a rate refusal or any other 4xx that isn't about who they are. Off: their
 * access gone (403, 404), or their grant ended since they turned it on (401).
 */
function enablerLost(error: HttpError): string | null {
  if (error.status === 401) return "their grant ended: " + error.message;
  if (error.status === 404) return "the enabler may no longer merge here";
  if (error.status !== 403) return null;
  if (error.message.startsWith(BRANCH_LOCKED)) return null;
  return "the enabler may no longer merge: " + error.message;
}

/**
 * merge/auto: when the gate passes for anyone, merge through MergePath as the auto-merge's enabler,
 * judged as they stand now (canStill: their role, their grant, the base's protection), with no
 * bypass: auto-merge waits for the rule, as GitHub's does. A refusal the enabler can't wait out
 * (their path grants, their access gone) turns auto-merge off with why; a moved head or base, or a
 * gate that closed again, waits for the next cause. A transient failure throws and is dropped (the
 * next cause queues another attempt).
 */
async function receiveMergeAuto(
  access: Repo.ContextAccess,
  message: MergeAutoMessage,
): Promise<void> {
  // Turned on by approving a merge decision: only while that decision holds for this head.
  if (!DecisionsOps.autoMergeHolds(access, message.number)) {
    // Cleared, so a re-approval or a re-enable queues the next attempt.
    MergeSql.clearAttempt(access.context.sql, message.number);
    console.info(
      `merge/auto: pull ${String(message.number)} waits: the merge decision behind its auto-merge no longer holds`,
    );
    return;
  }
  const now = Date.now();
  const pull = PullsSql.selectRow(access.context.sql, message.number);
  if (pull === undefined) return;
  // A base that merges through a queue: auto-merge enters it as its enabler (GitHub's behavior),
  // judged as can() answers them now, and the queue judges readiness (a head behind the base is
  // the queue's to build on). Not ready yet, or full: auto-merge stays on for the next cause.
  if (MergeQueueOps.hasQueue(access.context.sql, pull.baseRef)) {
    const queued = MergeOps.attemptQueued(access, message.number);
    if (queued === null) return;
    const enabler = await enablerOf(access, message.number, pull.baseRef, now);
    if (enabler === null) return;
    // The enabler queues only what their path grants cover, as PUT /pulls/:n/queue checks it.
    const paths = await MergePath.queuePathsRefusal(
      access,
      enabler.paths,
      message.number,
    );
    if (paths !== null) {
      if (paths.type === "paths")
        MergeOps.autoMergeRefused(
          access,
          message.number,
          { refused: "paths", reason: paths.message },
          Date.now(),
        );
      else
        console.info(
          `merge/auto: pull ${String(message.number)} waits: ${paths.message}`,
        );
      return;
    }
    const reviewers = await MergeReviewers.reviewersToMerge(
      access,
      message.number,
    );
    try {
      MergeQueueOps.enqueue(
        access,
        MergeQueuePath.domainPath,
        { acting: actingOf(access, enabler), bypass: false, reviewers },
        message.number,
        { expectedHead: pull.headOid },
        Date.now(),
      );
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      console.info(
        `merge/auto: pull ${String(message.number)} can't enter the queue yet: ${error.message}`,
      );
    }
    return;
  }
  if (MergeSql.selectAutoMerge(access.context.sql, message.number) === null) {
    MergeSql.clearAttempt(access.context.sql, message.number);
    return;
  }
  const due = MergeOps.attemptDue(
    access,
    message.number,
    await MergeReviewers.reviewersToMerge(access, message.number),
  );
  if (due === null) return;
  const { auto } = due;
  const answer = await enablerOf(access, message.number, pull.baseRef, now);
  if (answer === null) return;
  const out = await MergePath.merge(
    access,
    {
      acting: actingOf(access, answer),
      bypass: false,
      paths: answer.paths,
      auto: true,
    },
    message.number,
    {
      method: auto.method,
      commitTitle: auto.commitTitle ?? undefined,
      commitMessage: auto.commitMessage ?? undefined,
    },
  );
  if (out.ok) return;
  if (out.type === "hooks")
    MergeOps.autoMergeRefused(
      access,
      message.number,
      { refused: "hooks", lines: out.message.split("\n") },
      Date.now(),
    );
  else if (out.type === "paths" || out.type === "over-limit")
    MergeOps.autoMergeRefused(
      access,
      message.number,
      { refused: "paths", reason: out.message },
      Date.now(),
    );
  else
    console.info(
      "merge/auto: pull " + String(message.number) + " waits: " + out.message,
    );
}

/** merge/sweep: one step. Never lets a throw out; the sweep's mark stays set, so it reschedules. */
function receiveMergeSweep(
  access: Repo.ContextAccess,
  message: MergeSweepMessage,
): void {
  const now = Date.now();
  try {
    MergeOps.sweep(access, now);
  } catch (error) {
    console.error(
      "merge/sweep failed; retrying in an hour:",
      error instanceof Error ? error.message : String(error),
    );
    QueueSql.enqueue(access.context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + SWEEP_RETRY_MS,
    });
  }
}

async function receiveMergeMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: MergeMessage,
): Promise<void> {
  const access: Repo.ContextAccess = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  switch (message.type) {
    case "merge/compute":
      return receiveMergeCompute(access, message);
    case "merge/base":
      MergeOps.baseStep(access, message.baseRef, message.after, Date.now());
      return;
    case "merge/auto":
      return receiveMergeAuto(access, message);
    case "merge/sweep":
      receiveMergeSweep(access, message);
      return;
  }
}

const mergePolicies: Queue.Policies<MergeMessage> = {
  "merge/compute": {
    kind: "may-be-dropped",
    why: "Ordered behind the push that queued it and coalesced per pull by its mark, which clears as it starts: a lost compute leaves the pull's mergeability unknown until the next push or base move queues another. Engine, directory batch, Tenant team lookup, a fork head's loan of its packs (forks/lend), and the Tenant's roles of the code owners it asks to review, once per head (merge-compute.ts askOwners).",
    cost: 5,
  },
  "merge/base": {
    kind: "may-be-dropped",
    why: "Pages a moved base's open pulls into merge/compute so no step grows with the pulls. Local SQL only; a lost page leaves those pulls' checks at the old tip until their next push or the base's next move.",
    cost: 0,
  },
  "merge/auto": {
    kind: "may-be-dropped",
    why: "Queued when a pull with auto-merge may have become mergeable (a check, a review, a compute), coalesced by its mark: a lost attempt waits for the next such cause. can() as the enabler 1, the reviewers' roles ≤1 (merge-reviewers.ts), then MergePath's ≤12 (merge-path.ts), or on a queue's base the path check's ≤2 (forks/lend, the dry run).",
    cost: 14,
  },
  "merge/sweep": {
    kind: "must-not-be-lost",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version past the window, counted against the payer.",
    cost: 0,
  },
};

export type {
  MergeMessage as Message,
  MergeComputeMessage as ComputeMessage,
  MergeBaseMessage as BaseMessage,
  MergeAutoMessage as AutoMessage,
  MergeSweepMessage as SweepMessage,
};
export {
  receiveMergeMessage as receive,
  mergePolicies as policies,
  enablerLost,
};
