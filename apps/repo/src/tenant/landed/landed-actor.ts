// The landed aspect's queued work: the pages of its fill from the feed (landed-fill-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as LandedFillOps from "./landed-fill-ops.ts";

type LandedMessage = LandedFillOps.FillMessage;

const landedPolicies: Queue.Policies<LandedMessage> = {
  "landed/fill": {
    kind: "must-not-be-lost",
    why: "The only way what landed before the tables were made gets counted. Rows only, no calls: it queues its own successor in the transaction that moves its cursor, and a wake queues it again while it isn't done.",
    cost: 0,
  },
};

function receiveLandedMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: LandedMessage,
): void {
  LandedFillOps.step(access.context, Date.now());
}

export type { LandedMessage as Message };
export { landedPolicies as policies, receiveLandedMessage as receive };
