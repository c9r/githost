// The issues aspect's actor messages: issues/sweep, the retention sweep (queue.ts's conventions). A
// kept version arms it through the aspect's mark (IssuesOps.keep), so a burst of edits enqueues one
// message; each run purges one bounded page and schedules the next, or clears the mark.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as IssuesClosing from "./issues-closing.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesDepsAway from "./issues-deps-away.ts";
import * as IssuesSubs from "./issues-subs.ts";
import * as IssuesXref from "./issues-xref.ts";

/** Retry a failed sweep after an hour: nothing is lost meanwhile, versions only wait longer. */
const SWEEP_RETRY_MS = 3_600_000;

interface IssuesSweepMessage {
  readonly type: "issues/sweep";
}

type IssuesMessage =
  | IssuesSweepMessage
  | IssuesClosing.ClosesMessage
  | IssuesClosing.PullClosesMessage
  | IssuesXref.Message
  | IssuesSubs.SubLinkDropMessage
  | IssuesDepsAway.DepsAwayMessage;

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

function receiveIssuesMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: IssuesMessage,
): Promise<void> {
  switch (message.type) {
    case "issues/sweep":
      receiveIssuesSweep(access.context, message);
      return Promise.resolve();
    case "issues/closes":
      return IssuesClosing.closesStep(
        { context: access.context, claims: undefined, iss: undefined },
        message,
        Date.now(),
      );
    case "issues/pull-closes":
      return IssuesClosing.pullClosesStep(
        { context: access.context, claims: undefined, iss: undefined },
        message,
        Date.now(),
      );
    case "issues/xref-out":
      return IssuesXref.outStep(access.context, message, Date.now());
    case "issues/xref-send":
      return IssuesXref.sendStep(access.context, message);
    case "issues/sub-link-drop":
      return IssuesSubs.subLinkDropStep(access.context, message);
    case "issues/dep-tell":
      return IssuesDepsAway.tellStep(access.context, message);
    case "issues/dep-state":
      IssuesDepsAway.stateStep(
        { context: access.context, claims: undefined, iss: undefined },
        message,
      );
      return Promise.resolve();
    case "issues/deps-private":
      IssuesDepsAway.privateStep({
        context: access.context,
        claims: undefined,
        iss: undefined,
      });
      return Promise.resolve();
    default:
      return Queue.unknownMessage(message);
  }
}

const issuesPolicies: Queue.Policies<IssuesMessage> = {
  ...IssuesXref.policies,
  ...IssuesSubs.subLinkPolicies,
  ...IssuesDepsAway.depsAwayPolicies,
  "issues/sweep": {
    kind: "must-not-be-lost",
    why: "The sweep's mark stays set while a step is queued, so nothing else re-enqueues it: a lost step would keep every later version and tombstone past the window, counted against the payer.",
    cost: 0,
  },
  "issues/closes": {
    kind: "must-not-be-lost",
    why: "A page of a default-branch move's commits read for closing keywords (issues-closing.ts): ordered after the move, and paged so no step grows with the push. Its range row is its record; a failed read is counted and retried, and a range that keeps failing is dropped, logged. Lost, the issues it names would stay open.",
    // The engine's log, the directory's owner login, and canStill when a folder's Project holds one.
    cost: 4,
    rows: { read: 40, written: 6 },
  },
  "issues/pull-closes": {
    kind: "must-not-be-lost",
    why: "A page of a squash-merged pull's own commits read for closing keywords (issues-closing.ts), which the squash commit doesn't carry: queued by the closing pass in its transaction, a page a step, PULL_COMMITS_MAX in all. A failed read is retried. Lost, the issues those commits name would stay open.",
    // A fork head's loan, the engine's log, the directory's owner login, and canStill for a folder's Project.
    cost: 5,
  },
};

export type { IssuesMessage as Message, IssuesSweepMessage as SweepMessage };
export { receiveIssuesMessage as receive, issuesPolicies as policies };
