// The usage aspect's queued work: telling the payer's Account that its plan's storage, or this
// period's CI minutes, crossed 80% or 100%, so its people hear it (auth's notice aspect records it and delivers it to
// their Inboxes, as main's account notices did). Queued in the transaction that charged the
// crossing (usage-ops ciCharge records each level once a period) or settled it (settle), and sent on
// `githost-usage-notice`: repo never calls auth.
import type { UsageNoticeMessage } from "@githost/lib/inbound";
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";

/** The payer crossed `level` percent of its storage, or of its CI minutes in `period`. */
interface UsageNoticeQueued {
  readonly type: "usage/notice";
  readonly metric: UsageNoticeMessage["metric"];
  readonly period: string;
  readonly level: 80 | 100;
  /** Used and included when the level was crossed: bytes, or the period's CI minutes. */
  readonly used: number;
  readonly included: number;
  readonly plan: string;
  readonly at: number;
}

type UsageMessage = UsageNoticeQueued;

const usagePolicies: Queue.Policies<UsageMessage> = {
  "usage/notice": {
    kind: "must-not-be-lost",
    why: "Queued with the change that crossed the level, which happens once: lost, the payer's people never hear that they are near or past it. A failed send throws, and the drain tries it again; auth keeps one notice per key.",
    cost: 1,
  },
};

async function receiveUsageMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: UsageMessage,
): Promise<void> {
  const { context } = access;
  const sent: UsageNoticeMessage = {
    kind: "usage-notice",
    tenantId: context.entity.tenantId,
    metric: message.metric,
    period: message.period,
    level: message.level,
    used: message.used,
    included: message.included,
    plan: message.plan,
    at: message.at,
  };
  await context.env.UsageNoticeQueue.send(sent);
}

export type { UsageMessage as Message };
export { usagePolicies as policies, receiveUsageMessage as receive };
