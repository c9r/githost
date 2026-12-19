// A push to refs/for/<branch>[%topic=<t>] (main's propose): it opens a pull request whose head is
// the pushed commit and no branch, or moves the head of the newest open one its author proposed to
// that base under that topic. refs/for/* itself is never stored. Called from the push's commit
// (git-receive.ts applyReceive), one ref at a time inside the push's transaction, with no call: the
// title comes from the push's `-o title=`, else the commit's subject, which the engine's receive
// answered with the tip (TipInfo.subject).
//
// A proposal's head moves only by another such push; it shows as refs/pull/<n>/head (git fetch,
// the API's head.ref), and CI and the merge read it as they read any pull's head oid.
import * as Acts from "../acts/acts.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsActor from "../pulls/pulls-actor.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as RefsSql from "../refs/refs-sql.ts";

/** One refs/for ref's proposal: where, under which topic, the pushed commit, and its words. */
interface Proposal {
  /** The base branch's short name. */
  readonly base: string;
  readonly topic: string;
  readonly head: Repo.Oid;
  readonly title: string;
  /** `-o description=`: the body of a new pull, and of an updated one when given; null without. */
  readonly description: string | null;
  /** HeadMove.pastPaths: it changes files its pusher may not, or nobody could say. */
  readonly pastPaths: boolean;
}

/** What a proposal did: the pull's number, and whether it opened it. */
interface Proposed {
  readonly number: number;
  readonly created: boolean;
}

/**
 * Open or update `p`'s pull request as `acting` (the pusher), in the caller's transaction. Throws
 * an HttpError (4xx) the caller reports on the ref: a base that isn't a branch here, no commits
 * between it and the head, a blank or long title or body.
 */
function propose(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  p: Proposal,
  now: number,
): Proposed {
  const { context } = access;
  const { sql } = context;
  const open = PullsSql.selectOpenProposal(
    sql,
    acting.actor.accountId,
    p.base,
    p.topic,
  );
  if (open === undefined) {
    const number = PullsOps.openProposal(
      access,
      acting,
      {
        base: p.base,
        topic: p.topic,
        head: p.head,
        title: p.title,
        body: p.description ?? "",
      },
      now,
    );
    MergeOps.opened(access, number, p.base, now);
    return { number, created: true };
  }
  const row = PullsSql.selectRow(sql, open);
  if (row === undefined) throw new Error("proposal " + String(open) + " gone");
  if (row.headOid !== p.head)
    moveProposal(
      access,
      acting,
      {
        number: open,
        head: p.head,
        pastPaths: p.pastPaths,
        addsToHead: false,
      },
      now,
    );
  if (p.description !== null)
    IssuesOps.editIssue(
      access,
      acting,
      { number: open, patch: { body: p.description }, mentions: [] },
      now,
    );
  return { number: open, created: false };
}

/**
 * Move proposal `move.number`'s head to `move.head` as `acting`, in the caller's transaction: a new revision
 * against the base's tip now (main's newRevision), approvals as the base's rule says, and the
 * comments the change outdates. A refs/for push's update, and a commit githost makes on the proposal
 * (an applied suggestion).
 */
function moveProposal(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  move: Pick<PullsOps.HeadMove, "number" | "head" | "pastPaths"> & {
    /**
     * githost made the commit on top of the proposal's head, for whoever asked: it carries all the
     * proposal changes, so it's held to the limits of whoever brought that head as well as theirs,
     * and its runs get secrets only if that head's would. A push's is its pusher's own to vouch for.
     */
    readonly addsToHead: boolean;
  },
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const { number, head } = move;
  const row = PullsSql.selectRow(sql, number);
  if (row === undefined)
    throw new Error("proposal " + String(number) + " gone");
  const base =
    RefsSql.select(sql, "refs/heads/" + row.baseRef)?.oid ?? row.baseOid;
  MergeQueueOps.headMoved(
    access,
    MergeQueuePath.domainPath,
    acting,
    {
      number,
      head,
      base,
      forced: false,
      act: move.addsToHead
        ? Acts.heldTo(
            acting.act,
            PullsSql.selectHeadAct(sql, number, row.headOid) ?? Acts.nobody,
          )
        : acting.act,
      pastPaths: move.pastPaths,
      changedPaths: [],
      keepApprovals:
        MergeOps.ruleFor(sql, row.baseRef)?.rule.reviews?.dismissStale !== true,
    },
    now,
  );
  PullsActor.enqueueOutdate(context, {
    numbers: [number],
    before: row.headOid,
    after: head,
    forced: false,
    at: now,
  });
}

export type { Proposal, Proposed };
export { moveProposal, propose };
