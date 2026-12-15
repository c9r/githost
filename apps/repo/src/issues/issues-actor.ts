// The issues aspect's actor messages: issues/sweep, the retention sweep (queue.ts's conventions). A
// kept version arms it through the aspect's mark (IssuesOps.keep), so a burst of edits enqueues one
// message; each run purges one bounded page and schedules the next, or clears the mark.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as IssuesOps from "./issues-ops.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;

interface IssuesSweepMessage {
  readonly type: "issues/sweep";
}

type IssuesMessage = IssuesSweepMessage;

/**
 * issues/sweep: one step. It never lets a throw out: a failed step rolls back, and the mark stays set,
 * so it schedules its own retry (nothing else would enqueue it while the mark is set).
 */
function receiveIssuesSweep(
  context: Repo.Context,
  message: IssuesSweepMessage,
): void {
  const now = Date.now();
  try {
    // The freed bytes go off the payer's usage with the shell's stored-bytes counter (plat-actors).
    IssuesOps.sweep({ context, claims: undefined, iss: undefined }, now);
  } catch (error) {
    console.error(
      "issues/sweep failed; retrying in an hour:",
      error instanceof Error ? error.message : String(error),
    );
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + SWEEP_RETRY_MS,
    });
  }
}

/** The aspect's one message type so far; a second one turns this into a switch on `type`. */
function receiveIssuesMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: IssuesMessage,
): Promise<void> {
  receiveIssuesSweep(access.context, message);
  return Promise.resolve();
}

const issuesPolicies: Queue.Policies<IssuesMessage> = {
  "issues/sweep": {
    kind: "must-not-be-lost",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version and tombstone past the window, counted against the payer.",
    cost: 0,
  },
};

export type { IssuesMessage as Message, IssuesSweepMessage as SweepMessage };
export { receiveIssuesMessage as receive, issuesPolicies as policies };
