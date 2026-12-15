// The usage aspect's queued work: telling the payer's Account that its plan's CI minutes crossed 80%
// or 100% this period, so its people hear it (auth's notice aspect records it and delivers it to
// their Inboxes, as main's account notices did). Queued in the transaction that charged the
// crossing (usage-ops ciCharge records each level once a period), and sent on
// `githost-usage-notice`: repo never calls auth.
import type { UsageNoticeMessage } from "@githost/lib/inbound";
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";

/** The payer crossed `level` percent of its CI minutes in `period`. */
interface UsageNoticeQueued {
  readonly type: "usage/notice";
  readonly period: string;
  readonly level: 80 | 100;
  /** The period's CI minutes used, and the plan's included, when the level was crossed. */
  readonly used: number;
  readonly included: number;
  readonly plan: string;
  readonly at: number;
}

type UsageMessage = UsageNoticeQueued;

const usagePolicies: Queue.Policies<UsageMessage> = {
  "usage/notice": {
    kind: "must-not-be-lost",
    why: "Queued with the charge that crossed the level, which is recorded once a period: lost, the payer's people never hear that CI is near or past its limit. A failed send throws, and the drain tries it again; auth keeps one notice per key.",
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
    metric: "ci",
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
