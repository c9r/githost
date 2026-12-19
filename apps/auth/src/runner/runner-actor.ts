// The runner aspect's queued work: closing a removed runner's RunnerQueue (runner/removed), queued in
// the transaction that revokes its row, so the queue hears of the removal whatever becomes of the
// request that removed it. api and web revoke the queue themselves right after, which closes its socket
// at once in the common case; this is what makes sure it's closed when they don't get that far.
import type * as Queue from "@githost/lib/queue";
import type * as Account from "../account/account.ts";
import * as RunnerOps from "./runner-ops.ts";

/** Revoke the RunnerQueue of the removed runner `runnerId`; `attempt`: failures before it. */
interface RunnerRemovedMessage {
  readonly type: "runner/removed";
  readonly runnerId: string;
  readonly attempt?: number | undefined;
}

type RunnerMessage = RunnerRemovedMessage;

const runnerPolicies: Queue.Policies<RunnerMessage> = {
  "runner/removed": {
    kind: "must-not-be-lost",
    why: "Queued with the revoke of a runner's row: the row stops its credential, but only its RunnerQueue's revoke closes the socket the computer may still hold and stops the queue handing it jobs, and the computer can't ask for that itself once its credential is refused. api and web revoke the queue right after the row, and this is what still does it when they don't. The receiver never throws: a revoke that fails queues its own successor with backoff until the queue has it, since it's idempotent there; a queue that isn't there (404) has nothing to close.",
    cost: 1,
    // The account and the runner's row read; a failed revoke's successor queued.
    rows: { read: 4, written: 3 },
  },
};

async function receiveRunnerMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: RunnerMessage,
): Promise<void> {
  // One kind so far: runner/removed.
  await RunnerOps.closeQueue(access.context, message);
}

export type {
  RunnerMessage as Message,
  RunnerRemovedMessage as RemovedMessage,
};
export { runnerPolicies as policies, receiveRunnerMessage as receive };
