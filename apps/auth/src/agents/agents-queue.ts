// The agents aspect's Workers Queue consumer (backend-queue): githost-member-left, what repo's Tenant
// tells Account when a member leaves an organization (lib's Inbound; repo never calls auth). Per
// message the organization's Account starts its walk (POST /agents/member-left, 1 call), which
// ends the tokens the member made for its agents on its own queue. Acked, retried and dead-lettered
// as session-queue.ts's consumers are.
import type { MessageBatch } from "@cloudflare/workers-types";
import * as Inbound from "@githost/lib/inbound";
import type { Env } from "../cloudflare.ts";
import { consume } from "../session/session-queue.ts";
import { signService } from "../sign.ts";
import * as AgentsClient from "./agents-client.ts";

/** One githost-member-left message: the organization's Account starts the walk. */
async function memberLeftOne(
  env: Env,
  message: Inbound.MemberLeftMessage,
): Promise<void> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "member-left",
    aud: ["auth"],
    acting: { for: message.memberId },
    rid: crypto.randomUUID(),
  });
  await AgentsClient.memberLeft(
    { AccountDomain: env.AccountDomain, token },
    { accountId: message.orgId },
    { memberId: message.memberId, at: message.at },
  );
}

/** githost-member-left's batch. */
async function consumeMemberLeft(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(env, batch, Inbound.isMemberLeftMessage, memberLeftOne);
}

export { consumeMemberLeft, memberLeftOne };
