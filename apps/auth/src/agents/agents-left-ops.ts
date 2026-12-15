// A member left an organization (rev-authority A2b): at its Account, the tokens they made for each
// of its agents end, a page of agents a step (MemberLeft's cursor), each agent's Account asked to
// revoke them (POST /tokens/made-by, 1 each). Their authority over the agents themselves already ends
// at the time of each call (AccountOps.isChainMember); this ends the credentials they took with them.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import { signService } from "../sign.ts";
import * as AgentsSql from "./agents-sql.ts";

/** Agents a step asks: each one call, so a step's subrequests stay this many. */
const MEMBER_LEFT_PAGE = 8;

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
 * One step: up to MEMBER_LEFT_PAGE agents past the cursor have the member's tokens revoked, in
 * order; the cursor moves past each that answered. A failure stops the step there and tries again
 * later; a full page queues the next at once; a short one ends the walk. Never throws.
 */
async function step(context: Account.Context, memberId: number): Promise<void> {
  const walk = AgentsSql.selectMemberLeft(context.sql, memberId);
  if (walk === undefined) return;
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

export { MEMBER_LEFT_PAGE, memberLeft, step };
