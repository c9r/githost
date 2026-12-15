// The ci aspect's messages. ci/dispatch: send the due dispatches to the engine's Runner, a few a step
// (ci-dispatch-ops.ts). One is queued at a time (ci_dispatch_armed), so a burst of pushes is one step.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as CiDispatchOps from "./ci-dispatch-ops.ts";

interface CiDispatchMessage {
  readonly type: "ci/dispatch";
}

type CiMessage = CiDispatchMessage;

/** ci/dispatch, the aspect's one message: no switch until there's a second. */
function receiveCiMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  _message: CiMessage,
): Promise<void> {
  return CiDispatchOps.sendDue(access.context, Date.now());
}

const ciPolicies: Queue.Policies<CiMessage> = {
  "ci/dispatch": {
    kind: "must-not-be-lost",
    why: "It is the only sender of pending dispatches: lost, the armed mark stays set, nothing arms another, and every run asked for from then on waits forever.",
    // One logins read, then per dispatch the Tenant's admission and the Runner's call.
    cost: 1 + CiDispatchOps.DISPATCH_BATCH * 2,
  },
};

export type { CiMessage as Message, CiDispatchMessage as DispatchMessage };
export { receiveCiMessage as receive, ciPolicies as policies };
