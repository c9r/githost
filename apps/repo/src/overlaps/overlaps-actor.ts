// The overlaps aspect's actor messages (queue.ts's conventions; overlaps-ops.ts):
// - overlaps/check: one step of a pull request's `overlaps` check run, a page of the open branches'
//   rows. Queued for the pages past the first, and for a pull request another one's check gained or
//   lost. Local SQL only.
// - overlaps/sweep: the default branch moved; a page of branches measured again against it, one
//   engine call, and the branches whose work it now holds lose their rows.
// - overlaps/measure: one branch measured whole (a force-push), one engine call.
// - overlaps/pulls: the backfill's page of open pull requests, each asked its merge/compute.
// - overlaps/watched: a file every agent works by changed on the default branch; each agent with
//   open work here is told once.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as OverlapsOps from "./overlaps-ops.ts";

/** Retry a failed step after a minute. */
const RETRY_MS = 60_000;

type OverlapsMessage =
  | OverlapsOps.CheckMessage
  | OverlapsOps.SweepMessage
  | OverlapsOps.WatchedMessage;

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
    if (message.type === "overlaps/check")
      OverlapsOps.receiveCheck(self, message, now);
    else if (message.type === "overlaps/watched")
      OverlapsOps.receiveWatched(self, message, now);
    else await OverlapsOps.sweepStep(self, message, now);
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
}

const overlapsPolicies: Queue.Policies<OverlapsMessage> = {
  "overlaps/check": {
    kind: "may-be-dropped",
    why: "Local SQL only: a page of at most PAGE + 1 rows, then the check run at the end. A lost step leaves a pull request's overlaps check as it was until its next merge/compute (a push, a base move, the merge gate), which writes it again.",
    cost: 0,
    rows: { read: 250, written: 60 },
  },
  "overlaps/sweep": {
    kind: "may-be-dropped",
    why: "One engine call (overlap-paths, ≤ SWEEP_PAGE branches) and ≤ SWEEP_PAGE rows. A lost step leaves branches the default branch took in showing until its next move sweeps again; each read still names only open branches' rows.",
    cost: 1,
    rows: { read: 250, written: 40 },
  },
  "overlaps/pulls": {
    kind: "may-be-dropped",
    why: "Local SQL only: at most SWEEP_PAGE merge/computes queued. A lost step leaves the open pull requests after it without rows until their next merge/compute (a push, a base move, the merge gate).",
    cost: 0,
    rows: { read: 250, written: 100 },
  },
  "overlaps/watched": {
    kind: "may-be-dropped",
    why: "Local SQL only: at most PAGE + 1 rows read and an outbox put for each agent among them. A lost step leaves agents with open work not told of one change to AGENTS.md, CLAUDE.md or CODEOWNERS on the default branch; the file itself is as changed, and the next change tells them.",
    cost: 0,
    rows: { read: 250, written: 250 },
  },
  "overlaps/measure": {
    kind: "may-be-dropped",
    why: "One engine call for one branch. A lost step leaves a force-pushed branch's row as the push's own paths joined to what it held, until the next push or sweep.",
    cost: 1,
    rows: { read: 250, written: 80 },
  },
};

export type { OverlapsMessage as Message };
export { receiveOverlapsMessage as receive, overlapsPolicies as policies };
