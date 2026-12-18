// What an agent holds here, for its page, and a retired agent's work handed back (agent-work.ts).
// auth calls a hand-back again when an answer was lost, so every step of it is safe to repeat.
import * as Acts from "../acts/acts.ts";
import { errorText } from "@githost/lib/http-error";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import * as Issues from "../issues/issues.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { recorded } from "../repo/acting.ts";
import { forgetStanding } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as Reach from "../tenant/reach/reach.ts";
import * as AgentWork from "./agent-work.ts";

/**
 * GET /agent-work/:agentId: the pull requests it has set to merge by themselves and the runs it
 * started that go on. Once it's stopped none of those merges happens: whoever would act for it asks
 * its home first (can.ts arrangementEnded). No subrequest.
 */
function held(access: Repo.ContextAccess, agentId: number): AgentWork.Answer {
  const { sql, entity } = access.context;
  const numbers = [
    ...new Set([
      ...MergeSql.selectArmedBy(sql, agentId),
      ...MergeQueueSql.selectEnteredBy(sql, agentId),
    ]),
  ].toSorted((a, b) => a - b);
  return {
    merging: numbers.length,
    pulls: numbers.slice(0, AgentWork.MAX_NAMED).map((number) => ({
      number,
      title: IssuesSql.select(sql, entity.repoId, number)?.title ?? "",
    })),
    ...CiRunsSql.selectUnfinishedOf(sql, agentId, AgentWork.MAX_NAMED),
  };
}

/**
 * POST /hand-back: a retired agent's work here goes to `to`, who answers for it now (its creator), in
 * one transaction, at most MAX_HANDED of each kind. Its assignments become `to`'s, its review
 * requests ask `to` instead (or just end, on `to`'s own pull request), `to` is assigned its open
 * pull requests, and the reviews it asked for on them end. Each event names the agent it came from (handedFrom), done as `to` with the role the
 * Tenant gives it here now (1), never one assumed from the agent's: an agent's own pull request needs
 * no role, and `to`'s may have ended since. Where `to` may not be assigned here, the agent is only
 * taken off its assignments and review requests, by githost itself, and those are unreached. What's
 * handed isn't found again, so a repeat hands only what's left. Its auto-merges don't go to anyone:
 * they end with it (can.ts arrangementEnded), and the next page that shows one asks afresh.
 */
async function handBack(
  access: Repo.ContextAccess,
  body: AgentWork.HandBackBody,
  now: number,
): Promise<AgentWork.HandBackAnswer> {
  const { context } = access;
  const { sql, entity } = context;
  const { agentId, ownerId, to } = body;
  forgetStanding(context, agentId);
  const limit = AgentWork.MAX_HANDED;
  const handedFrom: Issues.HandedFrom = { accountId: agentId, ownerId };
  const answer = await context.ports.tenant.roles(entity.tenantId, {
    repos: [entity.repoId],
    accounts: [to.accountId],
    assignable: true,
    chains: Reach.chainsOf([to.accountId, ...to.chain]),
  });
  const role = answer.roles.find(
    (r) => r.repoId === entity.repoId && r.accountId === to.accountId,
  )?.role;
  const acting: Issues.Acting | null =
    role === undefined
      ? null
      : // With the role the Tenant just gave it.
        recorded({
          actor: { accountId: to.accountId, ownerId: to.ownerId },
          act: {
            ...Acts.nobody,
            accountId: to.accountId,
            ownerId: to.ownerId,
            chain: to.chain,
            role,
            credential: { ...Acts.nobody.credential, kind: "service" },
          },
          role,
          relation: to.accountId === entity.ownerId ? "owner" : "collaborator",
        });
  const reached = acting !== null;
  return context.storage.transactionSync(() => {
    let handed = 0;
    let unreached = 0;
    const rowOf = (number: number): IssuesSql.IssueRow | undefined =>
      IssuesSql.selectRow(sql, number);
    // Each item in a savepoint of its own (nested transactions are savepoints): one that can't be
    // handed (a write refused for any reason) is only taken off the agent, logged, and counted
    // unreached, so the rest go and a repeat doesn't find it again. Without this, one such item made
    // every hand-back here fail, and auth's retirement tried it again forever.
    const each = (number: number, hand: () => void, drop: () => void): void => {
      try {
        context.storage.transactionSync(hand);
      } catch (error) {
        // Its words in the line itself: Workers logs keep an Error passed beside a string as its
        // stack alone (githost/program #349's refusal reached the log with no message).
        console.error(
          `hand-back: #${String(number)} couldn't be handed: ${errorText(error)}`,
          error,
        );
        drop();
        unreached++;
      }
    };
    const assigned = IssuesSql.selectOpenAssignedTo(sql, agentId, limit);
    for (const number of assigned) {
      const row = rowOf(number);
      if (row === undefined) continue;
      const others = IssuesSql.selectAssignees(sql, number).filter(
        (a) => a !== agentId,
      );
      const want =
        !reached ||
        others.includes(to.accountId) ||
        others.length >= Issues.MAX_ASSIGNEES
          ? others
          : [...others, to.accountId];
      each(
        number,
        () => {
          IssuesOps.setAssignees(access, acting, row, want, now, handedFrom);
          handed++;
          if (!reached) unreached++;
        },
        () => IssuesSql.deleteAssignee(sql, number, agentId),
      );
    }
    const requests = PullsSql.selectOpenRequestsOf(sql, agentId, limit);
    for (const number of requests) {
      const row = rowOf(number);
      if (row === undefined) continue;
      each(
        number,
        () => {
          PullsOps.swapReviewer(
            access,
            acting,
            number,
            agentId,
            !reached || row.authorId === to.accountId ? null : to.accountId,
            now,
            handedFrom,
          );
          handed++;
          if (!reached) unreached++;
        },
        () => PullsSql.deleteReviewer(sql, number, "account", agentId),
      );
    }
    // Its own pull requests stay its own where `to` can't take them: nothing of the agent's to undo.
    const authored = reached
      ? IssuesSql.selectOpenPullsWithout(
          sql,
          agentId,
          to.accountId,
          Issues.MAX_ASSIGNEES,
          limit,
        )
      : [];
    for (const number of authored) {
      const row = rowOf(number);
      if (row === undefined) continue;
      const have = IssuesSql.selectAssignees(sql, number);
      // Nothing of the agent's to take off: it stays its own pull request, unassigned.
      each(
        number,
        () => {
          IssuesOps.setAssignees(
            access,
            acting,
            row,
            [...have, to.accountId],
            now,
            handedFrom,
          );
          handed++;
        },
        () => undefined,
      );
    }
    // What it asked of others on its own pull requests: nobody is asking any more, so the request
    // ends (by githost itself) and stops reaching whoever it was asked of. `to`, now assigned the pull
    // request, asks again if it wants the review.
    const asked = PullsSql.selectOpenRequestsOn(sql, agentId, limit);
    for (const { number, reviewerId } of asked)
      each(
        number,
        () =>
          PullsOps.swapReviewer(
            access,
            null,
            number,
            reviewerId,
            null,
            now,
            handedFrom,
          ),
        () => PullsSql.deleteReviewer(sql, number, "account", reviewerId),
      );
    return {
      handed,
      unreached,
      more:
        assigned.length === limit ||
        requests.length === limit ||
        authored.length === limit ||
        asked.length === limit,
    };
  });
}

export { handBack, held };
