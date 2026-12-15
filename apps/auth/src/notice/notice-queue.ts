// The notice aspect's Workers Queue consumer (backend-queue): githost-usage-notice, what repo's
// Tenant tells Account when its payer crosses 80% or 100% of its plan's CI minutes (lib's Inbound;
// repo never calls auth). Per message the payer's Account records the notice (POST /notices/usage,
// 1 call), which its own queue delivers to its people's Inboxes. Acked, retried and dead-lettered as
// session-queue.ts's consumers are.
import type { MessageBatch } from "@cloudflare/workers-types";
import * as Inbound from "@githost/lib/inbound";
import type { Env } from "../cloudflare.ts";
import { consume } from "../session/session-queue.ts";
import { signService } from "../sign.ts";
import * as NoticeClient from "./notice-client.ts";

/** One githost-usage-notice message: the payer's Account records it. */
async function usageNoticeOne(
  env: Env,
  message: Inbound.UsageNoticeMessage,
): Promise<void> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "usage-notice",
    aud: ["auth"],
    acting: { for: message.tenantId },
    rid: crypto.randomUUID(),
  });
  await NoticeClient.usageNotice(
    { AccountDomain: env.AccountDomain, token },
    { accountId: message.tenantId },
    message,
  );
}

/** githost-usage-notice's batch. */
async function consumeUsageNotice(
  env: Env,
  batch: MessageBatch<unknown>,
): Promise<void> {
  await consume(env, batch, Inbound.isUsageNoticeMessage, usageNoticeOne);
}

export { consumeUsageNotice, usageNoticeOne };
