// The Inbox's actor queue (backend-actor; ../inbox-domain.md, "The actor queue"): every message type,
// its receiver and its policy. Each is enqueued behind its aspect's mark (inbox-marks.ts), so at most
// one per delay class waits, and the alarm's declared cost is 1 + 1 + 8 (retention's prune is 0).
import type * as Queue from "@githost/lib/queue";
import type * as Ctx from "./inbox-context.ts";
import * as PushOps from "./push/push-ops.ts";
import * as RetentionOps from "./retention/retention-ops.ts";
import * as SlotsOps from "./slots/slots-ops.ts";
import * as WakeOps from "./wake/wake-ops.ts";

type InboxMessage =
  | SlotsOps.SettleMessage
  | WakeOps.JudgeMessage
  | PushOps.DrainMessage
  | RetentionOps.PruneMessage;

async function receiveInboxMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: InboxMessage,
): Promise<void> {
  switch (message.type) {
    case "slots/settle":
      return SlotsOps.settle(access, message);
    case "wake/judge":
      return WakeOps.judge(access, message);
    case "push/drain":
      return PushOps.drain(access, message);
    case "retention/prune":
      return RetentionOps.prune(access, message);
  }
}

const inboxPolicies: Queue.Policies<InboxMessage> = {
  "slots/settle": SlotsOps.settlePolicy,
  "wake/judge": WakeOps.judgePolicy,
  "push/drain": PushOps.drainPolicy,
  "retention/prune": RetentionOps.prunePolicy,
};

export type { InboxMessage as Message };
export { inboxPolicies as policies, receiveInboxMessage as receive };
