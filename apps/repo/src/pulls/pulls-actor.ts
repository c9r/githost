// The pulls aspect's actor messages (queue.ts's conventions):
// - pulls/sweep, the retention sweep. A kept version arms it through the aspect's mark
//   (PullsOps.keep), so a burst of edits enqueues one message; each run purges one bounded page and
//   schedules the next, or clears the mark.
// - pulls/outdate, a push's follow-up. The push moved its pulls' heads in its own transaction
//   (MergeQueueOps.pushedHead) but can't read the engine there, so this reads the paths the push
//   changed and outdates the review comments on them.
import type { CodeActions } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { grantWith } from "../code/code-ops.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import { ZERO_OID } from "../refs/refs.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsOps from "./pulls-ops.ts";
import * as PullsSql from "./pulls-sql.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;

/** The changed paths one outdate reads per side, the engine's own cap (owners::MAX_PATHS). */
const OUTDATE_PATHS = 1000;
/** Failed path reads before an outdate gives up and outdates every comment the push came before. */
const OUTDATE_TRIES = 5;
const OUTDATE_RETRY_MS = 30_000;

interface PullsSweepMessage {
  readonly type: "pulls/sweep";
}

/** A push moved the head of pulls `numbers` from `before` (ZERO_OID: a branch created) to `after`, at `at`. */
interface PullsOutdateAsk {
  readonly numbers: readonly number[];
  readonly before: Repo.Oid;
  readonly after: Repo.Oid;
  readonly forced: boolean;
  readonly at: number;
}

/** pulls/outdate: an outdate ask, and how many path reads have failed so far. */
interface PullsOutdateMessage extends PullsOutdateAsk {
  readonly type: "pulls/outdate";
  readonly tries: number;
}

type PullsMessage = PullsSweepMessage | PullsOutdateMessage;

/** Queue the outdate for a push that moved pulls' heads: one insert, inside the push's transaction. */
function enqueueOutdate(context: Repo.Context, move: PullsOutdateAsk): void {
  if (move.numbers.length === 0) return;
  QueueSql.enqueue(
    context.sql,
    { type: "pulls/outdate", ...move, tries: 0 } satisfies PullsOutdateMessage,
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * pulls/sweep: one step. It never lets a throw out: a failed step rolls back, and the mark stays set,
 * so it schedules its own retry (nothing else would enqueue it while the mark is set).
 */
function receivePullsSweep(
  context: Repo.Context,
  message: PullsSweepMessage,
): void {
  const now = Date.now();
  try {
    // The freed bytes go off the payer's usage with the shell's stored-bytes counter (plat-actors).
    PullsOps.sweep({ context, claims: undefined, iss: undefined }, now);
  } catch (error) {
    console.error(
      "pulls/sweep failed; retrying in an hour:",
      error instanceof Error ? error.message : String(error),
    );
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + SWEEP_RETRY_MS,
    });
  }
}

/**
 * The paths `theirs` changes since its merge base with `ours`, or null when that can't be read
 * whole (refused, or past OUTDATE_PATHS). One engine call.
 */
async function changedSince(
  context: Repo.Context,
  ours: Repo.Oid,
  theirs: Repo.Oid,
  borrowed: readonly string[],
): Promise<string[] | null> {
  const answer = await context.ports.engine.code<
    CodeActions["mergeability"]["answer"]
  >(await grantWith(context, null, "code", borrowed), "mergeability", {
    ours,
    theirs,
    methods: [],
    paths: OUTDATE_PATHS,
  });
  if (!answer.ok) throw new Error("engine: " + answer.message);
  const paths = answer.value.paths;
  return paths === undefined || paths.truncated ? null : paths.paths;
}

/**
 * The paths a push changed for a comment written before it: before..after on a fast-forward. A
 * rewrite also undid what before had past their merge base, so that side is read too (2 calls).
 * Null when either side can't be read whole, or there's no before (a branch created): every
 * comment the push came before is outdated then.
 */
async function pushedPaths(
  context: Repo.Context,
  m: PullsOutdateMessage,
): Promise<string[] | null> {
  if (m.before === ZERO_OID) return null;
  // The pulls share one head: a fork's lends its packs once for both reads (forks/lend, 1).
  const borrowed = await ForksOps.borrowedFor(context, m.numbers[0] ?? null, [
    m.before,
    m.after,
  ]);
  const ahead = await changedSince(context, m.before, m.after, borrowed);
  if (ahead === null || !m.forced) return ahead;
  const undone = await changedSince(context, m.after, m.before, borrowed);
  return undone === null ? null : [...new Set([...ahead, ...undone])];
}

/**
 * pulls/outdate: never lets a throw out. A failed read is retried OUTDATE_TRIES times, 30 s apart;
 * then every comment the push came before is outdated, which only ever hides a line that may still
 * be right (the comment still shows against its own commit), never shows one that's wrong.
 */
async function receivePullsOutdate(
  context: Repo.Context,
  message: PullsOutdateMessage,
): Promise<void> {
  let paths: string[] | null;
  try {
    paths = await pushedPaths(context, message);
  } catch (error) {
    if (message.tries + 1 < OUTDATE_TRIES) {
      QueueSql.enqueue(
        context.sql,
        { ...message, tries: message.tries + 1 },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: Date.now() + OUTDATE_RETRY_MS,
        },
      );
      return;
    }
    console.error(
      "pulls/outdate: the push's paths couldn't be read; outdating every earlier comment:",
      error instanceof Error ? error.message : String(error),
    );
    paths = null;
  }
  context.storage.transactionSync(() => {
    for (const number of message.numbers)
      PullsSql.outdateCommentsBefore(context.sql, number, paths, message.at);
  });
}

async function receivePullsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: PullsMessage,
): Promise<void> {
  switch (message.type) {
    case "pulls/sweep":
      receivePullsSweep(access.context, message);
      return;
    case "pulls/outdate":
      await receivePullsOutdate(access.context, message);
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

const pullsPolicies: Queue.Policies<PullsMessage> = {
  "pulls/sweep": {
    kind: "must-not-be-lost",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version and tombstone past the window, counted against the payer.",
    cost: 0,
  },
  "pulls/outdate": {
    kind: "must-not-be-lost",
    why: "Queued because the push's transaction can't read the engine. Lost, review comments would keep lines the push changed and show them against the wrong text; nothing else would outdate them. A failed read schedules its own retry, and the last one outdates every earlier comment.",
    // Two mergeability calls on a rewrite (each side's paths), and a fork head's loan.
    cost: 3,
  },
};

export type {
  PullsMessage as Message,
  PullsSweepMessage as SweepMessage,
  PullsOutdateAsk as OutdateAsk,
  PullsOutdateMessage as OutdateMessage,
};
export {
  OUTDATE_PATHS,
  OUTDATE_TRIES,
  enqueueOutdate,
  receivePullsMessage as receive,
  pullsPolicies as policies,
};
