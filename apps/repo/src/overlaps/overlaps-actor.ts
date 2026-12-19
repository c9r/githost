// The overlaps aspect's actor message (queue.ts's conventions): overlaps/check, one step of a pull
// request's `overlaps` check run, a page of the open pull requests' rows (overlaps-ops.ts). Queued
// for the pages past the first, and for a pull request another one's check gained or lost.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as OverlapsOps from "./overlaps-ops.ts";

/** Retry a failed step after a minute. */
const RETRY_MS = 60_000;

type OverlapsMessage = OverlapsOps.CheckMessage;

async function receiveOverlapsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: OverlapsMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  const self: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  try {
    OverlapsOps.receiveCheck(self, message, now);
  } catch (error) {
    console.error(
      message.type + " failed; retrying:",
      error instanceof Error ? error.message : String(error),
    );
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + RETRY_MS,
    });
  }
  return Promise.resolve();
}

const overlapsPolicies: Queue.Policies<OverlapsMessage> = {
  "overlaps/check": {
    kind: "may-be-dropped",
    why: "Local SQL only: a page of at most PAGE + 1 rows, then the check run at the end. A lost step leaves a pull request's overlaps check as it was until its next merge/compute (a push, a base move, the merge gate), which writes it again.",
    cost: 0,
  },
};

export type { OverlapsMessage as Message };
export { receiveOverlapsMessage as receive, overlapsPolicies as policies };
