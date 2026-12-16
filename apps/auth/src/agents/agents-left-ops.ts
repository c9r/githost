// A member left an organization (rev-authority A2b): at its Account, the tokens they made for each
// of its agents end, a page of agents a step (MemberLeft's cursor), each agent's Account asked to
// revoke them (POST /tokens/made-by, 1 each). Their authority over the agents themselves already ends
// at the time of each call (AccountOps.isChainMember); this ends the credentials they took with them.
// Those agents can do nothing there any more, so its owners are told which stopped, once.
import { reads } from "@githost/directory/d1";
import { accountsByIds } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import { signService } from "../sign.ts";
import * as AgentsSql from "./agents-sql.ts";

/** Agents a step asks: each one call. */
const MEMBER_LEFT_PAGE = 8;

/** A step's subrequests at most: the first one's directory read of who left, and its agents. */
const MEMBER_LEFT_COST = 1 + MEMBER_LEFT_PAGE;

/** Stopped agents the owners' notice names; it counts the rest. */
const STOPPED_NAMED = 3;

/** After a failed call, the step is tried again this much later: 30 s. */
const MEMBER_LEFT_RETRY_MS = 30_000;

function queueStep(
  context: Account.Context,
  memberId: number,
  scheduled: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: "agents/member-left", memberId },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled },
  );
}

/**
 * POST /agents/member-left: `memberId` left this organization at `at` (the githost-member-left
 * consumer, under `S(auth, member-left)`). The walk starts, or starts again for a newer leaving;
 * an older or repeated message changes nothing. No call: the walk runs on the queue.
 */
function memberLeft(
  context: Account.Context,
  memberId: number,
  at: number,
  now: number,
): void {
  if (context.entity.type !== "Organization")
    throw new HttpError({
      status: 422,
      type: "not-organization",
      message: "Only an organization's members leave it",
    });
  context.storage.transactionSync(() => {
    if (AgentsSql.putMemberLeft(context.sql, memberId, at))
      queueStep(context, memberId, now);
  });
}

/**
 * Tell the organization's owners which agents stopped because `memberId` left at `at`: once per
 * leaving, naming a few and counting the rest. Nothing when they headed no live agent. The directory
 * says who they were (1).
 */
async function noticeStopped(
  context: Account.Context,
  memberId: number,
  at: number,
): Promise<void> {
  const { sql, env, entity } = context;
  if (AgentsSql.selectHeadedBy(sql, memberId, 1).total === 0) return;
  const people = await accountsByIds(reads(env.directory), [memberId]);
  const who = people.get(memberId)?.login ?? "A member";
  // Read after the await: an agent adopted meanwhile isn't stopped.
  const { names, total } = AgentsSql.selectHeadedBy(
    sql,
    memberId,
    STOPPED_NAMED,
  );
  if (total === 0) return;
  const org = entity.login;
  const more = total - names.length;
  const named =
    names.map((name) => org + "/" + name).join(", ") +
    (more === 0 ? "" : " and " + String(more) + " more");
  NoticeOps.record(
    context,
    "creator-left:" + String(memberId) + ":" + String(at),
    who +
      " left " +
      org +
      ", so " +
      (total === 1 ? "an agent" : String(total) + " agents") +
      " there stopped: " +
      named +
      ". An owner can adopt " +
      (total === 1 ? "it" : "them") +
      " to bring " +
      (total === 1 ? "it" : "them") +
      " back.",
    "/orgs/" + encodeURIComponent(org) + "/agents",
    Date.now(),
  );
}

/**
 * One step: the first tells the owners what stopped (noticeStopped, 1). Then up to MEMBER_LEFT_PAGE
 * agents past the cursor have the member's tokens revoked, in order; the cursor moves past each that
 * answered. A failure stops the step there and tries again later; a full page queues the next at
 * once; a short one ends the walk. Never throws.
 */
async function step(context: Account.Context, memberId: number): Promise<void> {
  const walk = AgentsSql.selectMemberLeft(context.sql, memberId);
  if (walk === undefined) return;
  if (walk.after === 0) {
    try {
      await noticeStopped(context, memberId, walk.at);
    } catch (error) {
      console.error("member-left: the owners' notice", memberId, error);
      queueStep(context, memberId, Date.now() + MEMBER_LEFT_RETRY_MS);
      return;
    }
  }
  const ids = AgentsSql.ownedIdsAfter(
    context.sql,
    walk.after,
    MEMBER_LEFT_PAGE,
  );
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "member-left",
    aud: ["auth"],
    acting: { for: memberId },
    rid: crypto.randomUUID(),
  });
  let after = walk.after;
  for (const accountId of ids) {
    try {
      await CredentialClient.revokeTokensMadeBy(
        { AccountDomain: context.env.AccountDomain, token },
        { accountId },
        memberId,
      );
    } catch (error) {
      console.error("member-left: an agent didn't answer", accountId, error);
      AgentsSql.advanceMemberLeft(context.sql, memberId, after);
      queueStep(context, memberId, Date.now() + MEMBER_LEFT_RETRY_MS);
      return;
    }
    after = accountId;
  }
  // A newer leaving heard during the calls restarted the walk: leave its cursor alone.
  if (AgentsSql.selectMemberLeft(context.sql, memberId)?.at !== walk.at) return;
  if (ids.length < MEMBER_LEFT_PAGE) {
    AgentsSql.deleteMemberLeft(context.sql, memberId);
    return;
  }
  AgentsSql.advanceMemberLeft(context.sql, memberId, after);
  queueStep(context, memberId, Date.now());
}

export { MEMBER_LEFT_COST, memberLeft, step };
