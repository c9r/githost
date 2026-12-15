// stored/settle: tell the payer's Tenant how the repository's stored bytes changed since it was last
// told, as one idempotent settle (`stored-<seq>`). A throw leaves the pending settle as it is, and the
// queue's retry resends the same id and amount, which the Tenant answers once.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as StoredSql from "./stored-sql.ts";

interface StoredSettleMessage {
  readonly type: "stored/settle";
}

type StoredMessage = StoredSettleMessage;

/** stored/settle, the aspect's one message: no switch until there's a second. */
async function receiveStoredMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  _message: StoredMessage,
): Promise<void> {
  const { context } = access;
  const pending = context.storage.transactionSync(() =>
    StoredSql.takePending(context.sql),
  );
  if (pending === undefined) {
    context.storage.transactionSync(() => StoredSql.settled(context.sql, -1));
    return;
  }
  const repo = context.entity;
  await context.ports.tenant.settle(repo.tenantId, {
    repoId: repo.repoId,
    id: "stored-" + String(pending.seq),
    bytes: pending.bytes,
  });
  context.storage.transactionSync(() => {
    if (StoredSql.settled(context.sql, pending.seq))
      QueueSql.enqueue(
        context.sql,
        { type: "stored/settle" },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

const storedPolicies: Queue.Policies<StoredMessage> = {
  "stored/settle": {
    kind: "must-not-be-lost",
    why: "The payer's storage total is a sum of these settles: a lost one under- or over-counts the payer until the repository changes again. Queued so writes coalesce into one call, and ordered after the transaction that counted them.",
    cost: 1,
  },
};

export type { StoredMessage as Message, StoredSettleMessage as SettleMessage };
export { receiveStoredMessage as receive, storedPolicies as policies };
