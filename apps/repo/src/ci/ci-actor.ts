// The ci aspect's messages. ci/dispatch: send the due dispatches to the engine's Runner, a few a step
// (ci-dispatch-ops.ts). One is queued at a time (ci_dispatch_armed), so a burst of pushes is one step.
// ci/charge: a finished run attempt's CI minutes, to the payer's Tenant (ci-charge-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as CiChargeOps from "./ci-charge-ops.ts";
import * as CiDispatchOps from "./ci-dispatch-ops.ts";

interface CiDispatchMessage {
  readonly type: "ci/dispatch";
}

type CiMessage = CiDispatchMessage | CiChargeOps.ChargeMessage;

function receiveCiMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: CiMessage,
): Promise<void> {
  switch (message.type) {
    case "ci/dispatch":
      return CiDispatchOps.sendDue(access.context, Date.now());
    case "ci/charge":
      return CiChargeOps.sendCharge(access.context, message);
  }
}

const ciPolicies: Queue.Policies<CiMessage> = {
  "ci/dispatch": {
    kind: "must-not-be-lost",
    why: "It is the only sender of pending dispatches: lost, the armed mark stays set, nothing arms another, and every run asked for from then on waits forever.",
    // One logins read, then per dispatch the Tenant's admission and the Runner's call.
    cost: 1 + CiDispatchOps.DISPATCH_BATCH * 2,
  },
  "ci/charge": {
    kind: "must-not-be-lost",
    why: "It is the only record of a finished attempt's minutes: lost, the payer is never charged for them and the plan's CI cap and its notices never see them.",
    // The Tenant's charge.
    cost: 1,
  },
};

export type { CiMessage as Message, CiDispatchMessage as DispatchMessage };
export { receiveCiMessage as receive, ciPolicies as policies };
